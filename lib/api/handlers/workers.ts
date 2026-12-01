import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import { parseStrictJsonBody } from "@/lib/api/validation";
import type { DB, KycStatus } from "@/types/database";

export type WorkerHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export const setAvailabilityBodySchema = z.strictObject({
  is_available: z.boolean(),
  location: z
    .strictObject({
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
    })
    .optional(),
});

export type SetAvailabilityBody = z.infer<typeof setAvailabilityBodySchema>;

export type SafeWorkerProfileDto = {
  user_id: string;
  kyc_status: KycStatus;
  aadhaar_last4: string | null;
  avg_rating: number;
  rating_count: number;
  is_available: boolean;
  location: { lat: number; lng: number } | null;
  last_seen_at: string | null;
};

type SafeWorkerProfileRow = {
  user_id: string;
  kyc_status: KycStatus;
  aadhaar_last4: string | null;
  avg_rating: string;
  rating_count: number;
  is_available: boolean;
  lat: number | null;
  lng: number | null;
  last_seen_at: Date | null;
};

function toIsoOrNull(val: Date | string | null): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

/**
 * Fetches the authenticated worker's safe profile inside an actor-scoped transaction.
 * Explicitly excludes `kyc_provider_ref`.
 */
export async function fetchWorkerProfileForActor(
  trx: Transaction<DB>,
  actor: ActorContext
): Promise<SafeWorkerProfileDto | null> {
  if (actor.role !== "worker") {
    return null;
  }

  const res = await sql<SafeWorkerProfileRow>`
    SELECT
      wp.user_id,
      wp.kyc_status,
      wp.aadhaar_last4,
      wp.avg_rating,
      wp.rating_count,
      wp.is_available,
      CASE WHEN wp.location IS NOT NULL THEN public.ST_Y(wp.location::geometry) ELSE NULL END AS lat,
      CASE WHEN wp.location IS NOT NULL THEN public.ST_X(wp.location::geometry) ELSE NULL END AS lng,
      wp.last_seen_at
    FROM public.worker_profiles wp
    WHERE wp.user_id = ${actor.userId}::uuid
  `.execute(trx);

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    user_id: row.user_id,
    kyc_status: row.kyc_status,
    aadhaar_last4: row.aadhaar_last4,
    avg_rating: Number(row.avg_rating),
    rating_count: row.rating_count,
    is_available: row.is_available,
    location:
      row.lat !== null && row.lng !== null
        ? { lat: Number(row.lat), lng: Number(row.lng) }
        : null,
    last_seen_at: toIsoOrNull(row.last_seen_at),
  };
}

/**
 * Factory for `POST /api/workers/me/availability` (Worker toggles online status & location).
 * Calls `public.set_worker_availability(...)` inside `withActor()`.
 */
export function createSetAvailabilityHandler(deps: WorkerHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      if (actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only workers can update worker availability"
        );
      }

      const body = await parseStrictJsonBody(setAvailabilityBodySchema, request);

      const updated = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            user_id: string;
            kyc_status: KycStatus;
            is_available: boolean;
            lat: number | null;
            lng: number | null;
            last_seen_at: Date | null;
          }>`
            SELECT
              user_id,
              kyc_status,
              is_available,
              lat,
              lng,
              last_seen_at
            FROM public.set_worker_availability(
              ${body.is_available}::boolean,
              ${body.location ? body.location.lng : null}::double precision,
              ${body.location ? body.location.lat : null}::double precision
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new HttpApiError(
              403,
              "forbidden",
              "Worker profile not found"
            );
          }

          return {
            user_id: row.user_id,
            kyc_status: row.kyc_status,
            is_available: row.is_available,
            location:
              row.lat !== null && row.lng !== null
                ? { lat: Number(row.lat), lng: Number(row.lng) }
                : null,
            last_seen_at: toIsoOrNull(row.last_seen_at),
          };
        },
        deps.dbClient
      );

      return NextResponse.json(updated, {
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
