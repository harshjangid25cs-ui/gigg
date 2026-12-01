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
  CANONICAL_OBJECT_KEY_REGEX,
  createR2StorageGateway,
  parseCanonicalObjectKey,
  verifyUploadedObject,
  type StorageGateway,
} from "@/lib/storage";

export type DisputeHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  envSource?: Record<string, string | undefined>;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

export const openDisputeBodySchema = z
  .strictObject({
    reason: z.string().trim().min(1).max(1000),
    evidence_paths: z.array(z.string().trim().min(1)).max(5).optional(),
    evidence_photo_path: z.string().trim().min(1).optional(),
  })
  .refine(
    (v) => !(v.evidence_paths && v.evidence_photo_path),
    "Provide either evidence_paths or evidence_photo_path, not both"
  );

export type OpenDisputeBody = z.infer<typeof openDisputeBodySchema>;

/**
 * Factory for `POST /api/jobs/[id]/disputes`.
 * - Allows customer, assigned/rework worker, or super_admin (`payment_failed`/`rework_in_progress`); denies society_admin (`403`).
 * - Validates every `evidence_paths` / `evidence_photo_path` entry against `CANONICAL_OBJECT_KEY_REGEX`
 *   (`purpose === "dispute_evidence"`, matching `job_id`) and executes `verifyUploadedObject()` against R2
 *   strictly BEFORE opening any Postgres transaction (Guardrail 2).
 * - Calls `public.open_job_dispute(...)` inside `withActor()`.
 */
export function createOpenDisputeHandler(deps: DisputeHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const storage = deps.storage ?? createR2StorageGateway(deps.envSource);

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (
        actor.role !== "customer" &&
        actor.role !== "worker" &&
        actor.role !== "super_admin"
      ) {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only job participants or ops can open a dispute"
        );
      }

      const body = await parseStrictJsonBody(openDisputeBodySchema, request);
      const keys =
        body.evidence_paths ??
        (body.evidence_photo_path ? [body.evidence_photo_path] : []);

      // Guardrail 2: Verify every R2 dispute evidence object BEFORE opening any DB txn
      for (const objectKey of keys) {
        if (!CANONICAL_OBJECT_KEY_REGEX.test(objectKey)) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "Evidence key must match jobs/{job_id}/dispute_evidence/{uuid}.{ext}"
          );
        }
        const parsedKey = parseCanonicalObjectKey(objectKey);
        if (
          !parsedKey ||
          parsedKey.jobId !== jobId ||
          parsedKey.purpose !== "dispute_evidence"
        ) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "Evidence key must belong to this job with purpose dispute_evidence"
          );
        }

        await verifyUploadedObject({
          objectKey,
          expectedJobId: jobId,
          expectedPurpose: "dispute_evidence",
          storage,
        });
      }

      const evidenceJson = keys.length > 0 ? JSON.stringify(keys) : null;

      const disputeId = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{ dispute_id: string }>`
            SELECT public.open_job_dispute(
              ${jobId}::uuid,
              ${body.reason}::text,
              ${evidenceJson}::jsonb
            ) AS dispute_id
          `.execute(trx);

          const createdId = res.rows[0]?.dispute_id;
          if (!createdId) {
            throw new Error("open_job_dispute returned no dispute_id");
          }
          return createdId;
        },
        deps.dbClient
      );

      return NextResponse.json(
        { dispute_id: disputeId },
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
