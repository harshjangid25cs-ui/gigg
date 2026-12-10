import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { ARRIVAL_OTP_CONFIG } from "@/lib/config";
import { getAuthenticatedPlatformGates } from "@/lib/platform-settings";
import { withActor, type DbClient } from "@/lib/db";
import { getSessionSigningSecret } from "@/lib/env";
import {
  deriveArrivalOtp,
  hashArrivalOtpSha256,
  verifyArrivalOtpHash,
} from "@/lib/otp";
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
import type { DB, JobStatus } from "@/types/database";

export type JobHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  otpSecret?: string | null;
  envSource?: Record<string, string | undefined>;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

export const JOB_STATUS_VALUES = [
  "queued_for_drive",
  "open",
  "auto_assigned",
  "assigned",
  "arrived_on_site",
  "price_revision_pending",
  "in_progress",
  "work_completed",
  "payment_failed",
  "paid_initial",
  "warranty_claim_under_review",
  "rework_in_progress",
  "disputed",
  "closed",
  "expired",
  "cancelled_by_customer",
  "cancelled_by_worker",
  "worker_no_show",
] as const satisfies readonly JobStatus[];

export const jobStatusSchema = z.enum(JOB_STATUS_VALUES);

export const createJobBodySchema = z.strictObject({
  service_id: z.uuid(),
  location: z.strictObject({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  service_address: z.string().trim().min(1).max(500).optional(),
  flat_id: z.uuid().optional(),
  drive_id: z.uuid().optional(),
  scheduled_for: z.iso.datetime().optional(),
  before_photo_path: z.string().min(1).optional(),
});

export type CreateJobBody = z.infer<typeof createJobBodySchema>;

export const cancelJobBodySchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});

export type CancelJobBody = z.infer<typeof cancelJobBodySchema>;

export const arriveJobBodySchema = z.strictObject({
  otp: z
    .string()
    .trim()
    .regex(/^\d{4}$/, "Arrival OTP must be a 4-digit code"),
});

export type ArriveJobBody = z.infer<typeof arriveJobBodySchema>;

export const completeJobBodySchema = z.strictObject({
  after_photo_path: z.string().trim().min(1),
});

export type CompleteJobBody = z.infer<typeof completeJobBodySchema>;

export type SafeJobRow = {
  id: string;
  box_code: string;
  customer_id: string;
  worker_id: string | null;
  drive_id: string | null;
  flat_id: string | null;
  service_id: string;
  service_name: string;
  status: JobStatus;
  service_address: string | null;
  lat: number;
  lng: number;
  base_price: string;
  final_price: string | null;
  visit_fee?: string;
  claim_seq: number;
  before_photo_path: string | null;
  after_photo_path: string | null;
  scheduled_for: Date | null;
  claimed_at: Date | null;
  completed_at: Date | null;
  warranty_expires_at: Date | null;
  channel_closed_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  expires_at: Date | null;
  created_at: Date;
  is_rework_assignment?: boolean;
};

export type SafePriceRevisionDto = {
  id: string;
  proposed_amount: number;
  reason: string;
  photo_path: string | null;
  status: "pending" | "approved" | "rejected";
  created_at: string;
  responded_at: string | null;
};

export type SafeJobRatingDto = {
  id: string;
  score: number;
  comment: string | null;
  created_at: string;
};

export type SafeJobWarrantyClaimDto = {
  id: string;
  status: "under_review" | "approved" | "rejected" | "resolved";
  reason: string;
  rework_worker_id: string | null;
};

export type SafeJobDisputeDto = {
  id: string;
  status: "open" | "under_review" | "resolved" | "dismissed";
  reason: string;
  resolution: string | null;
};

export type SafeJobPaymentDto = {
  id: string;
  payment_method: string;
  status: "pending" | "paid" | "failed" | "refunded";
  total_amount: number;
  upi_adjustment_amount: number;
  utr_number: string | null;
  payer_vpa: string | null;
  upi_verification_status: string | null;
  upi_rejection_reason: string | null;
};

export type SafeJobDto = ReturnType<typeof formatSafeJobPayload> & {
  visit_fee?: number;
  price_revision?: SafePriceRevisionDto | null;
  rating?: SafeJobRatingDto | null;
  warranty_claim?: SafeJobWarrantyClaimDto | null;
  dispute?: SafeJobDisputeDto | null;
  latest_payment?: SafeJobPaymentDto | null;
  arrival_otp?: string | null;
  worker?: {
    id: string;
    full_name: string;
    avg_rating: number;
    rating_count: number;
  } | null;
  customer?: {
    id: string;
    full_name: string;
  } | null;
};

const emptyBodySchema = z.strictObject({});

function toIsoOrNull(val: Date | string | null): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

export function formatSafeJobPayload(row: SafeJobRow) {
  return {
    id: row.id,
    box_code: row.box_code,
    customer_id: row.customer_id,
    worker_id: row.worker_id,
    drive_id: row.drive_id,
    flat_id: row.flat_id,
    service_id: row.service_id,
    service: row.service_name,
    status: row.status,
    service_address: row.service_address,
    location: {
      lat: Number(row.lat),
      lng: Number(row.lng),
    },
    base_price: Number(row.base_price),
    final_price: row.final_price !== null ? Number(row.final_price) : null,
    before_photo_path: row.before_photo_path,
    after_photo_path: row.after_photo_path,
    scheduled_for: toIsoOrNull(row.scheduled_for),
    claimed_at: toIsoOrNull(row.claimed_at),
    completed_at: toIsoOrNull(row.completed_at),
    warranty_expires_at: toIsoOrNull(row.warranty_expires_at),
    channel_closed_at: toIsoOrNull(row.channel_closed_at),
    cancelled_at: toIsoOrNull(row.cancelled_at),
    cancel_reason: row.cancel_reason,
    expires_at: toIsoOrNull(row.expires_at),
    created_at: toIsoOrNull(row.created_at),
    is_rework_assignment: Boolean(row.is_rework_assignment),
  };
}

/**
 * Shared safe job projection query inside an actor-scoped transaction.
 * Never selects `arrival_otp_hash`, `phone`, or `kyc_provider_ref`.
 */
export async function fetchSafeJobForActor(
  trx: Transaction<DB>,
  actor: ActorContext,
  jobId: string,
  options: {
    advanceWaveIfCustomerOpen?: boolean;
    otpSecret?: string | null;
  } = {}
): Promise<SafeJobDto | null> {
  const jobRes = await sql<SafeJobRow>`
    SELECT
      j.id,
      j.box_code,
      j.customer_id,
      j.worker_id,
      j.drive_id,
      j.flat_id,
      j.service_id,
      s.name AS service_name,
      j.status,
      j.service_address,
      public.ST_Y(j.location::geometry) AS lat,
      public.ST_X(j.location::geometry) AS lng,
      j.base_price,
      j.final_price,
      s.visit_fee,
      j.claim_seq,
      j.before_photo_path,
      j.after_photo_path,
      j.scheduled_for,
      j.claimed_at,
      j.completed_at,
      j.warranty_expires_at,
      j.channel_closed_at,
      j.cancelled_at,
      j.cancel_reason,
      j.expires_at,
      j.created_at
    FROM public.jobs j
    JOIN public.services s ON s.id = j.service_id
    WHERE j.id = ${jobId}::uuid
  `.execute(trx);

  const jobRow = jobRes.rows[0];
  if (!jobRow) {
    return null;
  }

  // Only advance dispatch waves when customer polls an open job (avoids write locks otherwise)
  if (
    options.advanceWaveIfCustomerOpen &&
    actor.role === "customer" &&
    jobRow.status === "open"
  ) {
    const gates = await getAuthenticatedPlatformGates(trx);
    await sql`
      SELECT public.advance_wave(
        ${jobId}::uuid,
        ${JSON.stringify(gates.dispatch_config)}::jsonb
      )
    `.execute(trx);
  }

  const base = formatSafeJobPayload(jobRow);

  const latestRevisionRow = await trx
    .selectFrom("price_revisions")
    .select([
      "id",
      "proposed_amount",
      "reason",
      "photo_path",
      "status",
      "created_at",
      "responded_at",
    ])
    .where("job_id", "=", jobId)
    .orderBy("created_at", "desc")
    .executeTakeFirst();

  const price_revision: SafePriceRevisionDto | null = latestRevisionRow
    ? {
        id: latestRevisionRow.id,
        proposed_amount: Number(latestRevisionRow.proposed_amount),
        reason: latestRevisionRow.reason,
        photo_path: latestRevisionRow.photo_path,
        status: latestRevisionRow.status,
        created_at:
          latestRevisionRow.created_at instanceof Date
            ? latestRevisionRow.created_at.toISOString()
            : String(latestRevisionRow.created_at),
        responded_at: toIsoOrNull(latestRevisionRow.responded_at),
      }
    : null;

  const visit_fee =
    jobRow.visit_fee !== undefined ? Number(jobRow.visit_fee) : undefined;

  const ratingRow = await trx
    .selectFrom("ratings")
    .select(["id", "score", "comment", "created_at"])
    .where("job_id", "=", jobId)
    .executeTakeFirst();

  const rating: SafeJobRatingDto | null = ratingRow
    ? {
        id: ratingRow.id,
        score: ratingRow.score,
        comment: ratingRow.comment ?? null,
        created_at:
          ratingRow.created_at instanceof Date
            ? ratingRow.created_at.toISOString()
            : String(ratingRow.created_at),
      }
    : null;

  const claimRow = await trx
    .selectFrom("warranty_claims")
    .select(["id", "status", "reason", "rework_worker_id"])
    .where("job_id", "=", jobId)
    .executeTakeFirst();

  const warranty_claim: SafeJobWarrantyClaimDto | null = claimRow
    ? {
        id: claimRow.id,
        status: claimRow.status,
        reason: claimRow.reason,
        rework_worker_id: claimRow.rework_worker_id ?? null,
      }
    : null;

  const disputeRow = await trx
    .selectFrom("disputes")
    .select(["id", "status", "reason", "resolution"])
    .where("job_id", "=", jobId)
    .orderBy("created_at", "desc")
    .executeTakeFirst();

  const dispute: SafeJobDisputeDto | null = disputeRow
    ? {
        id: disputeRow.id,
        status: disputeRow.status,
        reason: disputeRow.reason,
        resolution: disputeRow.resolution ?? null,
      }
    : null;

  if (actor.role === "customer") {
    let worker: SafeJobDto["worker"] = null;
    if (jobRow.worker_id) {
      const wRow = await trx
        .selectFrom("assigned_worker_profiles")
        .select(["worker_id", "full_name", "avg_rating", "rating_count"])
        .where("job_id", "=", jobId)
        .executeTakeFirst();

      if (
        wRow &&
        wRow.worker_id &&
        wRow.full_name !== null &&
        wRow.avg_rating !== null &&
        wRow.rating_count !== null
      ) {
        worker = {
          id: wRow.worker_id,
          full_name: wRow.full_name,
          avg_rating: Number(wRow.avg_rating),
          rating_count: wRow.rating_count,
        };
      }
    }

    const secret =
      options.otpSecret !== undefined
        ? options.otpSecret
        : getSessionSigningSecret();
    const arrival_otp =
      jobRow.customer_id === actor.userId &&
      jobRow.status === "assigned" &&
      jobRow.claim_seq >= 1 &&
      secret &&
      secret.length >= 32
        ? deriveArrivalOtp({
            jobId: jobRow.id,
            claimSeq: jobRow.claim_seq,
            secret,
          })
        : null;

    const latestPaymentRow = await trx
      .selectFrom("payments")
      .select([
        "id",
        "payment_method",
        "status",
        "total_amount",
        "upi_adjustment_amount",
        "utr_number",
        "payer_vpa",
        "upi_verification_status",
        "upi_rejection_reason",
      ])
      .where("job_id", "=", jobId)
      .orderBy("attempt_number", "desc")
      .executeTakeFirst();

    const latest_payment: SafeJobPaymentDto | null = latestPaymentRow
      ? {
          id: latestPaymentRow.id,
          payment_method: latestPaymentRow.payment_method,
          status: latestPaymentRow.status,
          total_amount: Number(latestPaymentRow.total_amount),
          upi_adjustment_amount: Number(latestPaymentRow.upi_adjustment_amount ?? 0),
          utr_number: latestPaymentRow.utr_number ?? null,
          payer_vpa: latestPaymentRow.payer_vpa ?? null,
          upi_verification_status: latestPaymentRow.upi_verification_status ?? null,
          upi_rejection_reason: latestPaymentRow.upi_rejection_reason ?? null,
        }
      : null;

    return {
      ...base,
      ...(visit_fee !== undefined ? { visit_fee } : {}),
      price_revision,
      rating,
      warranty_claim,
      dispute,
      latest_payment,
      arrival_otp,
      worker,
    };
  }

  const custProfile = await trx
    .selectFrom("public_profiles")
    .select(["id", "full_name"])
    .where("id", "=", jobRow.customer_id)
    .executeTakeFirst();

  return {
    ...base,
    is_rework_assignment:
      actor.role === "worker" && warranty_claim?.rework_worker_id === actor.userId,
    ...(visit_fee !== undefined ? { visit_fee } : {}),
    price_revision,
    rating,
    warranty_claim,
    dispute,
    customer: custProfile?.id
      ? {
          id: custProfile.id,
          full_name: custProfile.full_name ?? "Customer",
        }
      : null,
  };
}

/**
 * Shared RLS-scoped list of jobs for the current customer or worker (omitting sensitive fields).
 */
export async function fetchJobsListForActor(
  trx: Transaction<DB>,
  actor: ActorContext,
  statusFilter?: JobStatus
) {
  const statusPredicate = statusFilter
    ? sql`AND j.status = ${statusFilter}::public.job_status`
    : sql``;

  const ownerPredicate =
    actor.role === "customer"
      ? sql`AND j.customer_id = ${actor.userId}::uuid`
      : sql`AND (j.worker_id = ${actor.userId}::uuid OR wc.rework_worker_id = ${actor.userId}::uuid)`;

  const res = await sql<SafeJobRow>`
    SELECT
      j.id,
      j.box_code,
      j.customer_id,
      j.worker_id,
      j.drive_id,
      j.flat_id,
      j.service_id,
      s.name AS service_name,
      j.status,
      j.service_address,
      public.ST_Y(j.location::geometry) AS lat,
      public.ST_X(j.location::geometry) AS lng,
      j.base_price,
      j.final_price,
      s.visit_fee,
      j.claim_seq,
      j.before_photo_path,
      j.after_photo_path,
      j.scheduled_for,
      j.claimed_at,
      j.completed_at,
      j.warranty_expires_at,
      j.channel_closed_at,
      j.cancelled_at,
      j.cancel_reason,
      j.expires_at,
      j.created_at,
      (${actor.role === "worker"} AND wc.rework_worker_id = ${actor.userId}::uuid) AS is_rework_assignment
    FROM public.jobs j
    JOIN public.services s ON s.id = j.service_id
    LEFT JOIN public.warranty_claims wc ON wc.job_id = j.id
    WHERE 1 = 1
      ${ownerPredicate}
      ${statusPredicate}
    ORDER BY j.created_at DESC
  `.execute(trx);

  return res.rows.map(formatSafeJobPayload);
}

/**
 * Factory for `POST /api/jobs` (Customer creates direct on-demand or society drive booking).
 * - Never accepts client `base_price` or `final_price` (server snapshots `services.base_rate`).
 * - Rejects unverified initial `before_photo_path` (T07 `/uploads/presign` requires an existing `job_id`).
 * - Calls `public.create_job()` inside `withActor()`.
 */
export function createPostJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      if (actor.role !== "customer") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers can create job bookings"
        );
      }

      const body = await parseStrictJsonBody(createJobBodySchema, request);

      if (body.before_photo_path) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "before_photo_path cannot be attached before booking creation; upload via /api/uploads/presign after job creation"
        );
      }

      if (!body.drive_id && !body.service_address && !body.flat_id) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "service_address is required for on-demand booking"
        );
      }

      if (body.drive_id && !body.flat_id) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "flat_id is required when booking into a society drive"
        );
      }

      const created = await withActor(
        actor,
        async (trx) => {
          const gates = await getAuthenticatedPlatformGates(trx);
          if (gates.maintenance_mode) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "Platform maintenance mode is active; new bookings are paused"
            );
          }
          if (!gates.bookings_enabled) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "New bookings are currently disabled by company admin"
            );
          }

          const res = await sql<{
            id: string;
            status: JobStatus;
            expires_at: Date | null;
          }>`
            SELECT id, status, expires_at
            FROM public.create_job(
              ${body.service_id}::uuid,
              ${body.location.lng}::double precision,
              ${body.location.lat}::double precision,
              ${body.service_address ?? null}::text,
              ${body.flat_id ?? null}::uuid,
              ${body.drive_id ?? null}::uuid,
              ${body.scheduled_for ?? null}::timestamptz,
              ${JSON.stringify(gates.dispatch_config)}::jsonb
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new HttpApiError(500, "internal_error", "Failed to create job");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          job_id: created.id,
          status: created.status,
          expires_at: toIsoOrNull(created.expires_at),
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

/**
 * Factory for `GET /api/me/jobs` (Customer or Worker list of own jobs, optional `?status=`).
 */
export function createGetMyJobsHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      if (actor.role !== "customer" && actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers and workers can list own jobs"
        );
      }

      const url = new URL(request.url);
      const rawStatus = url.searchParams.get("status");
      const statusFilter = rawStatus
        ? jobStatusSchema.parse(rawStatus)
        : undefined;

      const jobs = await withActor(
        actor,
        async (trx) => fetchJobsListForActor(trx, actor, statusFilter),
        deps.dbClient
      );

      return NextResponse.json(jobs, {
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

/**
 * Factory for `GET /api/jobs/[id]` (Customer & assigned Worker polling endpoint).
 * - Never selects or returns `arrival_otp_hash`, `phone`, or `kyc_provider_ref`.
 * - Calls `advance_wave()` strictly when caller is `customer` AND `job.status === 'open'`.
 * - Returns `404 not_found` when RLS returns 0 rows (no cross-tenant existence oracle).
 */
export function createGetJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "customer" && actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers and assigned workers can poll this job"
        );
      }

      const payload = await withActor(
        actor,
        async (trx) => {
          const job = await fetchSafeJobForActor(trx, actor, jobId, {
            advanceWaveIfCustomerOpen: true,
            otpSecret:
              deps.otpSecret !== undefined
                ? deps.otpSecret
                : getSessionSigningSecret(deps.envSource ?? process.env),
          });
          if (!job) {
            throw new HttpApiError(404, "not_found", "Job not found");
          }
          return job;
        },
        deps.dbClient
      );

      return NextResponse.json(payload, {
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

/**
 * Factory for `POST /api/jobs/[id]/cancel` (Customer or Worker cancel via T04 `transition_job()`).
 */
export function createCancelJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "customer" && actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers and assigned workers can cancel jobs"
        );
      }

      const body = await parseStrictJsonBody(cancelJobBodySchema, request);

      const updatedStatus = await withActor(
        actor,
        async (trx) => {
          const existing = await trx
            .selectFrom("jobs")
            .select(["id", "status", "drive_id", "expires_at"])
            .where("id", "=", jobId)
            .executeTakeFirst();

          if (!existing) {
            throw new HttpApiError(404, "not_found", "Job not found");
          }

          let targetStatus: JobStatus = "cancelled_by_customer";
          if (actor.role === "worker") {
            const isOnDemandActive =
              existing.drive_id === null &&
              existing.expires_at !== null &&
              existing.expires_at > new Date();
            targetStatus = isOnDemandActive ? "open" : "cancelled_by_worker";
          }

          const res = await sql<{ status: JobStatus }>`
            SELECT status
            FROM public.transition_job(
              ${jobId}::uuid,
              ${targetStatus}::public.job_status,
              ${JSON.stringify({ reason: body.reason })}::jsonb
            )
          `.execute(trx);

          return res.rows[0]?.status ?? targetStatus;
        },
        deps.dbClient
      );

      return NextResponse.json(
        { status: updatedStatus },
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

/**
 * Factory for `POST /api/jobs/[id]/claim` (Worker atomic first-claim-wins).
 * Calls T05 `public.claim_job(job_id)` inside `withActor()` and projects safe job fields
 * (explicitly omitting `arrival_otp_hash` and customer `phone`).
 */
export function createClaimJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      // Reject unexpected body fields while allowing an empty body (contract: Request none)
      const rawBody = await request.text();
      if (rawBody.trim().length > 0) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          throw new HttpApiError(400, "validation_failed", "Malformed JSON body");
        }
        emptyBodySchema.parse(parsedJson);
      }

      if (actor.role !== "worker") {
        throw new HttpApiError(403, "forbidden", "Only workers can claim jobs");
      }

      const effectiveSecret =
        deps.otpSecret !== undefined
          ? deps.otpSecret
          : getSessionSigningSecret(deps.envSource ?? process.env);

      const payload = await withActor(
        actor,
        async (trx) => {
          const claimRes = await sql<SafeJobRow>`
            SELECT
              j.id,
              j.box_code,
              j.customer_id,
              j.worker_id,
              j.drive_id,
              j.flat_id,
              j.service_id,
              s.name AS service_name,
              j.status,
              j.service_address,
              public.ST_Y(j.location::geometry) AS lat,
              public.ST_X(j.location::geometry) AS lng,
              j.base_price,
              j.final_price,
              j.claim_seq,
              j.before_photo_path,
              j.after_photo_path,
              j.scheduled_for,
              j.claimed_at,
              j.completed_at,
              j.warranty_expires_at,
              j.channel_closed_at,
              j.cancelled_at,
              j.cancel_reason,
              j.expires_at,
              j.created_at
            FROM public.claim_job(${jobId}::uuid) AS j
            JOIN public.services s ON s.id = j.service_id
          `.execute(trx);

          const claimedRow = claimRes.rows[0];
          if (!claimedRow) {
            throw new HttpApiError(500, "internal_error", "Failed to claim job");
          }

          if (
            effectiveSecret &&
            effectiveSecret.length >= 32 &&
            claimedRow.status === "assigned" &&
            claimedRow.claim_seq >= 1
          ) {
            const derivedOtp = deriveArrivalOtp({
              jobId: claimedRow.id,
              claimSeq: claimedRow.claim_seq,
              secret: effectiveSecret,
            });
            const otpHashHex = hashArrivalOtpSha256(derivedOtp);
            await sql`
              SELECT public.set_job_arrival_otp_hash(
                ${claimedRow.id}::uuid,
                ${claimedRow.claim_seq}::int,
                ${otpHashHex}::text
              )
            `.execute(trx);
          }

          const custProfile = await trx
            .selectFrom("public_profiles")
            .select(["id", "full_name"])
            .where("id", "=", claimedRow.customer_id)
            .executeTakeFirst();

          return {
            ...formatSafeJobPayload(claimedRow),
            customer: custProfile?.id
              ? {
                  id: custProfile.id,
                  full_name: custProfile.full_name ?? "Customer",
                }
              : null,
          };
        },
        deps.dbClient
      );

      return NextResponse.json(payload, {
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

/**
 * Factory for `POST /api/jobs/[id]/arrive` (Worker arrival OTP verification -> arrived_on_site -> in_progress).
 * - Checks active lockout before comparing OTP (returns 409 conflict with locked_until / retry_after_seconds).
 * - Compares submitted OTP against `jobs.arrival_otp_hash` using `crypto.timingSafeEqual` on fixed 32-byte SHA-256 buffers.
 * - Commits wrong attempts in a dedicated transaction via `record_arrival_otp_failure()` so 5 failures persist cleanly.
 * - On match, transitions `assigned -> arrived_on_site -> in_progress` inside one transaction (`job_events` logs both).
 */
export function createArriveJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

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
          "Only assigned workers can verify arrival OTP"
        );
      }

      const body = await parseStrictJsonBody(arriveJobBodySchema, request);

      // Step 1: Read current OTP hash and lockout state inside RLS-scoped txn
      const jobState = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            status: JobStatus;
            arrival_otp_hash: string | null;
            arrival_otp_attempts: number;
            arrival_otp_locked_until: Date | null;
            server_now: Date;
          }>`
            SELECT
              j.id,
              j.status,
              j.arrival_otp_hash,
              j.arrival_otp_attempts,
              j.arrival_otp_locked_until,
              now() AS server_now
            FROM public.jobs j
            WHERE j.id = ${jobId}::uuid
          `.execute(trx);

          return res.rows[0] ?? null;
        },
        deps.dbClient
      );

      if (!jobState) {
        throw new HttpApiError(404, "not_found", "Job not found");
      }

      if (jobState.status !== "assigned") {
        throw new HttpApiError(
          409,
          "conflict",
          "Arrival OTP can only be verified while the job is assigned"
        );
      }

      if (jobState.arrival_otp_locked_until) {
        const lockedMs = new Date(jobState.arrival_otp_locked_until).getTime();
        const nowMs = new Date(jobState.server_now).getTime();
        if (lockedMs > nowMs) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((lockedMs - nowMs) / 1000)
          );
          throw new HttpApiError(
            409,
            "conflict",
            "Arrival OTP verification is temporarily locked due to repeated invalid attempts",
            {
              locked_until: toIsoOrNull(jobState.arrival_otp_locked_until),
              retry_after_seconds: retryAfterSeconds,
            }
          );
        }
      }

      // Step 2: Constant-time SHA-256 OTP comparison in Node
      const otpValid = verifyArrivalOtpHash(body.otp, jobState.arrival_otp_hash);

      if (!otpValid) {
        // Step 3A: Record failure in a dedicated committed transaction (no rollback!)
        const failure = await withActor(
          actor,
          async (trx) => {
            const res = await sql<{
              outcome: string;
              attempts: number;
              locked_until: Date | null;
              server_now: Date;
            }>`
              SELECT
                f.outcome,
                f.attempts,
                f.locked_until,
                now() AS server_now
              FROM public.record_arrival_otp_failure(
                ${jobId}::uuid,
                ${ARRIVAL_OTP_CONFIG.maxAttempts}::int,
                ${ARRIVAL_OTP_CONFIG.lockoutSeconds}::int
              ) AS f
            `.execute(trx);

            return res.rows[0] ?? null;
          },
          deps.dbClient
        );

        if (failure?.outcome === "locked" && failure.locked_until) {
          const lockedMs = new Date(failure.locked_until).getTime();
          const nowMs = new Date(failure.server_now).getTime();
          throw new HttpApiError(
            409,
            "conflict",
            "Arrival OTP verification is temporarily locked due to repeated invalid attempts",
            {
              locked_until: toIsoOrNull(failure.locked_until),
              retry_after_seconds: Math.max(1, Math.ceil((lockedMs - nowMs) / 1000)),
            }
          );
        }

        const attemptsUsed = failure?.attempts ?? jobState.arrival_otp_attempts + 1;
        const remaining = Math.max(0, ARRIVAL_OTP_CONFIG.maxAttempts - attemptsUsed);

        throw new HttpApiError(
          422,
          "rule_violation",
          failure?.outcome === "locked_on_attempt"
            ? "Invalid arrival OTP. Maximum attempts reached; verification is locked for 15 minutes."
            : "Invalid arrival OTP",
          {
            attempts_used: attemptsUsed,
            remaining_attempts: remaining,
            ...(failure?.locked_until
              ? {
                  locked_until: toIsoOrNull(failure.locked_until),
                  retry_after_seconds: ARRIVAL_OTP_CONFIG.lockoutSeconds,
                }
              : {}),
          }
        );
      }

      // Step 3B: Transition assigned -> arrived_on_site -> in_progress in one atomic transaction
      const finalStatus = await withActor(
        actor,
        async (trx) => {
          await sql`
            SELECT status
            FROM public.transition_job(
              ${jobId}::uuid,
              'arrived_on_site'::public.job_status,
              ${JSON.stringify({ via: "arrive_otp" })}::jsonb
            )
          `.execute(trx);

          const startRes = await sql<{ status: JobStatus }>`
            SELECT status
            FROM public.transition_job(
              ${jobId}::uuid,
              'in_progress'::public.job_status,
              ${JSON.stringify({ via: "arrive_auto_start" })}::jsonb
            )
          `.execute(trx);

          return startRes.rows[0]?.status ?? ("in_progress" as JobStatus);
        },
        deps.dbClient
      );

      return NextResponse.json(
        { status: finalStatus },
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

/**
 * Factory for `POST /api/jobs/[id]/complete` (Worker verifies uploaded after_photo in R2 via HEAD and marks job work_completed).
 */
export function createCompleteJobHandler(deps: JobHandlerDeps = {}) {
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
          "Only assigned workers can complete jobs"
        );
      }

      const body = await parseStrictJsonBody(completeJobBodySchema, request);

      const parsedKey = parseCanonicalObjectKey(body.after_photo_path);
      if (
        !parsedKey ||
        parsedKey.jobId !== jobId ||
        parsedKey.purpose !== "after_photo"
      ) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "after_photo_path must belong to this job with purpose after_photo"
        );
      }

      // Pre-check job ownership and state cleanly without holding DB locks across R2 HEAD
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
          "Job can only be completed while in_progress"
        );
      }

      await verifyUploadedObject({
        objectKey: body.after_photo_path,
        expectedJobId: jobId,
        expectedPurpose: "after_photo",
        storage,
      });

      const updatedStatus = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{ status: JobStatus }>`
            SELECT status
            FROM public.transition_job(
              ${jobId}::uuid,
              'work_completed'::public.job_status,
              ${JSON.stringify({ after_photo_path: body.after_photo_path })}::jsonb
            )
          `.execute(trx);

          return res.rows[0]?.status ?? ("work_completed" as JobStatus);
        },
        deps.dbClient
      );

      return NextResponse.json(
        { status: updatedStatus },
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
