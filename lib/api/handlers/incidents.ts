import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse } from "@/lib/api/errors";
import { parseStrictJsonBody } from "@/lib/api/validation";

export type IncidentHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export const fileIncidentBodySchema = z.strictObject({
  incident_type: z.enum(["sos", "safety", "misconduct", "fraud"]),
  job_id: z.uuid().optional(),
  description: z.string().trim().min(1).max(2000).optional(),
  location: z
    .strictObject({
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
    })
    .optional(),
});

export type FileIncidentBody = z.infer<typeof fileIncidentBodySchema>;

/**
 * Factory for `POST /api/incidents` (any authenticated role).
 * - Persists the incident row (SOS / safety / misconduct / fraud) with validated PostGIS point.
 * - Verifies job participation whenever `job_id` is supplied (Guardrail 1: `42501` -> `403`).
 * - External SOS SMS/call/push alerting stays deferred under `O-10`.
 */
export function createFileIncidentHandler(deps: IncidentHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const body = await parseStrictJsonBody(fileIncidentBodySchema, request);

      const incidentId = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{ incident_id: string }>`
            SELECT public.file_incident(
              ${body.incident_type}::public.incident_type,
              ${body.job_id ?? null}::uuid,
              ${body.description ?? null}::text,
              ${body.location?.lng ?? null}::double precision,
              ${body.location?.lat ?? null}::double precision
            ) AS incident_id
          `.execute(trx);

          const createdId = res.rows[0]?.incident_id;
          if (!createdId) {
            throw new Error("file_incident returned no incident_id");
          }
          return createdId;
        },
        deps.dbClient
      );

      return NextResponse.json(
        { incident_id: incidentId },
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
