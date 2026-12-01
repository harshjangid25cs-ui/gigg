import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";
import {
  createR2StorageGateway,
  parseCanonicalObjectKey,
  verifyUploadedObject,
  type StorageGateway,
} from "@/lib/storage";
import type { JobStatus, RevisionStatus } from "@/types/database";

export type RevisionHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  envSource?: Record<string, string | undefined>;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

const MAX_REVISION_RUPEES = 99_999_999.99;

export const proposeRevisionBodySchema = z.strictObject({
  proposed_amount: z.number().finite(),
  reason: z.string().trim().min(1).max(500),
  photo_path: z.string().trim().min(1).optional(),
});

export type ProposeRevisionBody = z.infer<typeof proposeRevisionBodySchema>;

export const respondRevisionBodySchema = z.strictObject({
  decision: z.enum(["approve", "reject"]),
});

export type RespondRevisionBody = z.infer<typeof respondRevisionBodySchema>;

/**
 * Validates a proposed total rupee amount (`> 0`, `<= 99_999_999.99`, max 2 decimal places)
 * and converts to integer paise cleanly. Throws `422 rule_violation` on invalid business amounts.
 */
export function validateProposedAmountPaise(proposedAmount: number): number {
  if (
    !Number.isFinite(proposedAmount) ||
    proposedAmount <= 0 ||
    proposedAmount > MAX_REVISION_RUPEES
  ) {
    throw new HttpApiError(
      422,
      "rule_violation",
      "proposed_amount must be greater than 0 and at most ₹9,99,99,999.99"
    );
  }

  const scaled = Number((proposedAmount * 100).toFixed(6));
  if (!Number.isInteger(scaled) || scaled <= 0) {
    throw new HttpApiError(
      422,
      "rule_violation",
      "proposed_amount must have at most 2 decimal places"
    );
  }

  return scaled;
}

export function paiseToFixedRupeesString(paise: number): string {
  const whole = Math.floor(paise / 100);
  const rem = paise % 100;
  return `${whole}.${String(rem).padStart(2, "0")}`;
}

/**
 * Factory for `POST /api/jobs/[id]/revisions` (Worker proposes revised total quote while job is `in_progress`).
 * - Verifies optional `photo_path` (`purpose === "revision_photo"`) via HEAD against R2 BEFORE opening mutating DB txn.
 * - Atomically inserts `'pending'` revision and transitions job `in_progress -> price_revision_pending` via SQL function.
 */
export function createProposeRevisionHandler(deps: RevisionHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const storage = deps.storage ?? createR2StorageGateway(deps.envSource);

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only assigned workers can propose price revisions"
        );
      }

      const body = await parseStrictJsonBody(proposeRevisionBodySchema, request);
      const proposedPaise = validateProposedAmountPaise(body.proposed_amount);
      const proposedAmountStr = paiseToFixedRupeesString(proposedPaise);

      if (body.photo_path) {
        const parsedKey = parseCanonicalObjectKey(body.photo_path);
        if (
          !parsedKey ||
          parsedKey.jobId !== jobId ||
          parsedKey.purpose !== "revision_photo"
        ) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "photo_path must belong to this job with purpose revision_photo"
          );
        }
      }

      // Pre-check RLS ownership and state without holding locks across R2 HEAD (Guardrail 2)
      const currentJob = await withActor(
        actor,
        async (trx) =>
          trx
            .selectFrom("jobs")
            .select(["id", "status"])
            .where("id", "=", jobId)
            .executeTakeFirst(),
        deps.dbClient
      );

      if (!currentJob) {
        throw new HttpApiError(404, "not_found", "Job not found");
      }

      if (currentJob.status !== "in_progress") {
        throw new HttpApiError(
          409,
          "conflict",
          "Price revisions can only be proposed while work is in progress"
        );
      }

      if (body.photo_path) {
        await verifyUploadedObject({
          objectKey: body.photo_path,
          expectedJobId: jobId,
          expectedPurpose: "revision_photo",
          storage,
        });
      }

      const created = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            revision_id: string;
            job_status: JobStatus;
          }>`
            SELECT revision_id, job_status
            FROM public.propose_price_revision(
              ${jobId}::uuid,
              ${proposedAmountStr}::numeric(10,2),
              ${body.reason}::text,
              ${body.photo_path ?? null}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new HttpApiError(
              500,
              "internal_error",
              "Failed to create price revision"
            );
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        { revision_id: created.revision_id },
        {
          status: 201,
          headers: {
            "Cache-Control": "no-store",
          },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/revisions/[id]/respond` (Customer approves or rejects pending quote).
 * - Locks `jobs` then `price_revisions` atomically in SQL (`409` on already responded).
 * - Returns `{ status, revision_status, final_price }` computed strictly server-side.
 */
export function createRespondRevisionHandler(deps: RevisionHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: revisionId } = await parseParams(
        jobIdParamSchema,
        context.params
      );

      if (actor.role !== "customer") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers can respond to price revisions"
        );
      }

      const body = await parseStrictJsonBody(respondRevisionBodySchema, request);

      const response = await withActor(
        actor,
        async (trx) => {
          // RLS visibility check so unauthorized customers receive 404 without oracle
          const visible = await trx
            .selectFrom("price_revisions")
            .select("id")
            .where("id", "=", revisionId)
            .executeTakeFirst();

          if (!visible) {
            throw new HttpApiError(404, "not_found", "Price revision not found");
          }

          const res = await sql<{
            revision_id: string;
            status: JobStatus;
            revision_status: RevisionStatus;
            final_price: string;
          }>`
            SELECT revision_id, status, revision_status, final_price
            FROM public.respond_to_price_revision(
              ${revisionId}::uuid,
              ${body.decision}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new HttpApiError(
              500,
              "internal_error",
              "Failed to respond to price revision"
            );
          }

          return {
            status: row.status,
            revision_status: row.revision_status,
            final_price: Number(row.final_price),
          };
        },
        deps.dbClient
      );

      return NextResponse.json(response, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}
