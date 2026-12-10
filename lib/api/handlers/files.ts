import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { STORAGE_CONFIG } from "@/lib/config";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  createPgRateLimiter,
  enforceRateLimit,
  type RateLimiter,
} from "@/lib/api/rate-limit";
import { parseStrictJsonBody } from "@/lib/api/validation";
import {
  createR2StorageGateway,
  parseCanonicalObjectKey,
  type StorageGateway,
} from "@/lib/storage";

export type FilesHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  rateLimiter?: RateLimiter;
};

const signReadRequestSchema = z.strictObject({
  object_key: z.string().min(1),
});

/**
 * Factory for `POST /api/files/sign-read`.
 * - Rejects malformed or path-traversal keys with 400 BEFORE querying Postgres (Guardrail 2).
 * - Rejects `society_admin` with 403 (zero file-table read permission in docs/SECURITY.md).
 * - Verifies caller can read the owning row under `withActor` RLS across all 5 file tables,
 *   returning `404 not_found` on RLS miss (no existence oracle).
 * - Never logs presigned URLs; sets `Cache-Control: no-store`.
 */
export function createSignReadHandler(deps: FilesHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const storage = deps.storage ?? createR2StorageGateway();

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const body = await parseStrictJsonBody(signReadRequestSchema, request);

      // Guardrail 2: strictly validate key grammar before querying Postgres
      const parsedKey = parseCanonicalObjectKey(body.object_key);
      if (!parsedKey) {
        throw new HttpApiError(400, "validation_failed", "Invalid object_key format");
      }

      if (actor.role === "society_admin") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Caller role cannot read job files"
        );
      }

      const limiter = deps.rateLimiter ?? createPgRateLimiter(deps.dbClient);
      await enforceRateLimit(limiter, [
        {
          bucket: `files-sign-read:user:${actor.userId}`,
          limit: 120,
          windowSeconds: 300,
        },
      ]);

      const objectKey = body.object_key;

      const canReadOwningRow = await withActor(
        actor,
        async (trx) => {
          const jobMatch = await trx
            .selectFrom("jobs")
            .select("id")
            .where("id", "=", parsedKey.jobId)
            .where((eb) =>
              eb.or([
                eb("before_photo_path", "=", objectKey),
                eb("after_photo_path", "=", objectKey),
              ])
            )
            .executeTakeFirst();
          if (jobMatch) return true;

          const revMatch = await trx
            .selectFrom("price_revisions")
            .select("id")
            .where("job_id", "=", parsedKey.jobId)
            .where("photo_path", "=", objectKey)
            .executeTakeFirst();
          if (revMatch) return true;

          const claimMatch = await trx
            .selectFrom("warranty_claims")
            .select("id")
            .where("job_id", "=", parsedKey.jobId)
            .where("claim_photo_path", "=", objectKey)
            .executeTakeFirst();
          if (claimMatch) return true;

          const disputeMatch = await trx
            .selectFrom("disputes")
            .select("id")
            .where("job_id", "=", parsedKey.jobId)
            .where(
              sql<boolean>`evidence_paths @> ${JSON.stringify([objectKey])}::jsonb`
            )
            .executeTakeFirst();
          if (disputeMatch) return true;

          const msgMatch = await trx
            .selectFrom("job_messages")
            .select("id")
            .where("job_id", "=", parsedKey.jobId)
            .where("attachment_path", "=", objectKey)
            .executeTakeFirst();
          if (msgMatch) return true;

          return false;
        },
        deps.dbClient
      );

      if (!canReadOwningRow) {
        throw new HttpApiError(404, "not_found", "Unknown or inaccessible object key");
      }

      const signedUrl = await storage.presignGet({
        objectKey,
        expiresInSeconds: STORAGE_CONFIG.presignGetTtlSeconds,
      });

      return NextResponse.json(
        {
          url: signedUrl,
          expires_in: STORAGE_CONFIG.presignGetTtlSeconds,
        },
        {
          status: 200,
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
