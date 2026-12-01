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
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";
import type { DB, DriveStatus, MembershipStatus, SkillLevel } from "@/types/database";

export type SocietyHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

export const requestMembershipBodySchema = z.strictObject({
  flat_id: z.uuid(),
});

export const decideMembershipBodySchema = z.strictObject({
  decision: z.enum(["approve", "reject"]),
});

export type SocietyDriveDto = {
  id: string;
  society_id: string;
  skill_id: string;
  skill_name: string;
  scheduled_date: string;
  expires_at: string;
  status: DriveStatus;
  share_link_token: string;
  queued_jobs_count: number | null;
  assigned_jobs_count: number | null;
  created_at: string;
};

export type CustomerMembershipDto = {
  id: string;
  flat_id: string;
  block: string;
  flat_number: string;
  society_id: string;
  society_name: string;
  society_lat: number;
  society_lng: number;
  status: MembershipStatus;
  created_at: string;
};

export type CustomerCollectingDriveDto = {
  id: string;
  society_id: string;
  society_name: string;
  skill_id: string;
  skill_name: string;
  scheduled_date: string;
  expires_at: string;
  share_link_token: string;
  services: Array<{
    id: string;
    name: string;
    base_rate: number;
    required_level: SkillLevel;
  }>;
};

export type AdminSocietyWorkspaceDto = {
  societies: Array<{
    id: string;
    name: string;
    address: string;
    commission_bps: number;
  }>;
  memberships: Array<{
    id: string;
    user_id: string;
    full_name: string;
    society_id: string;
    society_name: string;
    flat_id: string;
    block: string;
    flat_number: string;
    status: MembershipStatus;
    created_at: string;
  }>;
  skills: Array<{
    id: string;
    name: string;
  }>;
  drives: SocietyDriveDto[];
};

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function toDateOnly(val: Date | string): string {
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10);
  }
  return String(val).slice(0, 10);
}

export async function fetchSocietyDrivesForActor(
  trx: Transaction<DB>,
  actor: ActorContext,
  societyId: string
): Promise<SocietyDriveDto[]> {
  if (actor.role === "society_admin") {
    const adminCheck = await sql<{ allowed: boolean }>`
      SELECT public.is_society_admin(${societyId}::uuid) AS allowed
    `.execute(trx);
    if (!adminCheck.rows[0]?.allowed) {
      throw new HttpApiError(
        403,
        "forbidden",
        "Caller is not this society's admin"
      );
    }

    const res = await sql<{
      id: string;
      society_id: string;
      skill_id: string;
      skill_name: string;
      scheduled_date: Date | string;
      expires_at: Date | string;
      status: DriveStatus;
      share_link_token: string;
      created_at: Date | string;
      queued_jobs_count: number;
      assigned_jobs_count: number;
    }>`
      SELECT
        d.id,
        d.society_id,
        d.skill_id,
        sk.name AS skill_name,
        d.scheduled_date,
        d.expires_at,
        d.status,
        d.share_link_token,
        d.created_at,
        COALESCE(SUM(CASE WHEN sdj.status = 'queued_for_drive'::public.job_status THEN 1 ELSE 0 END), 0)::int AS queued_jobs_count,
        COALESCE(SUM(CASE WHEN sdj.status = 'assigned'::public.job_status THEN 1 ELSE 0 END), 0)::int AS assigned_jobs_count
      FROM public.drives d
      JOIN public.skills sk ON sk.id = d.skill_id
      LEFT JOIN public.society_drive_jobs sdj ON sdj.drive_id = d.id
      WHERE d.society_id = ${societyId}::uuid
      GROUP BY d.id, sk.name
      ORDER BY d.created_at DESC
    `.execute(trx);

    return res.rows.map((r) => ({
      id: r.id,
      society_id: r.society_id,
      skill_id: r.skill_id,
      skill_name: r.skill_name,
      scheduled_date: toDateOnly(r.scheduled_date),
      expires_at: toIso(r.expires_at),
      status: r.status,
      share_link_token: r.share_link_token,
      queued_jobs_count: r.queued_jobs_count,
      assigned_jobs_count: r.assigned_jobs_count,
      created_at: toIso(r.created_at),
    }));
  }

  if (actor.role === "customer") {
    const memberCheck = await sql<{ allowed: boolean }>`
      SELECT public.is_society_member(${societyId}::uuid, true) AS allowed
    `.execute(trx);
    if (!memberCheck.rows[0]?.allowed) {
      throw new HttpApiError(
        403,
        "forbidden",
        "Approved society membership is required to view society drives"
      );
    }

    const res = await sql<{
      id: string;
      society_id: string;
      skill_id: string;
      skill_name: string;
      scheduled_date: Date | string;
      expires_at: Date | string;
      status: DriveStatus;
      share_link_token: string;
      created_at: Date | string;
    }>`
      SELECT
        d.id,
        d.society_id,
        d.skill_id,
        sk.name AS skill_name,
        d.scheduled_date,
        d.expires_at,
        d.status,
        d.share_link_token,
        d.created_at
      FROM public.drives d
      JOIN public.skills sk ON sk.id = d.skill_id
      WHERE d.society_id = ${societyId}::uuid
      ORDER BY d.scheduled_date ASC, d.created_at DESC
    `.execute(trx);

    return res.rows.map((r) => ({
      id: r.id,
      society_id: r.society_id,
      skill_id: r.skill_id,
      skill_name: r.skill_name,
      scheduled_date: toDateOnly(r.scheduled_date),
      expires_at: toIso(r.expires_at),
      status: r.status,
      share_link_token: r.share_link_token,
      queued_jobs_count: null,
      assigned_jobs_count: null,
      created_at: toIso(r.created_at),
    }));
  }

  throw new HttpApiError(
    403,
    "forbidden",
    "Only society admins and approved members can list society drives"
  );
}

/**
 * Fetches SSR workspace data for a Customer on `/drives`.
 */
export async function fetchCustomerDrivesWorkspaceData(
  trx: Transaction<DB>
): Promise<{
  memberships: CustomerMembershipDto[];
  collectingDrives: CustomerCollectingDriveDto[];
}> {
  const memRes = await sql<{
    id: string;
    flat_id: string;
    block: string;
    flat_number: string;
    society_id: string;
    society_name: string;
    society_lat: number;
    society_lng: number;
    status: MembershipStatus;
    created_at: Date | string;
  }>`
    SELECT
      sm.id,
      sm.flat_id,
      f.block,
      f.flat_number,
      s.id AS society_id,
      s.name AS society_name,
      public.ST_Y(s.location::geometry) AS society_lat,
      public.ST_X(s.location::geometry) AS society_lng,
      sm.status,
      sm.created_at
    FROM public.society_members sm
    JOIN public.flats f ON f.id = sm.flat_id
    JOIN public.societies s ON s.id = f.society_id
    ORDER BY sm.created_at DESC
  `.execute(trx);

  const memberships: CustomerMembershipDto[] = memRes.rows.map((r) => ({
    id: r.id,
    flat_id: r.flat_id,
    block: r.block,
    flat_number: r.flat_number,
    society_id: r.society_id,
    society_name: r.society_name,
    society_lat: Number(r.society_lat),
    society_lng: Number(r.society_lng),
    status: r.status,
    created_at: toIso(r.created_at),
  }));

  const approvedSocietyIds = Array.from(
    new Set(
      memberships
        .filter((m) => m.status === "approved")
        .map((m) => m.society_id)
    )
  );

  if (approvedSocietyIds.length === 0) {
    return { memberships, collectingDrives: [] };
  }

  const drvRes = await sql<{
    id: string;
    society_id: string;
    society_name: string;
    skill_id: string;
    skill_name: string;
    scheduled_date: Date | string;
    expires_at: Date | string;
    share_link_token: string;
  }>`
    SELECT
      d.id,
      d.society_id,
      s.name AS society_name,
      d.skill_id,
      sk.name AS skill_name,
      d.scheduled_date,
      d.expires_at,
      d.share_link_token
    FROM public.drives d
    JOIN public.societies s ON s.id = d.society_id
    JOIN public.skills sk ON sk.id = d.skill_id
    WHERE d.status = 'collecting'::public.drive_status
      AND d.expires_at > now()
    ORDER BY d.scheduled_date ASC, d.created_at DESC
  `.execute(trx);

  const svcRes = await sql<{
    id: string;
    skill_id: string;
    name: string;
    base_rate: string;
    required_level: SkillLevel;
  }>`
    SELECT id, skill_id, name, base_rate::text, required_level
    FROM public.services
    WHERE is_active = true
    ORDER BY name ASC
  `.execute(trx);

  const servicesBySkill = new Map<
    string,
    Array<{ id: string; name: string; base_rate: number; required_level: SkillLevel }>
  >();
  for (const s of svcRes.rows) {
    const list = servicesBySkill.get(s.skill_id) ?? [];
    list.push({
      id: s.id,
      name: s.name,
      base_rate: Number(s.base_rate),
      required_level: s.required_level,
    });
    servicesBySkill.set(s.skill_id, list);
  }

  const collectingDrives: CustomerCollectingDriveDto[] = drvRes.rows.map((d) => ({
    id: d.id,
    society_id: d.society_id,
    society_name: d.society_name,
    skill_id: d.skill_id,
    skill_name: d.skill_name,
    scheduled_date: toDateOnly(d.scheduled_date),
    expires_at: toIso(d.expires_at),
    share_link_token: d.share_link_token,
    services: servicesBySkill.get(d.skill_id) ?? [],
  }));

  return { memberships, collectingDrives };
}

/**
 * Fetches SSR workspace data for a Society Admin on `/drives` (strictly scoped via RLS & society_drive_jobs).
 */
export async function fetchAdminDrivesWorkspaceData(
  trx: Transaction<DB>,
  actor: ActorContext
): Promise<AdminSocietyWorkspaceDto> {
  const socRes = await trx
    .selectFrom("societies")
    .select(["id", "name", "address", "commission_bps"])
    .orderBy("created_at", "asc")
    .execute();

  const memRes = await sql<{
    id: string;
    user_id: string;
    full_name: string | null;
    society_id: string;
    society_name: string;
    flat_id: string;
    block: string;
    flat_number: string;
    status: MembershipStatus;
    created_at: Date | string;
  }>`
    SELECT
      sm.id,
      sm.user_id,
      pp.full_name,
      s.id AS society_id,
      s.name AS society_name,
      sm.flat_id,
      f.block,
      f.flat_number,
      sm.status,
      sm.created_at
    FROM public.society_members sm
    JOIN public.flats f ON f.id = sm.flat_id
    JOIN public.societies s ON s.id = f.society_id
    LEFT JOIN public.public_profiles pp ON pp.id = sm.user_id
    ORDER BY
      CASE WHEN sm.status = 'pending'::public.membership_status THEN 0 ELSE 1 END,
      sm.created_at DESC
  `.execute(trx);

  const skillRes = await trx
    .selectFrom("skills")
    .select(["id", "name"])
    .orderBy("name", "asc")
    .execute();

  const drives: SocietyDriveDto[] = [];
  for (const soc of socRes) {
    const list = await fetchSocietyDrivesForActor(trx, actor, soc.id);
    drives.push(...list);
  }

  return {
    societies: socRes.map((s) => ({
      id: s.id,
      name: s.name,
      address: s.address,
      commission_bps: s.commission_bps,
    })),
    memberships: memRes.rows.map((m) => ({
      id: m.id,
      user_id: m.user_id,
      full_name: m.full_name ?? "Resident",
      society_id: m.society_id,
      society_name: m.society_name,
      flat_id: m.flat_id,
      block: m.block,
      flat_number: m.flat_number,
      status: m.status,
      created_at: toIso(m.created_at),
    })),
    skills: skillRes,
    drives,
  };
}

/**
 * Factory for `POST /api/societies/[id]/members` (Customer requests membership for a flat).
 */
export function createRequestMembershipHandler(deps: SocietyHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: societyId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "customer") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers can request society membership"
        );
      }

      const body = await parseStrictJsonBody(requestMembershipBodySchema, request);

      const created = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            member_id: string;
            status: MembershipStatus;
          }>`
            SELECT member_id, status
            FROM public.request_society_membership(
              ${societyId}::uuid,
              ${body.flat_id}::uuid
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("request_society_membership returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          member_id: created.member_id,
          status: created.status,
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
 * Factory for `POST /api/members/[id]/decision` (Society admin approves or rejects membership).
 */
export function createDecideMembershipHandler(deps: SocietyHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: memberId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "society_admin") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only society admins can decide membership requests"
        );
      }

      const body = await parseStrictJsonBody(decideMembershipBodySchema, request);

      const decided = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            member_id: string;
            status: MembershipStatus;
          }>`
            SELECT member_id, status
            FROM public.decide_society_membership(
              ${memberId}::uuid,
              ${body.decision}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("decide_society_membership returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        { status: decided.status },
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
 * Factory for `GET /api/societies/[id]/drives` (Admin or approved society member).
 */
export function createListSocietyDrivesHandler(deps: SocietyHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: societyId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "society_admin" && actor.role !== "customer") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only society admins and approved members can list society drives"
        );
      }

      const drives = await withActor(
        actor,
        async (trx) => fetchSocietyDrivesForActor(trx, actor, societyId),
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
