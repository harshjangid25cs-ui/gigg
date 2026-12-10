import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { getAuthenticatedPlatformGates } from "@/lib/platform-settings";
import { getSessionSigningSecret } from "@/lib/env";
import { deriveArrivalOtp, hashArrivalOtpSha256 } from "@/lib/otp";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";
import type { DB, DriveStatus, SkillLevel } from "@/types/database";

export type DriveHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  otpSecret?: string | null;
  envSource?: Record<string, string | undefined>;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const createDriveBodySchema = z.strictObject({
  skill_id: z.uuid(),
  scheduled_date: z.string().regex(ISO_DATE_ONLY_RE, "scheduled_date must be YYYY-MM-DD"),
  expires_at: z.iso.datetime(),
  society_id: z.uuid().optional(),
});

export type CreateDriveBody = z.infer<typeof createDriveBodySchema>;

const emptyBodySchema = z.strictObject({});

export type RedactedOpenDriveDto = {
  drive_id: string;
  skill_id: string;
  skill_name: string;
  scheduled_date: string;
  expires_at: string;
  queued_jobs_count: number;
  total_offered_price: number;
  max_required_level: SkillLevel;
  approx_distance_km: number;
};

type AssignedDriveJobRow = {
  id: string;
  claim_seq: number;
  arrival_otp_hash: string | null;
};

function isValidCalendarDate(dateStr: string): boolean {
  if (!ISO_DATE_ONLY_RE.test(dateStr)) {
    return false;
  }
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function toDateOnly(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  return String(val).slice(0, 10);
}

async function rejectNonEmptyInvalidJsonBody(request: Request): Promise<void> {
  const rawBody = await request.text();
  if (rawBody.trim().length === 0) {
    return;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    throw new HttpApiError(400, "validation_failed", "Malformed JSON body");
  }
  emptyBodySchema.parse(parsedJson);
}

/**
 * Shared redacted query over `public.worker_open_drives` (never exposes society name/address or customer PII).
 */
export async function fetchOpenDrivesForWorker(
  trx: Transaction<DB>
): Promise<RedactedOpenDriveDto[]> {
  const rows = await sql<{
    drive_id: string;
    skill_id: string;
    skill_name: string;
    scheduled_date: Date | string;
    expires_at: Date | string;
    queued_jobs_count: number;
    total_offered_price: string;
    max_required_level: SkillLevel;
    approx_distance_km: string;
  }>`
    SELECT
      drive_id,
      skill_id,
      skill_name,
      scheduled_date,
      expires_at,
      queued_jobs_count,
      total_offered_price::text,
      max_required_level,
      approx_distance_km::text
    FROM public.worker_open_drives
    ORDER BY approx_distance_km ASC, expires_at ASC
  `.execute(trx);

  return rows.rows.map((r) => ({
    drive_id: r.drive_id,
    skill_id: r.skill_id,
    skill_name: r.skill_name,
    scheduled_date: toDateOnly(r.scheduled_date),
    expires_at: toIso(r.expires_at),
    queued_jobs_count: Number(r.queued_jobs_count),
    total_offered_price: Number(r.total_offered_price),
    max_required_level: r.max_required_level,
    approx_distance_km: Number(r.approx_distance_km),
  }));
}

/**
 * Factory for `POST /api/drives` (Society admin creates a new collecting drive).
 */
export function createCreateDriveHandler(deps: DriveHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      if (actor.role !== "society_admin") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only society admins can create drives"
        );
      }

      const body = await parseStrictJsonBody(createDriveBodySchema, request);

      if (!isValidCalendarDate(body.scheduled_date)) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "scheduled_date is not a valid calendar date"
        );
      }
      const expiresMs = Date.parse(body.expires_at);
      if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "expires_at must be a valid future timestamp"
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
              "Platform maintenance mode is active; new drives are paused"
            );
          }
          if (!gates.drives_enabled) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "Society drives are currently disabled by company admin"
            );
          }

          const res = await sql<{
            drive_id: string;
            share_link_token: string;
          }>`
            SELECT drive_id, share_link_token
            FROM public.create_society_drive(
              ${body.skill_id}::uuid,
              ${body.scheduled_date}::date,
              ${body.expires_at}::timestamptz,
              ${body.society_id ?? null}::uuid
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("create_society_drive returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          drive_id: created.drive_id,
          share_link_token: created.share_link_token,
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
 * Factory for `POST /api/drives/[id]/open` (Society admin closes collection & opens drive to eligible workers).
 */
export function createOpenDriveHandler(deps: DriveHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: driveId } = await parseParams(jobIdParamSchema, context.params);
      await rejectNonEmptyInvalidJsonBody(request);

      if (actor.role !== "society_admin") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only society admins can open drives"
        );
      }

      const opened = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            drive_id: string;
            status: DriveStatus;
            queued_jobs_count: number;
          }>`
            SELECT drive_id, status, queued_jobs_count
            FROM public.open_society_drive(${driveId}::uuid)
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("open_society_drive returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          drive_id: opened.drive_id,
          status: opened.status,
          queued_jobs_count: Number(opened.queued_jobs_count),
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

/**
 * Factory for `POST /api/drives/[id]/claim` (Worker atomic whole-drive claim).
 * Calls `public.claim_drive(id)`, assigns server-derived arrival OTP hashes via `set_job_arrival_otp_hash`,
 * and returns the safe drive payload without customer phone numbers or OTP secrets.
 */
export function createClaimDriveHandler(deps: DriveHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: driveId } = await parseParams(jobIdParamSchema, context.params);
      await rejectNonEmptyInvalidJsonBody(request);

      if (actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only workers can claim drives"
        );
      }

      const effectiveSecret =
        deps.otpSecret !== undefined
          ? deps.otpSecret
          : getSessionSigningSecret(deps.envSource ?? process.env);

      const claimedDrive = await withActor(
        actor,
        async (trx) => {
          const driveRes = await sql<{
            id: string;
            society_id: string;
            skill_id: string;
            scheduled_date: Date | string;
            share_link_token: string;
            status: DriveStatus;
            claimed_by_worker_id: string | null;
            claimed_at: Date | string | null;
            expires_at: Date | string;
            created_at: Date | string;
          }>`
            SELECT
              id,
              society_id,
              skill_id,
              scheduled_date,
              share_link_token,
              status,
              claimed_by_worker_id,
              claimed_at,
              expires_at,
              created_at
            FROM public.claim_drive(${driveId}::uuid)
          `.execute(trx);

          const row = driveRes.rows[0];
          if (!row) {
            throw new HttpApiError(500, "internal_error", "Failed to claim drive");
          }

          const jobsRes = await sql<AssignedDriveJobRow>`
            SELECT id, claim_seq, arrival_otp_hash
            FROM public.jobs
            WHERE drive_id = ${driveId}::uuid
              AND worker_id = ${actor.userId}::uuid
              AND status = 'assigned'::public.job_status
            ORDER BY id ASC
          `.execute(trx);

          if (effectiveSecret && effectiveSecret.length >= 32) {
            for (const j of jobsRes.rows) {
              if (j.claim_seq >= 1) {
                const derivedOtp = deriveArrivalOtp({
                  jobId: j.id,
                  claimSeq: j.claim_seq,
                  secret: effectiveSecret,
                });
                const otpHashHex = hashArrivalOtpSha256(derivedOtp);
                await sql`
                  SELECT public.set_job_arrival_otp_hash(
                    ${j.id}::uuid,
                    ${j.claim_seq}::int,
                    ${otpHashHex}::text
                  )
                `.execute(trx);
              }
            }
          }

          return {
            id: row.id,
            society_id: row.society_id,
            skill_id: row.skill_id,
            scheduled_date: toDateOnly(row.scheduled_date),
            status: row.status,
            claimed_by_worker_id: row.claimed_by_worker_id,
            claimed_at: row.claimed_at ? toIso(row.claimed_at) : null,
            expires_at: toIso(row.expires_at),
            created_at: toIso(row.created_at),
            assigned_jobs_count: jobsRes.rows.length,
          };
        },
        deps.dbClient
      );

      return NextResponse.json(claimedDrive, {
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
 * Factory for `GET /api/drives/open` (Worker polls nearby redacted open drives).
 */
export function createListOpenDrivesHandler(deps: DriveHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);

      if (actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only workers can poll open drives"
        );
      }

      const drives = await withActor(
        actor,
        async (trx) => fetchOpenDrivesForWorker(trx),
        deps.dbClient
      );

      return NextResponse.json(drives, {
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
