import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { paiseToDecimalString, rupeesToPaise } from "@/lib/format";
import type { DbClient } from "@/lib/db";
import { withLiveSuperAdminActor } from "@/lib/api/admin-auth";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";
import type {
  ClaimStatus,
  DB,
  DisputeStatus,
  IncidentStatus,
  IncidentType,
  JobStatus,
  SkillLevel,
} from "@/types/database";

export type OpsHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

const claimStatusFilterSchema = z.enum([
  "under_review",
  "approved",
  "rejected",
  "resolved",
]);
const disputeStatusFilterSchema = z.enum([
  "open",
  "under_review",
  "resolved",
  "dismissed",
]);
const incidentStatusFilterSchema = z.enum(["open", "investigating", "resolved"]);

export const decideClaimBodySchema = z.strictObject({
  decision: z.enum(["approve", "reject"]),
});

export const assignReworkBodySchema = z.strictObject({
  worker_id: z.uuid(),
});

export const completeReworkBodySchema = z.strictObject({
  rework_cost: z.number().finite().positive().max(99_999_999.99).optional(),
});

export const resolveDisputeBodySchema = z.strictObject({
  resolution: z.string().trim().min(1).max(1000),
  refund_amount: z.number().finite().positive().max(99_999_999.99).optional(),
  forfeit_hold: z.boolean().optional(),
});

export const resolveIncidentBodySchema = z.strictObject({
  status: z.enum(["investigating", "resolved"]),
});

export type EligibleReworkWorkerDto = {
  worker_id: string;
  full_name: string;
  skill_level: SkillLevel;
  avg_rating: number;
  rating_count: number;
};

export type OpsClaimDto = {
  id: string;
  job_id: string;
  box_code: string;
  service: string;
  required_level: SkillLevel;
  job_status: JobStatus;
  status: ClaimStatus;
  reason: string;
  claim_photo_path: string | null;
  customer_name: string;
  original_worker_name: string | null;
  rework_worker_id: string | null;
  rework_worker_name: string | null;
  hold_amount: number | null;
  hold_status: string | null;
  rework_cost: number | null;
  platform_topup: number;
  created_at: string;
  resolved_at: string | null;
  eligible_workers: EligibleReworkWorkerDto[];
};

export type OpsDisputeDto = {
  id: string;
  job_id: string;
  box_code: string;
  service: string;
  job_status: JobStatus;
  status: DisputeStatus;
  reason: string;
  evidence_paths: string[];
  opened_by_name: string;
  customer_name: string;
  worker_name: string | null;
  paid_total: number | null;
  refund_id: string | null;
  refund_amount: number | null;
  resolution: string | null;
  created_at: string;
  resolved_at: string | null;
};

export type OpsIncidentDto = {
  id: string;
  job_id: string | null;
  box_code: string | null;
  reporter_id: string;
  reporter_name: string;
  incident_type: IncidentType;
  description: string | null;
  status: IncidentStatus;
  location: { lat: number; lng: number } | null;
  created_at: string;
  resolved_at: string | null;
};

function assertSuperAdmin(actor: ActorContext): void {
  if (actor.role !== "super_admin") {
    throw new HttpApiError(
      403,
      "forbidden",
      "Only operations administrators (super_admin) can access this resource"
    );
  }
}

function normalizePositiveRupees(
  raw: number | undefined,
  fieldName: string
): string | null {
  if (raw === undefined) {
    return null;
  }
  const paise = rupeesToPaise(raw);
  if (!Number.isInteger(paise) || paise <= 0 || Math.abs(raw * 100 - paise) > 0.001) {
    throw new HttpApiError(
      422,
      "rule_violation",
      `${fieldName} must be a positive rupee amount with at most 2 decimal places`
    );
  }
  return paiseToDecimalString(paise);
}

function parseStatusQuery<TSchema extends z.ZodType>(
  urlStr: string,
  schema: TSchema
): z.infer<TSchema> | undefined {
  const url = new URL(urlStr);
  for (const key of url.searchParams.keys()) {
    if (key !== "status") {
      throw new HttpApiError(
        400,
        "validation_failed",
        `Unsupported query parameter: ${key}`
      );
    }
  }
  const raw = url.searchParams.get("status");
  if (raw === null || raw === "") {
    return undefined;
  }
  return schema.parse(raw);
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function toIsoOrNull(val: Date | string | null): string | null {
  return val ? toIso(val) : null;
}

function parseEvidencePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

/**
 * Queries warranty claims + matching KYC-verified eligible rework candidates (`public_profiles` only;
 * never `users.phone`, `kyc_provider_ref`, or `provider_fund_account_id`).
 */
export async function fetchOpsClaimsList(
  trx: Transaction<DB>,
  statusFilter?: ClaimStatus
): Promise<OpsClaimDto[]> {
  type RawClaimRow = {
    id: string;
    job_id: string;
    box_code: string;
    skill_id: string;
    service_name: string;
    required_level: SkillLevel;
    job_status: JobStatus;
    status: ClaimStatus;
    reason: string;
    claim_photo_path: string | null;
    customer_name: string | null;
    original_worker_name: string | null;
    rework_worker_id: string | null;
    rework_worker_name: string | null;
    hold_amount: string | null;
    hold_status: string | null;
    rework_cost: string | null;
    platform_topup: string;
    created_at: Date | string;
    resolved_at: Date | string | null;
  };

  const statusClause = statusFilter
    ? sql`WHERE wc.status = ${statusFilter}::public.claim_status`
    : sql``;

  const claimsRes = await sql<RawClaimRow>`
    SELECT
      wc.id,
      wc.job_id,
      j.box_code,
      s.skill_id,
      s.name AS service_name,
      s.required_level,
      j.status AS job_status,
      wc.status,
      wc.reason,
      wc.claim_photo_path,
      cust_pp.full_name AS customer_name,
      orig_pp.full_name AS original_worker_name,
      wc.rework_worker_id,
      rw_pp.full_name AS rework_worker_name,
      wh.amount AS hold_amount,
      wh.status AS hold_status,
      wc.rework_cost,
      wc.platform_topup,
      wc.created_at,
      wc.resolved_at
    FROM public.warranty_claims wc
    JOIN public.jobs j ON j.id = wc.job_id
    JOIN public.services s ON s.id = j.service_id
    LEFT JOIN public.warranty_holds wh ON wh.job_id = j.id
    LEFT JOIN public.public_profiles cust_pp ON cust_pp.id = j.customer_id
    LEFT JOIN public.public_profiles orig_pp ON orig_pp.id = j.worker_id
    LEFT JOIN public.public_profiles rw_pp ON rw_pp.id = wc.rework_worker_id
    ${statusClause}
    ORDER BY wc.created_at DESC
  `.execute(trx);

  type RawWorkerCandidate = {
    worker_id: string;
    skill_id: string;
    full_name: string | null;
    skill_level: SkillLevel;
    avg_rating: string;
    rating_count: number;
  };

  const skillIds = Array.from(new Set(claimsRes.rows.map((c) => c.skill_id)));
  const candidatesBySkill = new Map<string, RawWorkerCandidate[]>();

  if (skillIds.length > 0) {
    const candidatesRes = await sql<RawWorkerCandidate>`
      SELECT
        wp.user_id AS worker_id,
        ws.skill_id,
        pp.full_name,
        ws.skill_level,
        wp.avg_rating,
        wp.rating_count
      FROM public.worker_profiles wp
      JOIN public.worker_skills ws ON ws.worker_id = wp.user_id
      LEFT JOIN public.public_profiles pp ON pp.id = wp.user_id
      WHERE wp.kyc_status = 'verified'::public.kyc_status
        AND ws.skill_id = ANY(${skillIds}::uuid[])
      ORDER BY wp.avg_rating DESC, wp.rating_count DESC, wp.user_id ASC
    `.execute(trx);

    for (const row of candidatesRes.rows) {
      const list = candidatesBySkill.get(row.skill_id) ?? [];
      list.push(row);
      candidatesBySkill.set(row.skill_id, list);
    }
  }

  return claimsRes.rows.map((r) => {
    const skillCandidates = candidatesBySkill.get(r.skill_id) ?? [];
    const eligible_workers: EligibleReworkWorkerDto[] = skillCandidates
      .filter((w) => r.required_level === "standard" || w.skill_level === "heavy")
      .map((w) => ({
        worker_id: w.worker_id,
        full_name: w.full_name ?? "Verified Worker",
        skill_level: w.skill_level,
        avg_rating: Number(w.avg_rating),
        rating_count: w.rating_count,
      }));

    return {
      id: r.id,
      job_id: r.job_id,
      box_code: r.box_code,
      service: r.service_name,
      required_level: r.required_level,
      job_status: r.job_status,
      status: r.status,
      reason: r.reason,
      claim_photo_path: r.claim_photo_path ?? null,
      customer_name: r.customer_name ?? "Customer",
      original_worker_name: r.original_worker_name ?? null,
      rework_worker_id: r.rework_worker_id ?? null,
      rework_worker_name: r.rework_worker_name ?? null,
      hold_amount: r.hold_amount !== null ? Number(r.hold_amount) : null,
      hold_status: r.hold_status ?? null,
      rework_cost: r.rework_cost !== null ? Number(r.rework_cost) : null,
      platform_topup: Number(r.platform_topup),
      created_at: toIso(r.created_at),
      resolved_at: toIsoOrNull(r.resolved_at),
      eligible_workers,
    };
  });
}

export async function fetchOpsDisputesList(
  trx: Transaction<DB>,
  statusFilter?: DisputeStatus
): Promise<OpsDisputeDto[]> {
  type RawDisputeRow = {
    id: string;
    job_id: string;
    box_code: string;
    service_name: string;
    job_status: JobStatus;
    status: DisputeStatus;
    reason: string;
    evidence_paths: unknown;
    opened_by_name: string | null;
    customer_name: string | null;
    worker_name: string | null;
    paid_total: string | null;
    refund_id: string | null;
    refund_amount: string | null;
    resolution: string | null;
    created_at: Date | string;
    resolved_at: Date | string | null;
  };

  const statusClause = statusFilter
    ? sql`WHERE d.status = ${statusFilter}::public.dispute_status`
    : sql``;

  const res = await sql<RawDisputeRow>`
    SELECT
      d.id,
      d.job_id,
      j.box_code,
      s.name AS service_name,
      j.status AS job_status,
      d.status,
      d.reason,
      d.evidence_paths,
      open_pp.full_name AS opened_by_name,
      cust_pp.full_name AS customer_name,
      wrk_pp.full_name AS worker_name,
      paid_p.total_amount AS paid_total,
      rf.id AS refund_id,
      rf.amount AS refund_amount,
      d.resolution,
      d.created_at,
      d.resolved_at
    FROM public.disputes d
    JOIN public.jobs j ON j.id = d.job_id
    JOIN public.services s ON s.id = j.service_id
    LEFT JOIN public.public_profiles open_pp ON open_pp.id = d.opened_by
    LEFT JOIN public.public_profiles cust_pp ON cust_pp.id = j.customer_id
    LEFT JOIN public.public_profiles wrk_pp ON wrk_pp.id = j.worker_id
    LEFT JOIN LATERAL (
      SELECT p.total_amount
      FROM public.payments p
      WHERE p.job_id = j.id
        AND p.status = 'paid'::public.payment_status
      ORDER BY p.attempt_number DESC
      LIMIT 1
    ) paid_p ON true
    LEFT JOIN LATERAL (
      SELECT r.id, r.amount
      FROM public.refunds r
      WHERE r.job_id = j.id
      ORDER BY r.created_at DESC
      LIMIT 1
    ) rf ON true
    ${statusClause}
    ORDER BY d.created_at DESC
  `.execute(trx);

  return res.rows.map((r) => ({
    id: r.id,
    job_id: r.job_id,
    box_code: r.box_code,
    service: r.service_name,
    job_status: r.job_status,
    status: r.status,
    reason: r.reason,
    evidence_paths: parseEvidencePaths(r.evidence_paths),
    opened_by_name: r.opened_by_name ?? "Participant",
    customer_name: r.customer_name ?? "Customer",
    worker_name: r.worker_name ?? null,
    paid_total: r.paid_total !== null ? Number(r.paid_total) : null,
    refund_id: r.refund_id ?? null,
    refund_amount: r.refund_amount !== null ? Number(r.refund_amount) : null,
    resolution: r.resolution ?? null,
    created_at: toIso(r.created_at),
    resolved_at: toIsoOrNull(r.resolved_at),
  }));
}

export async function fetchOpsIncidentsList(
  trx: Transaction<DB>,
  statusFilter?: IncidentStatus
): Promise<OpsIncidentDto[]> {
  type RawIncidentRow = {
    id: string;
    job_id: string | null;
    box_code: string | null;
    reporter_id: string;
    reporter_name: string | null;
    incident_type: IncidentType;
    description: string | null;
    status: IncidentStatus;
    lat: number | null;
    lng: number | null;
    created_at: Date | string;
    resolved_at: Date | string | null;
  };

  const statusClause = statusFilter
    ? sql`WHERE i.status = ${statusFilter}::public.incident_status`
    : sql``;

  const res = await sql<RawIncidentRow>`
    SELECT
      i.id,
      i.job_id,
      j.box_code,
      i.reporter_id,
      rep_pp.full_name AS reporter_name,
      i.incident_type,
      i.description,
      i.status,
      CASE WHEN i.location IS NOT NULL THEN public.ST_Y(i.location::geometry) ELSE NULL END AS lat,
      CASE WHEN i.location IS NOT NULL THEN public.ST_X(i.location::geometry) ELSE NULL END AS lng,
      i.created_at,
      i.resolved_at
    FROM public.incidents i
    LEFT JOIN public.jobs j ON j.id = i.job_id
    LEFT JOIN public.public_profiles rep_pp ON rep_pp.id = i.reporter_id
    ${statusClause}
    ORDER BY i.created_at DESC
  `.execute(trx);

  return res.rows.map((r) => ({
    id: r.id,
    job_id: r.job_id ?? null,
    box_code: r.box_code ?? null,
    reporter_id: r.reporter_id,
    reporter_name: r.reporter_name ?? "User",
    incident_type: r.incident_type,
    description: r.description ?? null,
    status: r.status,
    location:
      r.lat !== null && r.lng !== null
        ? { lat: Number(r.lat), lng: Number(r.lng) }
        : null,
    created_at: toIso(r.created_at),
    resolved_at: toIsoOrNull(r.resolved_at),
  }));
}

export async function fetchOpsConsoleWorkspaceData(trx: Transaction<DB>) {
  const [claims, disputes, incidents] = await Promise.all([
    fetchOpsClaimsList(trx),
    fetchOpsDisputesList(trx),
    fetchOpsIncidentsList(trx),
  ]);
  return { claims, disputes, incidents };
}

export function createListOpsClaimsHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const status = parseStatusQuery(request.url, claimStatusFilterSchema);

      const claims = await withLiveSuperAdminActor(
        actor,
        (trx) => fetchOpsClaimsList(trx, status),
        deps.dbClient
      );

      return NextResponse.json(claims, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createDecideClaimHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const { id: claimId } = await parseParams(jobIdParamSchema, context.params);
      const body = await parseStrictJsonBody(decideClaimBodySchema, request);

      const row = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            claim_id: string;
            status: ClaimStatus;
            job_status: JobStatus;
          }>`
            SELECT claim_id, status, job_status
            FROM public.decide_warranty_claim(
              ${claimId}::uuid,
              ${body.decision}::text
            )
          `.execute(trx);

          const out = res.rows[0];
          if (!out) {
            throw new Error("decide_warranty_claim returned no row");
          }
          return out;
        },
        deps.dbClient
      );

      return NextResponse.json(row, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAssignReworkHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const { id: claimId } = await parseParams(jobIdParamSchema, context.params);
      const body = await parseStrictJsonBody(assignReworkBodySchema, request);

      const row = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            claim_id: string;
            status: ClaimStatus;
            rework_worker_id: string;
            job_status: JobStatus;
          }>`
            SELECT claim_id, status, rework_worker_id, job_status
            FROM public.assign_warranty_rework(
              ${claimId}::uuid,
              ${body.worker_id}::uuid
            )
          `.execute(trx);

          const out = res.rows[0];
          if (!out) {
            throw new Error("assign_warranty_rework returned no row");
          }
          return out;
        },
        deps.dbClient
      );

      return NextResponse.json(row, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createCompleteReworkHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const { id: claimId } = await parseParams(jobIdParamSchema, context.params);
      const body = await parseStrictJsonBody(completeReworkBodySchema, request);
      const reworkCost = normalizePositiveRupees(body.rework_cost, "rework_cost");

      const row = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            claim_id: string;
            status: ClaimStatus;
            rework_cost: string;
            platform_topup: string;
            payout_id: string;
            payout_key: string;
            job_status: JobStatus;
          }>`
            SELECT claim_id, status, rework_cost, platform_topup, payout_id, payout_key, job_status
            FROM public.complete_warranty_rework(
              ${claimId}::uuid,
              ${reworkCost}::numeric
            )
          `.execute(trx);

          const out = res.rows[0];
          if (!out) {
            throw new Error("complete_warranty_rework returned no row");
          }
          return out;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          claim_id: row.claim_id,
          status: row.status,
          rework_cost: Number(row.rework_cost),
          platform_topup: Number(row.platform_topup),
          payout_id: row.payout_id,
          payout_key: row.payout_key,
          job_status: row.job_status,
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createListOpsDisputesHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const status = parseStatusQuery(request.url, disputeStatusFilterSchema);

      const disputes = await withLiveSuperAdminActor(
        actor,
        (trx) => fetchOpsDisputesList(trx, status),
        deps.dbClient
      );

      return NextResponse.json(disputes, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createResolveDisputeHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const { id: disputeId } = await parseParams(jobIdParamSchema, context.params);
      const body = await parseStrictJsonBody(resolveDisputeBodySchema, request);
      const refundAmount = normalizePositiveRupees(
        body.refund_amount,
        "refund_amount"
      );

      const row = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            dispute_id: string;
            status: DisputeStatus;
            refund_id: string | null;
            job_status: JobStatus;
          }>`
            SELECT dispute_id, status, refund_id, job_status
            FROM public.resolve_dispute(
              ${disputeId}::uuid,
              ${body.resolution}::text,
              ${refundAmount}::numeric,
              ${body.forfeit_hold ?? false}::boolean
            )
          `.execute(trx);

          const out = res.rows[0];
          if (!out) {
            throw new Error("resolve_dispute returned no row");
          }
          return out;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          dispute_id: row.dispute_id,
          status: row.status,
          refund_id: row.refund_id ?? null,
          job_status: row.job_status,
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createListOpsIncidentsHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const status = parseStatusQuery(request.url, incidentStatusFilterSchema);

      const incidents = await withLiveSuperAdminActor(
        actor,
        (trx) => fetchOpsIncidentsList(trx, status),
        deps.dbClient
      );

      return NextResponse.json(incidents, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createResolveIncidentHandler(deps: OpsHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      const { id: incidentId } = await parseParams(jobIdParamSchema, context.params);
      const body = await parseStrictJsonBody(resolveIncidentBodySchema, request);

      const row = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            status: IncidentStatus;
            resolved_at: Date | string | null;
          }>`
            SELECT id, status, resolved_at
            FROM public.update_incident_status(
              ${incidentId}::uuid,
              ${body.status}::public.incident_status
            )
          `.execute(trx);

          const out = res.rows[0];
          if (!out) {
            throw new Error("update_incident_status returned no row");
          }
          return out;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          incident_id: row.id,
          status: row.status,
          resolved_at: toIsoOrNull(row.resolved_at),
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}
