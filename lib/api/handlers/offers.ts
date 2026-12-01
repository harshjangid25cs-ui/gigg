import { NextResponse } from "next/server";
import {
  resolveServerActor,
  unconfiguredAuthVerifier,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";

export type HandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export type RedactedOfferDto = {
  offer_id: string;
  job_id: string;
  service: string;
  approx_distance_km: number;
  offered_price: number;
  expires_at: string;
};

/**
 * Factory for `GET /api/me/offers` (Worker polling for redacted active offers).
 * Reads exclusively from `worker_open_offers` so open `jobs` rows remain shielded by RLS.
 */
export function createGetMyOffersHandler(deps: HandlerDeps = {}) {
  const verifier = deps.verifier ?? unconfiguredAuthVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      if (actor.role !== "worker") {
        throw new HttpApiError(403, "forbidden", "Only workers can view offers");
      }

      const rows = await withActor(
        actor,
        async (trx) =>
          trx
            .selectFrom("worker_open_offers")
            .select([
              "offer_id",
              "job_id",
              "service",
              "approx_distance_km",
              "offered_price",
              "expires_at",
            ])
            .orderBy("offered_at", "desc")
            .execute(),
        deps.dbClient
      );

      const offers: RedactedOfferDto[] = rows
        .filter(
          (
            row
          ): row is {
            offer_id: string;
            job_id: string;
            service: string;
            approx_distance_km: string;
            offered_price: string;
            expires_at: Date;
          } =>
            row.offer_id !== null &&
            row.job_id !== null &&
            row.service !== null &&
            row.approx_distance_km !== null &&
            row.offered_price !== null &&
            row.expires_at !== null
        )
        .map((row) => ({
          offer_id: row.offer_id,
          job_id: row.job_id,
          service: row.service,
          approx_distance_km: Number(row.approx_distance_km),
          offered_price: Number(row.offered_price),
          expires_at:
            row.expires_at instanceof Date
              ? row.expires_at.toISOString()
              : String(row.expires_at),
        }));

      return NextResponse.json(offers, {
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
