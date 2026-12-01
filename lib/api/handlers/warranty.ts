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

export type WarrantyHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  envSource?: Record<string, string | undefined>;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

export const fileWarrantyClaimBodySchema = z.strictObject({
  reason: z.string().trim().min(1).max(1000),
  claim_photo_path: z.string().trim().min(1).optional(),
});

export type FileWarrantyClaimBody = z.infer<typeof fileWarrantyClaimBodySchema>;

/**
 * Factory for `POST /api/jobs/[id]/warranty-claims` (Customer files warranty claim within 48h).
 * - Validates `claim_photo_path` against `CANONICAL_OBJECT_KEY_REGEX` (`purpose === "claim_photo"`,
 *   matching `job_id`) and executes `verifyUploadedObject()` against R2 BEFORE opening Postgres txn (Guardrail 2).
 * - Calls `public.file_warranty_claim(job_id, reason, claim_photo_path)` inside `withActor()`.
 * - Returns `201 { claim_id }`, or `409 conflict` on expired window, released hold, or duplicate claim.
 */
export function createFileWarrantyClaimHandler(deps: WarrantyHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const storage = deps.storage ?? createR2StorageGateway(deps.envSource);

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "customer") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only the job customer can file a warranty claim"
        );
      }

      const body = await parseStrictJsonBody(fileWarrantyClaimBodySchema, request);

      // Guardrail 2: Verify R2 photo object via HEAD BEFORE opening any Postgres transaction
      if (body.claim_photo_path !== undefined) {
        if (!CANONICAL_OBJECT_KEY_REGEX.test(body.claim_photo_path)) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "claim_photo_path must match jobs/{job_id}/claim_photo/{uuid}.{ext}"
          );
        }
        const parsedKey = parseCanonicalObjectKey(body.claim_photo_path);
        if (
          !parsedKey ||
          parsedKey.jobId !== jobId ||
          parsedKey.purpose !== "claim_photo"
        ) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "claim_photo_path must belong to this job with purpose claim_photo"
          );
        }

        await verifyUploadedObject({
          objectKey: body.claim_photo_path,
          expectedJobId: jobId,
          expectedPurpose: "claim_photo",
          storage,
        });
      }

      const claimId = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{ claim_id: string }>`
            SELECT public.file_warranty_claim(
              ${jobId}::uuid,
              ${body.reason}::text,
              ${body.claim_photo_path ?? null}::text
            ) AS claim_id
          `.execute(trx);

          const createdId = res.rows[0]?.claim_id;
          if (!createdId) {
            throw new Error("file_warranty_claim returned no claim_id");
          }
          return createdId;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          claim_id: claimId,
        },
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
