import { NextResponse } from "next/server";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { STORAGE_CONFIG, type UploadPurpose } from "@/lib/config";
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
  generateObjectKey,
  isAllowedImageMimeType,
  isUploadPurpose,
  normalizeMimeType,
  type StorageGateway,
} from "@/lib/storage";
import type { JobStatus } from "@/types/database";

export type UploadHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  rateLimiter?: RateLimiter;
};

const presignRequestSchema = z.strictObject({
  job_id: z.uuid(),
  purpose: z.string().min(1),
  content_type: z.string().min(1),
  size: z.number().int().positive(),
});

const TERMINAL_STATUSES = new Set<JobStatus>([
  "closed",
  "expired",
  "cancelled_by_customer",
  "cancelled_by_worker",
]);

const BEFORE_PHOTO_STATUSES = new Set<JobStatus>([
  "queued_for_drive",
  "open",
  "assigned",
  "arrived_on_site",
  "in_progress",
]);

const DISPUTE_EVIDENCE_STATUSES = new Set<JobStatus>([
  "in_progress",
  "payment_failed",
  "rework_in_progress",
  "disputed",
]);

function assertUploadAllowedForParty(params: {
  purpose: UploadPurpose;
  role: "customer" | "worker";
  isCustomer: boolean;
  isAssignedWorker: boolean;
  isReworkWorker: boolean;
  status: JobStatus;
  channelClosedAt: Date | null;
}): void {
  const {
    purpose,
    role,
    isCustomer,
    isAssignedWorker,
    isReworkWorker,
    status,
    channelClosedAt,
  } = params;

  switch (purpose) {
    case "before_photo": {
      if (role !== "customer" || !isCustomer) {
        throw new HttpApiError(403, "forbidden", "Only the job customer can upload before_photo");
      }
      if (!BEFORE_PHOTO_STATUSES.has(status)) {
        throw new HttpApiError(422, "rule_violation", "before_photo upload is not allowed in this job state");
      }
      return;
    }

    case "after_photo": {
      if (role !== "worker") {
        throw new HttpApiError(403, "forbidden", "Only workers can upload after_photo");
      }
      const allowedOriginal = isAssignedWorker && status === "in_progress";
      const allowedRework = isReworkWorker && status === "rework_in_progress";
      if (!allowedOriginal && !allowedRework) {
        throw new HttpApiError(422, "rule_violation", "after_photo upload is not allowed in this job state");
      }
      return;
    }

    case "revision_photo": {
      if (role !== "worker" || !isAssignedWorker) {
        throw new HttpApiError(403, "forbidden", "Only the assigned worker can upload revision_photo");
      }
      if (status !== "in_progress") {
        throw new HttpApiError(422, "rule_violation", "revision_photo upload is only allowed while in_progress");
      }
      return;
    }

    case "claim_photo": {
      if (role !== "customer" || !isCustomer) {
        throw new HttpApiError(403, "forbidden", "Only the job customer can upload claim_photo");
      }
      if (status !== "paid_initial") {
        throw new HttpApiError(422, "rule_violation", "claim_photo upload is only allowed while paid_initial");
      }
      return;
    }

    case "dispute_evidence": {
      const allowedParty =
        (role === "customer" && isCustomer) ||
        (role === "worker" && (isAssignedWorker || isReworkWorker));
      if (!allowedParty) {
        throw new HttpApiError(403, "forbidden", "Caller is not a party to this job");
      }
      if (!DISPUTE_EVIDENCE_STATUSES.has(status)) {
        throw new HttpApiError(422, "rule_violation", "dispute_evidence upload is not allowed in this job state");
      }
      return;
    }

    case "message_attachment": {
      const allowedParty =
        (role === "customer" && isCustomer) ||
        (role === "worker" && (isAssignedWorker || isReworkWorker));
      if (!allowedParty) {
        throw new HttpApiError(403, "forbidden", "Caller is not a party to this job");
      }
      if (
        channelClosedAt !== null ||
        TERMINAL_STATUSES.has(status) ||
        (role === "worker" && status === "open")
      ) {
        throw new HttpApiError(422, "rule_violation", "message_attachment upload is not allowed for this job state");
      }
      return;
    }
  }
}

/**
 * Factory for `POST /api/uploads/presign`.
 * - Enforces actor authentication/role (`C, W`), job participation, and state rules.
 * - Rejects disallowed MIME types or `size > STORAGE_CONFIG.uploadMaxBytes` with 422 before signing.
 * - Generates opaque server keys and returns `{ upload_url, object_key, expires_in }` with `Cache-Control: no-store`.
 */
export function createPresignUploadHandler(deps: UploadHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const storage = deps.storage ?? createR2StorageGateway();

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      if (actor.role !== "customer" && actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers and workers can request upload URLs"
        );
      }

      const body = await parseStrictJsonBody(presignRequestSchema, request);

      if (!isUploadPurpose(body.purpose)) {
        throw new HttpApiError(422, "rule_violation", "Unsupported upload purpose");
      }

      const normalizedType = normalizeMimeType(body.content_type);
      if (!isAllowedImageMimeType(normalizedType)) {
        throw new HttpApiError(422, "rule_violation", "Unsupported image content type");
      }

      if (body.size > STORAGE_CONFIG.uploadMaxBytes) {
        throw new HttpApiError(
          422,
          "rule_violation",
          `File size exceeds maximum limit of ${STORAGE_CONFIG.uploadMaxBytes} bytes`
        );
      }

      const limiter = deps.rateLimiter ?? createPgRateLimiter(deps.dbClient);
      await enforceRateLimit(limiter, [
        {
          bucket: `uploads-presign:user:${actor.userId}`,
          limit: 60,
          windowSeconds: 300,
        },
      ]);

      const role = actor.role;
      const purpose = body.purpose;

      await withActor(
        actor,
        async (trx) => {
          const job = await trx
            .selectFrom("jobs")
            .select([
              "id",
              "customer_id",
              "worker_id",
              "status",
              "channel_closed_at",
            ])
            .where("id", "=", body.job_id)
            .executeTakeFirst();

          if (job) {
            const isCustomer = job.customer_id === actor.userId;
            const isAssignedWorker = job.worker_id === actor.userId;
            let isReworkWorker = false;

            if (role === "worker" && !isAssignedWorker) {
              const claim = await trx
                .selectFrom("warranty_claims")
                .select(["id", "status"])
                .where("job_id", "=", body.job_id)
                .where("rework_worker_id", "=", actor.userId)
                .where("status", "=", "approved")
                .executeTakeFirst();
              isReworkWorker = Boolean(claim);
            }

            if (
              (role === "customer" && !isCustomer) ||
              (role === "worker" && !isAssignedWorker && !isReworkWorker)
            ) {
              throw new HttpApiError(403, "forbidden", "Caller is not on this job");
            }

            assertUploadAllowedForParty({
              purpose,
              role,
              isCustomer,
              isAssignedWorker,
              isReworkWorker,
              status: job.status,
              channelClosedAt: job.channel_closed_at,
            });
            return;
          }

          // Rework workers are not jobs.worker_id, so jobs RLS hides the jobs row;
          // check warranty_claims RLS (readable by rework_worker_id) for approved rework claims.
          if (role === "worker") {
            const reworkClaim = await trx
              .selectFrom("warranty_claims")
              .select(["id", "status"])
              .where("job_id", "=", body.job_id)
              .where("rework_worker_id", "=", actor.userId)
              .executeTakeFirst();

            if (reworkClaim) {
              if (reworkClaim.status !== "approved") {
                throw new HttpApiError(
                  422,
                  "rule_violation",
                  "Upload is not allowed for this rework claim state"
                );
              }
              assertUploadAllowedForParty({
                purpose,
                role: "worker",
                isCustomer: false,
                isAssignedWorker: false,
                isReworkWorker: true,
                status: "rework_in_progress",
                channelClosedAt: null,
              });
              return;
            }
          }

          throw new HttpApiError(403, "forbidden", "Caller is not on this job");
        },
        deps.dbClient
      );

      const objectKey = generateObjectKey(body.job_id, purpose, normalizedType);
      const uploadUrl = await storage.presignPut({
        objectKey,
        contentType: normalizedType,
        expiresInSeconds: STORAGE_CONFIG.presignPutTtlSeconds,
      });

      return NextResponse.json(
        {
          upload_url: uploadUrl,
          object_key: objectKey,
          expires_in: STORAGE_CONFIG.presignPutTtlSeconds,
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
