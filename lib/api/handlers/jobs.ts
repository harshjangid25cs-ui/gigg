import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  resolveServerActor,
  unconfiguredAuthVerifier,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { DISPATCH_CONFIG } from "@/lib/config";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import { jobIdParamSchema, parseParams } from "@/lib/api/validation";
import type { JobStatus } from "@/types/database";

export type JobHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

type SafeJobRow = {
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
};

const emptyBodySchema = z.strictObject({});

function toIsoOrNull(val: Date | null): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function formatSafeJobPayload(row: SafeJobRow) {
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
  };
}

/**
 * Factory for `GET /api/jobs/[id]` (Customer & assigned Worker polling endpoint).
 * - Never selects or returns `arrival_otp_hash`, `phone`, or `kyc_provider_ref`.
 * - Calls `advance_wave()` strictly when caller is `customer` AND `job.status === 'open'`.
 * - Returns `404 not_found` when RLS returns 0 rows (no cross-tenant existence oracle).
 */
export function createGetJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? unconfiguredAuthVerifier;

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
            throw new HttpApiError(404, "not_found", "Job not found");
          }

          // Rule 3: trigger advance_wave ONLY when caller is the customer AND status is 'open'
          if (actor.role === "customer" && jobRow.status === "open") {
            await sql`
              SELECT public.advance_wave(
                ${jobId}::uuid,
                ${JSON.stringify(DISPATCH_CONFIG)}::jsonb
              )
            `.execute(trx);
          }

          const base = formatSafeJobPayload(jobRow);

          if (actor.role === "customer") {
            let worker: {
              id: string;
              full_name: string;
              avg_rating: number;
              rating_count: number;
            } | null = null;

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

            return {
              ...base,
              worker,
            };
          }

          // Worker caller holding the job: read safe counterparty name from public_profiles
          const custProfile = await trx
            .selectFrom("public_profiles")
            .select(["id", "full_name"])
            .where("id", "=", jobRow.customer_id)
            .executeTakeFirst();

          return {
            ...base,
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
 * Factory for `POST /api/jobs/[id]/claim` (Worker atomic first-claim-wins).
 * Calls T05 `public.claim_job(job_id)` inside `withActor()` and projects safe job fields
 * (explicitly omitting `arrival_otp_hash` and customer `phone`).
 */
export function createClaimJobHandler(deps: JobHandlerDeps = {}) {
  const verifier = deps.verifier ?? unconfiguredAuthVerifier;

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
