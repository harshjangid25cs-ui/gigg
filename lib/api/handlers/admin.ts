import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { maskIndianPhone } from "@/lib/auth/otp";
import type { DbClient } from "@/lib/db";
import { getRazorpayCheckoutKeyId } from "@/lib/env";
import { withLiveSuperAdminActor } from "@/lib/api/admin-auth";
import { paiseToDecimalString, rupeesToPaise } from "@/lib/format";
import {
  DEFAULT_PLATFORM_SETTINGS,
  dispatchConfigSchema,
  normalizeDispatchConfig,
  paymentGatewayModeSchema,
  type PaymentGatewayMode,
  type PlatformSettingsDto,
} from "@/lib/platform-settings";
import { UPI_VPA_REGEX } from "@/lib/payments/upi-qr";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";
import type {
  AppRole,
  DB,
  JobStatus,
  KycStatus,
  PaymentStatus,
  PayoutStatus,
  PayoutType,
  RefundStatus,
  SkillLevel,
} from "@/types/database";

export type AdminHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  envSource?: Record<string, string | undefined>;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

// ==================== ZOD SCHEMAS ====================

export const updatePlatformSettingsBodySchema = z
  .strictObject({
    app_name: z.string().trim().min(1).max(60).optional(),
    tagline: z.string().trim().min(1).max(120).optional(),
    city_name: z.string().trim().min(1).max(60).optional(),
    hero_badge_text: z.string().trim().min(1).max(80).optional(),
    hero_title: z.string().trim().min(1).max(140).optional(),
    hero_subtitle: z.string().trim().min(1).max(400).optional(),
    announcement_banner: z.string().trim().max(240).nullable().optional(),
    maintenance_mode: z.boolean().optional(),
    bookings_enabled: z.boolean().optional(),
    drives_enabled: z.boolean().optional(),
    poll_interval_ms: z.number().int().min(1000).max(60_000).optional(),
    dispatch_config: dispatchConfigSchema.optional(),
    worker_share_bps: z.number().int().min(0).max(10_000).optional(),
    warranty_hold_bps: z.number().int().min(0).max(10_000).optional(),
    platform_fee_bps: z.number().int().min(0).max(10_000).optional(),
    default_society_commission_bps: z
      .number()
      .int()
      .min(0)
      .max(10_000)
      .optional(),
    warranty_hours: z.number().int().min(1).max(720).optional(),
    wa_otp_template: z.string().trim().max(500).nullable().optional(),
    merchant_upi_vpa: z
      .string()
      .trim()
      .regex(UPI_VPA_REGEX, "Valid merchant UPI VPA (e.g. name@bank) required")
      .optional(),
    merchant_payee_name: z.string().trim().min(1).max(120).optional(),
    active_payment_gateway: paymentGatewayModeSchema.optional(),
    upi_auto_confirm: z.boolean().optional(),
    upi_adjustment_bps: z.number().int().min(-5000).max(5000).optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: "At least one settings field must be provided",
  });

export const createSkillBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(
      /^[a-z0-9][a-z0-9_ -]*$/i,
      "Skill name must start with a letter or digit"
    ),
});

export const createServiceBodySchema = z.strictObject({
  skill_id: z.uuid(),
  name: z.string().trim().min(2).max(120),
  required_level: z.enum(["standard", "heavy"]),
  visit_fee: z.number().finite().positive().max(99_999_999.99),
  base_rate: z.number().finite().positive().max(99_999_999.99),
  is_active: z.boolean().optional(),
});

export const updateServiceBodySchema = z
  .strictObject({
    skill_id: z.uuid().optional(),
    name: z.string().trim().min(2).max(120).optional(),
    required_level: z.enum(["standard", "heavy"]).optional(),
    visit_fee: z.number().finite().positive().max(99_999_999.99).optional(),
    base_rate: z.number().finite().positive().max(99_999_999.99).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: "At least one service field must be provided",
  });

export const setUserRoleBodySchema = z.strictObject({
  role: z.enum(["customer", "worker", "society_admin", "super_admin"]),
});

export const reviewWorkerKycBodySchema = z.strictObject({
  kyc_status: z.enum(["pending", "verified", "rejected"]),
  aadhaar_last4: z
    .string()
    .trim()
    .regex(/^[0-9]{4}$/, "aadhaar_last4 must be exactly 4 digits")
    .nullable()
    .optional(),
});

export const setWorkerSkillBodySchema = z.strictObject({
  skill_id: z.uuid(),
  skill_level: z.enum(["standard", "heavy"]).optional(),
  remove: z.boolean().optional(),
});

export const createSocietyBodySchema = z.strictObject({
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().min(4).max(300),
  location: z.strictObject({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  admin_user_id: z.uuid(),
  commission_bps: z.number().int().min(0).max(10_000).optional(),
});

export const updateSocietyBodySchema = z
  .strictObject({
    name: z.string().trim().min(2).max(120).optional(),
    address: z.string().trim().min(4).max(300).optional(),
    admin_user_id: z.uuid().optional(),
    commission_bps: z.number().int().min(0).max(10_000).optional(),
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: "At least one society field must be provided",
  });

export const createFlatBodySchema = z.strictObject({
  block: z.string().trim().min(1).max(32),
  flat_number: z.string().trim().min(1).max(32),
});

export const verifyPayoutAccountBodySchema = z.strictObject({
  is_verified: z.boolean(),
  provider_fund_account_id: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional(),
});

export const markPayoutPaidBodySchema = z.strictObject({
  utr_number: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{10,24}$/, "Valid 10-24 character UTR reference required"),
});

// ==================== DTO TYPES ====================

export type AdminSkillDto = {
  id: string;
  name: string;
};

export type AdminServiceDto = {
  id: string;
  skill_id: string;
  skill_name: string;
  name: string;
  required_level: SkillLevel;
  visit_fee: number;
  base_rate: number;
  is_active: boolean;
};

export type AdminUserDto = {
  id: string;
  full_name: string;
  masked_phone: string;
  role: AppRole;
  onboarded_at: string | null;
  created_at: string;
};

export type AdminWorkerSkillDto = {
  skill_id: string;
  skill_name: string;
  skill_level: SkillLevel;
};

export type AdminWorkerDto = {
  user_id: string;
  full_name: string;
  masked_phone: string;
  kyc_status: KycStatus;
  aadhaar_last4: string | null;
  avg_rating: number;
  rating_count: number;
  is_available: boolean;
  last_seen_at: string | null;
  skills: AdminWorkerSkillDto[];
};

export type AdminFlatDto = {
  id: string;
  block: string;
  flat_number: string;
};

export type AdminSocietyDto = {
  id: string;
  name: string;
  address: string;
  admin_user_id: string;
  admin_name: string;
  commission_bps: number;
  flats_count: number;
  flats: AdminFlatDto[];
  created_at: string;
};

export type AdminJobDto = {
  id: string;
  box_code: string;
  service_name: string;
  customer_name: string;
  worker_name: string | null;
  status: JobStatus;
  base_price: number;
  final_price: number | null;
  created_at: string;
};

export type AdminPaymentDto = {
  id: string;
  job_id: string;
  box_code: string;
  customer_name: string;
  attempt_number: number;
  total_amount: number;
  worker_initial_payout: number;
  warranty_hold_amount: number;
  platform_gross_fee: number;
  society_admin_commission: number;
  platform_net_revenue: number;
  payment_method: string;
  upi_adjustment_amount: number;
  utr_number: string | null;
  payer_vpa: string | null;
  upi_verification_status: string | null;
  upi_verified_at: string | null;
  upi_rejection_reason: string | null;
  status: PaymentStatus;
  created_at: string;
};

export type AdminPayoutDto = {
  id: string;
  job_id: string;
  recipient_name: string;
  payout_type: PayoutType;
  amount: number;
  status: PayoutStatus;
  provider_ref: string | null;
  created_at: string;
  processed_at: string | null;
};

export type AdminPayoutAccountDto = {
  id: string;
  user_id: string;
  full_name: string;
  role: AppRole;
  account_type: string;
  upi_vpa: string | null;
  account_holder_name: string | null;
  account_last4: string | null;
  is_default: boolean;
  is_verified: boolean;
  has_fund_account: boolean;
  created_at: string;
};

export type AdminRefundDto = {
  id: string;
  job_id: string;
  payment_id: string;
  amount: number;
  reason: string;
  status: RefundStatus;
  created_at: string;
};

export type AdminOverviewDto = {
  settings: PlatformSettingsDto;
  skills: AdminSkillDto[];
  services: AdminServiceDto[];
  users: AdminUserDto[];
  workers: AdminWorkerDto[];
  societies: AdminSocietyDto[];
  jobs: AdminJobDto[];
  payments: AdminPaymentDto[];
  payouts: AdminPayoutDto[];
  payout_accounts: AdminPayoutAccountDto[];
  refunds: AdminRefundDto[];
  summary: {
    total_users: number;
    total_workers: number;
    pending_kyc_workers: number;
    active_services: number;
    total_societies: number;
    total_jobs: number;
    paid_volume_rupees: number;
    queued_payouts_count: number;
    open_claims_count: number;
    open_disputes_count: number;
    open_incidents_count: number;
  };
};

// ==================== HELPERS ====================

function assertSuperAdmin(actor: ActorContext): void {
  if (actor.role !== "super_admin") {
    throw new HttpApiError(
      403,
      "forbidden",
      "Company Admin controls are restricted to super_admin accounts"
    );
  }
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function toIsoOrNull(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapSettingsRow(row: {
  app_name: string;
  tagline: string;
  city_name: string;
  hero_badge_text: string;
  hero_title: string;
  hero_subtitle: string;
  announcement_banner: string | null;
  maintenance_mode: boolean;
  bookings_enabled: boolean;
  drives_enabled: boolean;
  poll_interval_ms: number;
  dispatch_config: unknown;
  worker_share_bps: number;
  warranty_hold_bps: number;
  platform_fee_bps: number;
  default_society_commission_bps: number;
  warranty_hours: number;
  wa_otp_template: string | null;
  merchant_upi_vpa: string;
  merchant_payee_name: string;
  active_payment_gateway: string;
  upi_auto_confirm: boolean;
  upi_adjustment_bps: number;
  updated_at: Date | string;
}, envSource?: Record<string, string | undefined>): PlatformSettingsDto {
  const gatewayParsed = paymentGatewayModeSchema.safeParse(
    row.active_payment_gateway
  );
  const gatewayMode: PaymentGatewayMode = gatewayParsed.success
    ? gatewayParsed.data
    : "auto";
  return {
    app_name: row.app_name,
    tagline: row.tagline,
    city_name: row.city_name,
    hero_badge_text: row.hero_badge_text,
    hero_title: row.hero_title,
    hero_subtitle: row.hero_subtitle,
    announcement_banner: row.announcement_banner,
    maintenance_mode: Boolean(row.maintenance_mode),
    bookings_enabled: Boolean(row.bookings_enabled),
    drives_enabled: Boolean(row.drives_enabled),
    poll_interval_ms: Number(row.poll_interval_ms),
    dispatch_config: normalizeDispatchConfig(row.dispatch_config),
    worker_share_bps: Number(row.worker_share_bps),
    warranty_hold_bps: Number(row.warranty_hold_bps),
    platform_fee_bps: Number(row.platform_fee_bps),
    default_society_commission_bps: Number(row.default_society_commission_bps),
    warranty_hours: Number(row.warranty_hours),
    wa_otp_template: row.wa_otp_template ?? null,
    merchant_upi_vpa:
      row.merchant_upi_vpa || DEFAULT_PLATFORM_SETTINGS.merchant_upi_vpa,
    merchant_payee_name:
      row.merchant_payee_name || DEFAULT_PLATFORM_SETTINGS.merchant_payee_name,
    razorpay_checkout_enabled: Boolean(getRazorpayCheckoutKeyId(envSource)),
    active_payment_gateway: gatewayMode,
    upi_auto_confirm: Boolean(row.upi_auto_confirm),
    upi_adjustment_bps: Number(row.upi_adjustment_bps ?? 0),
    updated_at: toIso(row.updated_at),
  };
}

function safeRevalidateAdminPages(): void {
  try {
    revalidatePath("/", "layout");
    revalidatePath("/jobs/new");
    revalidatePath("/drives");
    revalidatePath("/admin");
  } catch {
    // No Next.js request store in Vitest unit/integration tests
  }
}

function validatePositiveRupeesToDecimalString(
  val: number,
  fieldLabel: string
): string {
  const paise = rupeesToPaise(val);
  if (!Number.isInteger(paise) || paise <= 0) {
    throw new HttpApiError(
      400,
      "validation_failed",
      `${fieldLabel} must be a positive amount in rupees`
    );
  }
  return paiseToDecimalString(paise);
}

// ==================== WORKSPACE QUERY ====================

export async function fetchAdminOverviewData(
  trx: Transaction<DB>
): Promise<AdminOverviewDto> {
  const [
    settingsRow,
    skillRows,
    serviceRows,
    userRows,
    workerRows,
    workerSkillRows,
    societyRows,
    flatRows,
    jobRows,
    paymentRows,
    payoutRows,
    payoutAccountRes,
    refundRows,
    countsRes,
  ] = await Promise.all([
    trx
      .selectFrom("platform_settings")
      .select([
        "app_name",
        "tagline",
        "city_name",
        "hero_badge_text",
        "hero_title",
        "hero_subtitle",
        "announcement_banner",
        "maintenance_mode",
        "bookings_enabled",
        "drives_enabled",
        "poll_interval_ms",
        "dispatch_config",
        "worker_share_bps",
        "warranty_hold_bps",
        "platform_fee_bps",
        "default_society_commission_bps",
        "warranty_hours",
        "wa_otp_template",
        "merchant_upi_vpa",
        "merchant_payee_name",
        "active_payment_gateway",
        "upi_auto_confirm",
        "upi_adjustment_bps",
        "updated_at",
      ])
      .where("id", "=", 1)
      .executeTakeFirst(),
    trx
      .selectFrom("skills")
      .select(["id", "name"])
      .orderBy("name", "asc")
      .execute(),
    trx
      .selectFrom("services as s")
      .innerJoin("skills as sk", "sk.id", "s.skill_id")
      .select([
        "s.id",
        "s.skill_id",
        "sk.name as skill_name",
        "s.name",
        "s.required_level",
        "s.visit_fee",
        "s.base_rate",
        "s.is_active",
      ])
      .orderBy("sk.name", "asc")
      .orderBy("s.name", "asc")
      .execute(),
    trx
      .selectFrom("users")
      .select([
        "id",
        "full_name",
        "phone",
        "role",
        "onboarded_at",
        "created_at",
      ])
      .orderBy("created_at", "desc")
      .limit(200)
      .execute(),
    trx
      .selectFrom("worker_profiles as wp")
      .innerJoin("users as u", "u.id", "wp.user_id")
      .select([
        "wp.user_id",
        "u.full_name",
        "u.phone",
        "wp.kyc_status",
        "wp.aadhaar_last4",
        "wp.avg_rating",
        "wp.rating_count",
        "wp.is_available",
        "wp.last_seen_at",
      ])
      .orderBy("wp.kyc_status", "asc")
      .orderBy("u.full_name", "asc")
      .limit(200)
      .execute(),
    trx
      .selectFrom("worker_skills as ws")
      .innerJoin("skills as sk", "sk.id", "ws.skill_id")
      .select([
        "ws.worker_id",
        "ws.skill_id",
        "sk.name as skill_name",
        "ws.skill_level",
      ])
      .orderBy("sk.name", "asc")
      .execute(),
    trx
      .selectFrom("societies as s")
      .innerJoin("users as u", "u.id", "s.admin_user_id")
      .select([
        "s.id",
        "s.name",
        "s.address",
        "s.admin_user_id",
        "u.full_name as admin_name",
        "s.commission_bps",
        "s.created_at",
      ])
      .orderBy("s.created_at", "desc")
      .limit(100)
      .execute(),
    trx
      .selectFrom("flats")
      .select(["id", "society_id", "block", "flat_number"])
      .orderBy("block", "asc")
      .orderBy("flat_number", "asc")
      .execute(),
    trx
      .selectFrom("jobs as j")
      .innerJoin("services as s", "s.id", "j.service_id")
      .innerJoin("users as c", "c.id", "j.customer_id")
      .leftJoin("users as w", "w.id", "j.worker_id")
      .select([
        "j.id",
        "j.box_code",
        "s.name as service_name",
        "c.full_name as customer_name",
        "w.full_name as worker_name",
        "j.status",
        "j.base_price",
        "j.final_price",
        "j.created_at",
      ])
      .orderBy("j.created_at", "desc")
      .limit(50)
      .execute(),
    trx
      .selectFrom("payments as py")
      .innerJoin("jobs as j", "j.id", "py.job_id")
      .innerJoin("users as c", "c.id", "j.customer_id")
      .select([
        "py.id",
        "py.job_id",
        "j.box_code",
        "c.full_name as customer_name",
        "py.attempt_number",
        "py.total_amount",
        "py.worker_initial_payout",
        "py.warranty_hold_amount",
        "py.platform_gross_fee",
        "py.society_admin_commission",
        "py.platform_net_revenue",
        "py.payment_method",
        "py.upi_adjustment_amount",
        "py.utr_number",
        "py.payer_vpa",
        "py.upi_verification_status",
        "py.upi_verified_at",
        "py.upi_rejection_reason",
        "py.status",
        "py.created_at",
      ])
      .orderBy("py.created_at", "desc")
      .limit(50)
      .execute(),
    trx
      .selectFrom("payouts as p")
      .innerJoin("users as u", "u.id", "p.recipient_user_id")
      .select([
        "p.id",
        "p.job_id",
        "u.full_name as recipient_name",
        "p.payout_type",
        "p.amount",
        "p.status",
        "p.provider_ref",
        "p.created_at",
        "p.processed_at",
      ])
      .orderBy("p.created_at", "desc")
      .limit(50)
      .execute(),
    sql<{
      id: string;
      user_id: string;
      full_name: string;
      role: AppRole;
      account_type: string;
      upi_vpa: string | null;
      account_holder_name: string | null;
      account_last4: string | null;
      is_default: boolean;
      is_verified: boolean;
      has_fund_account: boolean;
      created_at: Date | string;
    }>`
      SELECT
        id,
        user_id,
        full_name,
        role,
        account_type,
        upi_vpa,
        account_holder_name,
        account_last4,
        is_default,
        is_verified,
        has_fund_account,
        created_at
      FROM public.admin_list_payout_accounts()
    `.execute(trx),
    trx
      .selectFrom("refunds")
      .select([
        "id",
        "job_id",
        "payment_id",
        "amount",
        "reason",
        "status",
        "created_at",
      ])
      .orderBy("created_at", "desc")
      .limit(50)
      .execute(),
    sql<{
      total_users: string;
      total_workers: string;
      pending_kyc_workers: string;
      active_services: string;
      total_societies: string;
      total_jobs: string;
      paid_volume_rupees: string;
      queued_payouts_count: string;
      open_claims_count: string;
      open_disputes_count: string;
      open_incidents_count: string;
    }>`
      SELECT
        (SELECT count(*) FROM public.users)::text AS total_users,
        (SELECT count(*) FROM public.worker_profiles)::text AS total_workers,
        (SELECT count(*) FROM public.worker_profiles WHERE kyc_status = 'pending'::public.kyc_status)::text AS pending_kyc_workers,
        (SELECT count(*) FROM public.services WHERE is_active = true)::text AS active_services,
        (SELECT count(*) FROM public.societies)::text AS total_societies,
        (SELECT count(*) FROM public.jobs)::text AS total_jobs,
        (SELECT COALESCE(SUM(total_amount), 0) FROM public.payments WHERE status = 'paid'::public.payment_status)::text AS paid_volume_rupees,
        (SELECT count(*) FROM public.payouts WHERE status = 'queued'::public.payout_status)::text AS queued_payouts_count,
        (SELECT count(*) FROM public.warranty_claims WHERE status IN ('under_review'::public.claim_status, 'approved'::public.claim_status))::text AS open_claims_count,
        (SELECT count(*) FROM public.disputes WHERE status IN ('open'::public.dispute_status, 'under_review'::public.dispute_status))::text AS open_disputes_count,
        (SELECT count(*) FROM public.incidents WHERE status <> 'resolved'::public.incident_status)::text AS open_incidents_count
    `.execute(trx),
  ]);

  const skillsByWorker = new Map<string, AdminWorkerSkillDto[]>();
  for (const ws of workerSkillRows) {
    const arr = skillsByWorker.get(ws.worker_id) ?? [];
    arr.push({
      skill_id: ws.skill_id,
      skill_name: ws.skill_name,
      skill_level: ws.skill_level,
    });
    skillsByWorker.set(ws.worker_id, arr);
  }

  const flatsBySociety = new Map<string, AdminFlatDto[]>();
  for (const fl of flatRows) {
    const arr = flatsBySociety.get(fl.society_id) ?? [];
    arr.push({
      id: fl.id,
      block: fl.block,
      flat_number: fl.flat_number,
    });
    flatsBySociety.set(fl.society_id, arr);
  }

  const c = countsRes.rows[0];

  return {
    settings: settingsRow ? mapSettingsRow(settingsRow) : DEFAULT_PLATFORM_SETTINGS,
    skills: skillRows.map((s) => ({ id: s.id, name: s.name })),
    services: serviceRows.map((s) => ({
      id: s.id,
      skill_id: s.skill_id,
      skill_name: s.skill_name,
      name: s.name,
      required_level: s.required_level,
      visit_fee: Number(s.visit_fee),
      base_rate: Number(s.base_rate),
      is_active: Boolean(s.is_active),
    })),
    users: userRows.map((u) => ({
      id: u.id,
      full_name: u.full_name,
      masked_phone: maskIndianPhone(u.phone),
      role: u.role,
      onboarded_at: toIsoOrNull(u.onboarded_at),
      created_at: toIso(u.created_at),
    })),
    workers: workerRows.map((w) => ({
      user_id: w.user_id,
      full_name: w.full_name,
      masked_phone: maskIndianPhone(w.phone),
      kyc_status: w.kyc_status,
      aadhaar_last4: w.aadhaar_last4,
      avg_rating: Number(w.avg_rating),
      rating_count: Number(w.rating_count),
      is_available: Boolean(w.is_available),
      last_seen_at: toIsoOrNull(w.last_seen_at),
      skills: skillsByWorker.get(w.user_id) ?? [],
    })),
    societies: societyRows.map((soc) => {
      const flats = flatsBySociety.get(soc.id) ?? [];
      return {
        id: soc.id,
        name: soc.name,
        address: soc.address,
        admin_user_id: soc.admin_user_id,
        admin_name: soc.admin_name,
        commission_bps: Number(soc.commission_bps),
        flats_count: flats.length,
        flats,
        created_at: toIso(soc.created_at),
      };
    }),
    jobs: jobRows.map((j) => ({
      id: j.id,
      box_code: j.box_code,
      service_name: j.service_name,
      customer_name: j.customer_name,
      worker_name: j.worker_name,
      status: j.status,
      base_price: Number(j.base_price),
      final_price: j.final_price !== null ? Number(j.final_price) : null,
      created_at: toIso(j.created_at),
    })),
    payments: paymentRows.map((p) => ({
      id: p.id,
      job_id: p.job_id,
      box_code: p.box_code,
      customer_name: p.customer_name,
      attempt_number: Number(p.attempt_number),
      total_amount: Number(p.total_amount),
      worker_initial_payout: Number(p.worker_initial_payout),
      warranty_hold_amount: Number(p.warranty_hold_amount),
      platform_gross_fee: Number(p.platform_gross_fee),
      society_admin_commission: Number(p.society_admin_commission),
      platform_net_revenue: Number(p.platform_net_revenue ?? 0),
      payment_method: p.payment_method,
      upi_adjustment_amount: Number(p.upi_adjustment_amount ?? 0),
      utr_number: p.utr_number ?? null,
      payer_vpa: p.payer_vpa ?? null,
      upi_verification_status: p.upi_verification_status ?? null,
      upi_verified_at: toIsoOrNull(p.upi_verified_at),
      upi_rejection_reason: p.upi_rejection_reason ?? null,
      status: p.status,
      created_at: toIso(p.created_at),
    })),
    payouts: payoutRows.map((po) => ({
      id: po.id,
      job_id: po.job_id,
      recipient_name: po.recipient_name,
      payout_type: po.payout_type,
      amount: Number(po.amount),
      status: po.status,
      provider_ref: po.provider_ref ?? null,
      created_at: toIso(po.created_at),
      processed_at: toIsoOrNull(po.processed_at),
    })),
    payout_accounts: payoutAccountRes.rows.map((pa) => ({
      id: pa.id,
      user_id: pa.user_id,
      full_name: pa.full_name,
      role: pa.role,
      account_type: pa.account_type,
      upi_vpa: pa.upi_vpa ?? null,
      account_holder_name: pa.account_holder_name ?? null,
      account_last4: pa.account_last4 ?? null,
      is_default: Boolean(pa.is_default),
      is_verified: Boolean(pa.is_verified),
      has_fund_account: Boolean(pa.has_fund_account),
      created_at: toIso(pa.created_at),
    })),
    refunds: refundRows.map((r) => ({
      id: r.id,
      job_id: r.job_id,
      payment_id: r.payment_id,
      amount: Number(r.amount),
      reason: r.reason,
      status: r.status,
      created_at: toIso(r.created_at),
    })),
    summary: {
      total_users: Number(c?.total_users ?? 0),
      total_workers: Number(c?.total_workers ?? 0),
      pending_kyc_workers: Number(c?.pending_kyc_workers ?? 0),
      active_services: Number(c?.active_services ?? 0),
      total_societies: Number(c?.total_societies ?? 0),
      total_jobs: Number(c?.total_jobs ?? 0),
      paid_volume_rupees: Number(c?.paid_volume_rupees ?? 0),
      queued_payouts_count: Number(c?.queued_payouts_count ?? 0),
      open_claims_count: Number(c?.open_claims_count ?? 0),
      open_disputes_count: Number(c?.open_disputes_count ?? 0),
      open_incidents_count: Number(c?.open_incidents_count ?? 0),
    },
  };
}

// ==================== ROUTE HANDLER FACTORIES ====================

export function createAdminOverviewHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource: deps.envSource,
      });
      assertSuperAdmin(actor);

      const data = await withLiveSuperAdminActor(
        actor,
        (trx) => fetchAdminOverviewData(trx),
        deps.dbClient
      );

      return NextResponse.json(data, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createUpdatePlatformSettingsHandler(
  deps: AdminHandlerDeps = {}
) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PATCH(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const body = await parseStrictJsonBody(
        updatePlatformSettingsBodySchema,
        request
      );

      if (body.upi_auto_confirm === true) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "Direct UPI self-confirmation is disabled; manual or bank verification is required"
        );
      }

      if (
        body.active_payment_gateway === "razorpay" &&
        !getRazorpayCheckoutKeyId(deps.envSource)
      ) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "Cannot set active_payment_gateway to 'razorpay' until NEXT_PUBLIC_RAZORPAY_KEY_ID, RAZORPAY_KEY_ID, and RAZORPAY_KEY_SECRET are configured"
        );
      }

      const updated = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const curr = await trx
            .selectFrom("platform_settings")
            .select([
              "worker_share_bps",
              "warranty_hold_bps",
              "platform_fee_bps",
              "default_society_commission_bps",
            ])
            .where("id", "=", 1)
            .executeTakeFirstOrThrow();

          const nextWorkerBps =
            body.worker_share_bps ?? Number(curr.worker_share_bps);
          const nextHoldBps =
            body.warranty_hold_bps ?? Number(curr.warranty_hold_bps);
          const nextPlatformBps =
            body.platform_fee_bps ?? Number(curr.platform_fee_bps);
          const nextDefaultSocBps =
            body.default_society_commission_bps ??
            Number(curr.default_society_commission_bps);

          if (nextWorkerBps + nextHoldBps + nextPlatformBps !== 10_000) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "worker_share_bps + warranty_hold_bps + platform_fee_bps must equal 10000"
            );
          }

          if (nextDefaultSocBps > nextPlatformBps) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "default_society_commission_bps cannot exceed platform_fee_bps"
            );
          }

          const res = await sql<{
            app_name: string;
            tagline: string;
            city_name: string;
            hero_badge_text: string;
            hero_title: string;
            hero_subtitle: string;
            announcement_banner: string | null;
            maintenance_mode: boolean;
            bookings_enabled: boolean;
            drives_enabled: boolean;
            poll_interval_ms: number;
            dispatch_config: unknown;
            worker_share_bps: number;
            warranty_hold_bps: number;
            platform_fee_bps: number;
            default_society_commission_bps: number;
            warranty_hours: number;
            wa_otp_template: string | null;
            merchant_upi_vpa: string;
            merchant_payee_name: string;
            active_payment_gateway: string;
            upi_auto_confirm: boolean;
            upi_adjustment_bps: number;
            updated_at: Date | string;
          }>`
            SELECT
              app_name,
              tagline,
              city_name,
              hero_badge_text,
              hero_title,
              hero_subtitle,
              announcement_banner,
              maintenance_mode,
              bookings_enabled,
              drives_enabled,
              poll_interval_ms,
              dispatch_config,
              worker_share_bps,
              warranty_hold_bps,
              platform_fee_bps,
              default_society_commission_bps,
              warranty_hours,
              wa_otp_template,
              merchant_upi_vpa,
              merchant_payee_name,
              active_payment_gateway,
              upi_auto_confirm,
              upi_adjustment_bps,
              updated_at
            FROM public.admin_update_platform_settings(${JSON.stringify(body)}::jsonb)
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_update_platform_settings returned no row");
          }
          return mapSettingsRow(row, deps.envSource);
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();

      return NextResponse.json(updated, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminSkillHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const body = await parseStrictJsonBody(createSkillBodySchema, request);
      const normalized = body.name.trim().toLowerCase();

      const created = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          return await trx
            .insertInto("skills")
            .values({ name: normalized })
            .returning(["id", "name"])
            .executeTakeFirstOrThrow();
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();

      return NextResponse.json(created, {
        status: 201,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminServiceHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const body = await parseStrictJsonBody(createServiceBodySchema, request);
      const visitFeeStr = validatePositiveRupeesToDecimalString(
        body.visit_fee,
        "visit_fee"
      );
      const baseRateStr = validatePositiveRupeesToDecimalString(
        body.base_rate,
        "base_rate"
      );

      const created = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const skill = await trx
            .selectFrom("skills")
            .select(["id", "name"])
            .where("id", "=", body.skill_id)
            .executeTakeFirst();
          if (!skill) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "Referenced skill_id does not exist"
            );
          }

          const inserted = await trx
            .insertInto("services")
            .values({
              skill_id: body.skill_id,
              name: body.name,
              required_level: body.required_level,
              visit_fee: visitFeeStr,
              base_rate: baseRateStr,
              is_active: body.is_active ?? true,
            })
            .returning([
              "id",
              "skill_id",
              "name",
              "required_level",
              "visit_fee",
              "base_rate",
              "is_active",
            ])
            .executeTakeFirstOrThrow();

          return {
            id: inserted.id,
            skill_id: inserted.skill_id,
            skill_name: skill.name,
            name: inserted.name,
            required_level: inserted.required_level,
            visit_fee: Number(inserted.visit_fee),
            base_rate: Number(inserted.base_rate),
            is_active: Boolean(inserted.is_active),
          };
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();

      return NextResponse.json(created, {
        status: 201,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createUpdateAdminServiceHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PATCH(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: serviceId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(updateServiceBodySchema, request);

      const visitFeeStr =
        body.visit_fee !== undefined
          ? validatePositiveRupeesToDecimalString(body.visit_fee, "visit_fee")
          : undefined;
      const baseRateStr =
        body.base_rate !== undefined
          ? validatePositiveRupeesToDecimalString(body.base_rate, "base_rate")
          : undefined;

      const updated = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          if (body.skill_id) {
            const skill = await trx
              .selectFrom("skills")
              .select("id")
              .where("id", "=", body.skill_id)
              .executeTakeFirst();
            if (!skill) {
              throw new HttpApiError(
                422,
                "rule_violation",
                "Referenced skill_id does not exist"
              );
            }
          }

          const row = await trx
            .updateTable("services")
            .set({
              ...(body.skill_id !== undefined
                ? { skill_id: body.skill_id }
                : {}),
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.required_level !== undefined
                ? { required_level: body.required_level }
                : {}),
              ...(visitFeeStr !== undefined ? { visit_fee: visitFeeStr } : {}),
              ...(baseRateStr !== undefined ? { base_rate: baseRateStr } : {}),
              ...(body.is_active !== undefined
                ? { is_active: body.is_active }
                : {}),
            })
            .where("id", "=", serviceId)
            .returning([
              "id",
              "skill_id",
              "name",
              "required_level",
              "visit_fee",
              "base_rate",
              "is_active",
            ])
            .executeTakeFirst();

          if (!row) {
            throw new HttpApiError(
              404,
              "not_found",
              "Requested service was not found"
            );
          }

          const skill = await trx
            .selectFrom("skills")
            .select("name")
            .where("id", "=", row.skill_id)
            .executeTakeFirstOrThrow();

          return {
            id: row.id,
            skill_id: row.skill_id,
            skill_name: skill.name,
            name: row.name,
            required_level: row.required_level,
            visit_fee: Number(row.visit_fee),
            base_rate: Number(row.base_rate),
            is_active: Boolean(row.is_active),
          };
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();

      return NextResponse.json(updated, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminSetUserRoleHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PATCH(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: targetUserId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(setUserRoleBodySchema, request);

      const updated = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            full_name: string;
            role: AppRole;
          }>`
            SELECT id, full_name, role
            FROM public.admin_set_user_role(
              ${targetUserId}::uuid,
              ${body.role}::public.app_role
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_set_user_role returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(updated, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminReviewWorkerKycHandler(
  deps: AdminHandlerDeps = {}
) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: workerId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(reviewWorkerKycBodySchema, request);

      const updated = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            user_id: string;
            kyc_status: KycStatus;
            aadhaar_last4: string | null;
          }>`
            SELECT user_id, kyc_status, aadhaar_last4
            FROM public.admin_review_worker_kyc(
              ${workerId}::uuid,
              ${body.kyc_status}::public.kyc_status,
              ${body.aadhaar_last4 ?? null}::varchar
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_review_worker_kyc returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(updated, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminSetWorkerSkillHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PUT(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: workerId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(setWorkerSkillBodySchema, request);

      const result = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const wp = await trx
            .selectFrom("worker_profiles")
            .select("user_id")
            .where("user_id", "=", workerId)
            .executeTakeFirst();
          if (!wp) {
            throw new HttpApiError(
              404,
              "not_found",
              "Worker profile was not found"
            );
          }

          if (body.remove) {
            await trx
              .deleteFrom("worker_skills")
              .where("worker_id", "=", workerId)
              .where("skill_id", "=", body.skill_id)
              .execute();

            return {
              removed: true,
              worker_id: workerId,
              skill_id: body.skill_id,
            };
          }

          const skill = await trx
            .selectFrom("skills")
            .select(["id", "name"])
            .where("id", "=", body.skill_id)
            .executeTakeFirst();
          if (!skill) {
            throw new HttpApiError(
              404,
              "not_found",
              "Referenced skill was not found"
            );
          }

          const level: SkillLevel = body.skill_level ?? "standard";
          await trx
            .insertInto("worker_skills")
            .values({
              worker_id: workerId,
              skill_id: body.skill_id,
              skill_level: level,
            })
            .onConflict((oc) =>
              oc
                .columns(["worker_id", "skill_id"])
                .doUpdateSet({ skill_level: level })
            )
            .execute();

          return {
            worker_id: workerId,
            skill_id: body.skill_id,
            skill_name: skill.name,
            skill_level: level,
          };
        },
        deps.dbClient
      );

      return NextResponse.json(result, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminSocietyHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const body = await parseStrictJsonBody(createSocietyBodySchema, request);

      const created = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const [adminUser, settings] = await Promise.all([
            trx
              .selectFrom("users")
              .select(["id", "full_name", "role"])
              .where("id", "=", body.admin_user_id)
              .executeTakeFirst(),
            trx
              .selectFrom("platform_settings")
              .select(["platform_fee_bps", "default_society_commission_bps"])
              .where("id", "=", 1)
              .executeTakeFirst(),
          ]);

          if (!adminUser) {
            throw new HttpApiError(
              422,
              "rule_violation",
              "Assigned admin_user_id does not exist"
            );
          }

          const maxBps = Number(settings?.platform_fee_bps ?? 1200);
          const commissionBps =
            body.commission_bps ??
            Number(settings?.default_society_commission_bps ?? 200);

          if (commissionBps > maxBps) {
            throw new HttpApiError(
              422,
              "rule_violation",
              `commission_bps (${commissionBps}) cannot exceed platform_fee_bps (${maxBps})`
            );
          }

          const res = await sql<{
            id: string;
            name: string;
            address: string;
            admin_user_id: string;
            commission_bps: number;
            created_at: Date | string;
          }>`
            INSERT INTO public.societies (
              name,
              address,
              location,
              admin_user_id,
              commission_bps
            ) VALUES (
              ${body.name},
              ${body.address},
              public.ST_SetSRID(
                public.ST_MakePoint(${body.location.lng}::double precision, ${body.location.lat}::double precision),
                4326
              )::public.geography,
              ${body.admin_user_id}::uuid,
              ${commissionBps}::int
            )
            RETURNING id, name, address, admin_user_id, commission_bps, created_at
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("Failed to insert society");
          }

          return {
            id: row.id,
            name: row.name,
            address: row.address,
            admin_user_id: row.admin_user_id,
            admin_name: adminUser.full_name,
            commission_bps: Number(row.commission_bps),
            flats_count: 0,
            flats: [],
            created_at: toIso(row.created_at),
          };
        },
        deps.dbClient
      );

      return NextResponse.json(created, {
        status: 201,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createUpdateAdminSocietyHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PATCH(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: societyId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(updateSocietyBodySchema, request);

      const updated = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          if (body.admin_user_id) {
            const adminUser = await trx
              .selectFrom("users")
              .select("id")
              .where("id", "=", body.admin_user_id)
              .executeTakeFirst();
            if (!adminUser) {
              throw new HttpApiError(
                422,
                "rule_violation",
                "Assigned admin_user_id does not exist"
              );
            }
          }

          if (body.commission_bps !== undefined) {
            const settings = await trx
              .selectFrom("platform_settings")
              .select("platform_fee_bps")
              .where("id", "=", 1)
              .executeTakeFirst();
            const maxBps = Number(settings?.platform_fee_bps ?? 1200);
            if (body.commission_bps > maxBps) {
              throw new HttpApiError(
                422,
                "rule_violation",
                `commission_bps (${body.commission_bps}) cannot exceed platform_fee_bps (${maxBps})`
              );
            }
          }

          const row = await trx
            .updateTable("societies")
            .set({
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.address !== undefined ? { address: body.address } : {}),
              ...(body.admin_user_id !== undefined
                ? { admin_user_id: body.admin_user_id }
                : {}),
              ...(body.commission_bps !== undefined
                ? { commission_bps: body.commission_bps }
                : {}),
            })
            .where("id", "=", societyId)
            .returning([
              "id",
              "name",
              "address",
              "admin_user_id",
              "commission_bps",
              "created_at",
            ])
            .executeTakeFirst();

          if (!row) {
            throw new HttpApiError(
              404,
              "not_found",
              "Requested society was not found"
            );
          }

          const adminUser = await trx
            .selectFrom("users")
            .select("full_name")
            .where("id", "=", row.admin_user_id)
            .executeTakeFirstOrThrow();

          return {
            id: row.id,
            name: row.name,
            address: row.address,
            admin_user_id: row.admin_user_id,
            admin_name: adminUser.full_name,
            commission_bps: Number(row.commission_bps),
            created_at: toIso(row.created_at),
          };
        },
        deps.dbClient
      );

      return NextResponse.json(updated, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

export function createAdminFlatHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: societyId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(createFlatBodySchema, request);

      const created = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const soc = await trx
            .selectFrom("societies")
            .select("id")
            .where("id", "=", societyId)
            .executeTakeFirst();
          if (!soc) {
            throw new HttpApiError(
              404,
              "not_found",
              "Requested society was not found"
            );
          }

          return await trx
            .insertInto("flats")
            .values({
              society_id: societyId,
              block: body.block,
              flat_number: body.flat_number,
            })
            .returning(["id", "society_id", "block", "flat_number"])
            .executeTakeFirstOrThrow();
        },
        deps.dbClient
      );

      return NextResponse.json(created, {
        status: 201,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}


export const verifyUpiPaymentBodySchema = z.strictObject({
  decision: z.enum(["verified", "rejected"]),
  notes: z.string().trim().max(400).nullable().optional(),
});

export const setJobPriceBodySchema = z.strictObject({
  final_price: z.number().finite().positive().max(99_999_999.99),
  reason: z.string().trim().max(300).nullable().optional(),
});

/**
 * Factory for `GET /api/admin/payments` (Direct UPI UTR audit queue + payable jobs).
 */
export function createAdminPaymentsHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const url = new URL(request.url);
      const statusFilter = url.searchParams.get("status")?.trim() ?? "";

      const payload = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          let paymentsQuery = trx
            .selectFrom("payments as py")
            .innerJoin("jobs as j", "j.id", "py.job_id")
            .innerJoin("users as c", "c.id", "j.customer_id")
            .select([
              "py.id",
              "py.job_id",
              "j.box_code",
              "c.full_name as customer_name",
              "py.attempt_number",
              "py.total_amount",
              "py.worker_initial_payout",
              "py.warranty_hold_amount",
              "py.platform_gross_fee",
              "py.society_admin_commission",
              "py.platform_net_revenue",
              "py.payment_method",
              "py.upi_adjustment_amount",
              "py.utr_number",
              "py.payer_vpa",
              "py.upi_verification_status",
              "py.upi_verified_at",
              "py.upi_rejection_reason",
              "py.status",
              "py.created_at",
            ]);

          if (
            statusFilter === "pending_verification" ||
            statusFilter === "verified" ||
            statusFilter === "rejected"
          ) {
            paymentsQuery = paymentsQuery.where(
              "py.upi_verification_status",
              "=",
              statusFilter
            );
          }

          const [paymentRows, payableJobRows] = await Promise.all([
            paymentsQuery.orderBy("py.created_at", "desc").limit(100).execute(),
            trx
              .selectFrom("jobs as j")
              .innerJoin("services as s", "s.id", "j.service_id")
              .innerJoin("users as c", "c.id", "j.customer_id")
              .leftJoin("users as w", "w.id", "j.worker_id")
              .select([
                "j.id",
                "j.box_code",
                "s.name as service_name",
                "c.full_name as customer_name",
                "w.full_name as worker_name",
                "j.status",
                "j.base_price",
                "j.final_price",
                "j.created_at",
              ])
              .where("j.status", "in", [
                "open",
                "assigned",
                "arrived_on_site",
                "in_progress",
                "price_revision_pending",
                "work_completed",
                "payment_failed",
              ])
              .orderBy("j.created_at", "desc")
              .limit(100)
              .execute(),
          ]);

          return {
            payments: paymentRows.map(
              (p): AdminPaymentDto => ({
                id: p.id,
                job_id: p.job_id,
                box_code: p.box_code,
                customer_name: p.customer_name,
                attempt_number: Number(p.attempt_number),
                total_amount: Number(p.total_amount),
                worker_initial_payout: Number(p.worker_initial_payout),
                warranty_hold_amount: Number(p.warranty_hold_amount),
                platform_gross_fee: Number(p.platform_gross_fee),
                society_admin_commission: Number(p.society_admin_commission),
                platform_net_revenue: Number(p.platform_net_revenue ?? 0),
                payment_method: p.payment_method,
                upi_adjustment_amount: Number(p.upi_adjustment_amount ?? 0),
                utr_number: p.utr_number ?? null,
                payer_vpa: p.payer_vpa ?? null,
                upi_verification_status: p.upi_verification_status ?? null,
                upi_verified_at: toIsoOrNull(p.upi_verified_at),
                upi_rejection_reason: p.upi_rejection_reason ?? null,
                status: p.status,
                created_at: toIso(p.created_at),
              })
            ),
            payable_jobs: payableJobRows.map(
              (j): AdminJobDto => ({
                id: j.id,
                box_code: j.box_code,
                service_name: j.service_name,
                customer_name: j.customer_name,
                worker_name: j.worker_name,
                status: j.status,
                base_price: Number(j.base_price),
                final_price: j.final_price !== null ? Number(j.final_price) : null,
                created_at: toIso(j.created_at),
              })
            ),
          };
        },
        deps.dbClient
      );

      return NextResponse.json(payload, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/admin/payments/[id]/verify-upi`.
 */
export function createAdminVerifyUpiHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: paymentId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(verifyUpiPaymentBodySchema, request);

      const result = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            ok: boolean;
            payment_id: string;
            upi_verification_status: string;
            payment_status: PaymentStatus;
            job_id: string;
            job_status: JobStatus;
          }>`
            SELECT
              ok,
              payment_id,
              upi_verification_status,
              payment_status,
              job_id,
              job_status
            FROM public.admin_verify_upi_payment(
              ${paymentId}::uuid,
              ${body.decision}::text,
              ${body.notes ?? null}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_verify_upi_payment returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();
      try {
        revalidatePath(`/jobs/${result.job_id}`);
      } catch {
        // Ignore outside Next request store
      }

      return NextResponse.json(result, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `PATCH /api/admin/jobs/[id]/price` (`super_admin` pre-payment job QR price override).
 */
export function createAdminSetJobPriceHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PATCH(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);
      const body = await parseStrictJsonBody(setJobPriceBodySchema, request);
      const finalPriceDecimal = validatePositiveRupeesToDecimalString(
        body.final_price,
        "final_price"
      );

      const updated = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            base_price: string;
            final_price: string | null;
          }>`
            SELECT id, base_price::text AS base_price, final_price::text AS final_price
            FROM public.admin_set_job_price(
              ${jobId}::uuid,
              ${finalPriceDecimal}::numeric,
              ${body.reason ?? null}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_set_job_price returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();
      try {
        revalidatePath(`/jobs/${jobId}`);
      } catch {
        // Ignore outside Next request store
      }

      return NextResponse.json(
        {
          job_id: updated.id,
          base_price: Number(updated.base_price),
          final_price:
            updated.final_price !== null ? Number(updated.final_price) : null,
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

/**
 * Factory for `PATCH /api/admin/payout-accounts/[id]`.
 */
export function createAdminVerifyPayoutAccountHandler(
  deps: AdminHandlerDeps = {}
) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function PATCH(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource: deps.envSource,
      });
      assertSuperAdmin(actor);

      const { id: payoutAccountId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(
        verifyPayoutAccountBodySchema,
        request
      );

      const account = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            user_id: string;
            account_type: string;
            upi_vpa: string | null;
            account_holder_name: string | null;
            account_last4: string | null;
            is_default: boolean;
            is_verified: boolean;
            has_fund_account: boolean;
            created_at: Date | string;
          }>`
            SELECT
              id,
              user_id,
              account_type,
              upi_vpa,
              account_holder_name,
              account_last4,
              is_default,
              is_verified,
              has_fund_account,
              created_at
            FROM public.admin_verify_payout_account(
              ${payoutAccountId}::uuid,
              ${body.is_verified}::boolean,
              ${body.provider_fund_account_id ?? null}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_verify_payout_account returned no row");
          }

          return {
            id: row.id,
            user_id: row.user_id,
            account_type: row.account_type,
            upi_vpa: row.upi_vpa ?? null,
            account_holder_name: row.account_holder_name ?? null,
            account_last4: row.account_last4 ?? null,
            is_default: Boolean(row.is_default),
            is_verified: Boolean(row.is_verified),
            has_fund_account: Boolean(row.has_fund_account),
            created_at: toIso(row.created_at),
          };
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();
      try {
        revalidatePath("/profile");
      } catch {
        // Ignore outside Next request store
      }

      return NextResponse.json(
        { payout_account: account },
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

/**
 * Factory for `POST /api/admin/payouts/[id]/mark-paid`.
 */
export function createAdminMarkPayoutPaidHandler(deps: AdminHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource: deps.envSource,
      });
      assertSuperAdmin(actor);

      const { id: payoutId } = await parseParams(
        jobIdParamSchema,
        context.params
      );
      const body = await parseStrictJsonBody(markPayoutPaidBodySchema, request);

      const payout = await withLiveSuperAdminActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            job_id: string;
            status: PayoutStatus;
            provider_ref: string | null;
            processed_at: Date | string;
          }>`
            SELECT id, job_id, status, provider_ref, processed_at
            FROM public.admin_mark_payout_paid_manually(
              ${payoutId}::uuid,
              ${body.utr_number}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("admin_mark_payout_paid_manually returned no row");
          }

          return {
            id: row.id,
            job_id: row.job_id,
            status: row.status,
            provider_ref: row.provider_ref ?? null,
            processed_at: toIso(row.processed_at),
          };
        },
        deps.dbClient
      );

      safeRevalidateAdminPages();

      return NextResponse.json(
        { payout },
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
