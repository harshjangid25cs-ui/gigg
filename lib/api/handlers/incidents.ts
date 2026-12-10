import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { getSuperAdminAlertPhone, getWhatsappWorkerEnv } from "@/lib/env";
import { WhatsAppWorkerOtpProvider } from "@/lib/auth/otp-provider";
import { apiErrorResponse } from "@/lib/api/errors";
import {
  createPgRateLimiter,
  enforceRateLimit,
  type RateLimiter,
} from "@/lib/api/rate-limit";
import { parseStrictJsonBody } from "@/lib/api/validation";

export type IncidentHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  rateLimiter?: RateLimiter;
  envSource?: Record<string, string | undefined>;
  sendSosAlert?: (message: string) => Promise<void>;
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

async function dispatchBestEffortSosAlert(params: {
  incidentId: string;
  jobId?: string;
  actorRole: string;
  envSource: Record<string, string | undefined>;
  customSender?: (message: string) => Promise<void>;
}): Promise<void> {
  try {
    const text =
      `GIGGS SOS ALERT\n` +
      `Incident: ${params.incidentId}\n` +
      `Role: ${params.actorRole}` +
      (params.jobId ? `\nJob: ${params.jobId}` : "") +
      `\nOpen /ops immediately to review.`;

    if (params.customSender) {
      await params.customSender(text);
      return;
    }

    const alertPhone = getSuperAdminAlertPhone(params.envSource);
    const workerEnv = getWhatsappWorkerEnv(params.envSource);
    if (!alertPhone || !workerEnv) {
      return;
    }

    const res = await fetch(`${workerEnv.url}/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${workerEnv.secret}`,
      },
      body: JSON.stringify({ to: alertPhone, text }),
      signal: AbortSignal.timeout(3_000),
      cache: "no-store",
    });
    if (!res.ok) {
      void WhatsAppWorkerOtpProvider;
    }
  } catch {
    // Non-blocking best-effort alert: never fail SOS persistence if WA worker is offline
  }
}

/**
 * Factory for `POST /api/incidents` (any authenticated role).
 * - Persists the incident row (SOS / safety / misconduct / fraud) with validated PostGIS point.
 * - Verifies job participation whenever `job_id` is supplied (Guardrail 1: `42501` -> `403`).
 * - Rate-limited per authenticated user (`10 / 600s`).
 * - Triggers non-blocking best-effort WhatsApp SOS alert when `SUPER_ADMIN_ALERT_PHONE` is configured.
 */
export function createFileIncidentHandler(deps: IncidentHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource,
      });
      const body = await parseStrictJsonBody(fileIncidentBodySchema, request);

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, envSource);
      await enforceRateLimit(limiter, [
        {
          bucket: `incidents:user:${actor.userId}`,
          limit: 10,
          windowSeconds: 600,
        },
      ]);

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

      if (body.incident_type === "sos") {
        await dispatchBestEffortSosAlert({
          incidentId,
          jobId: body.job_id,
          actorRole: actor.role,
          envSource,
          customSender: deps.sendSosAlert,
        });
      }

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
