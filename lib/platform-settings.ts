import { sql, type Transaction } from "kysely";
import { withSystem, type DbClient } from "@/lib/db";
import { getRazorpayCheckoutKeyId } from "@/lib/env";
import { HttpApiError } from "@/lib/api/errors";
import type { DB } from "@/types/database";
import {
  DEFAULT_DISPATCH_CONFIG,
  DEFAULT_PLATFORM_SETTINGS,
  DEFAULT_PUBLIC_PLATFORM_SETTINGS,
  normalizeDispatchConfig,
  paymentGatewayModeSchema,
  type PaymentGatewayMode,
  type PublicPlatformSettingsDto,
  type RuntimeDispatchConfig,
} from "@/lib/platform-settings-types";

export * from "@/lib/platform-settings-types";

function normalizeGatewayMode(raw: unknown): PaymentGatewayMode {
  const parsed = paymentGatewayModeSchema.safeParse(raw);
  return parsed.success ? parsed.data : "auto";
}

export async function getPublicPlatformSettings(
  dbClient?: DbClient,
  options?: { failClosed?: boolean }
): Promise<PublicPlatformSettingsDto> {
  if (!dbClient && !process.env.DATABASE_URL) {
    if (options?.failClosed) {
      throw new HttpApiError(
        503,
        "internal_error",
        "Platform payment settings unavailable"
      );
    }
    return { ...DEFAULT_PUBLIC_PLATFORM_SETTINGS, upi_auto_confirm: false };
  }

  try {
    return await withSystem(async (trx) => {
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
        active_payment_gateway: string;
        upi_auto_confirm: boolean;
        upi_adjustment_bps: number;
        merchant_upi_vpa: string;
        merchant_payee_name: string;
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
          active_payment_gateway,
          upi_auto_confirm,
          upi_adjustment_bps,
          merchant_upi_vpa,
          merchant_payee_name
        FROM public.get_public_platform_settings()
      `.execute(trx);

      const row = res.rows[0];
      if (!row) {
        if (options?.failClosed) {
          throw new HttpApiError(
            503,
            "internal_error",
            "Platform payment settings row is missing"
          );
        }
        return { ...DEFAULT_PUBLIC_PLATFORM_SETTINGS, upi_auto_confirm: false };
      }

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
        active_payment_gateway: normalizeGatewayMode(row.active_payment_gateway),
        upi_auto_confirm: false,
        upi_adjustment_bps: Number(row.upi_adjustment_bps ?? 0),
        merchant_upi_vpa: row.merchant_upi_vpa || DEFAULT_PUBLIC_PLATFORM_SETTINGS.merchant_upi_vpa,
        merchant_payee_name:
          row.merchant_payee_name || DEFAULT_PUBLIC_PLATFORM_SETTINGS.merchant_payee_name,
        razorpay_checkout_enabled: Boolean(getRazorpayCheckoutKeyId()),
      };
    }, dbClient);
  } catch (err) {
    if (options?.failClosed) {
      if (err instanceof HttpApiError) {
        throw err;
      }
      throw new HttpApiError(
        503,
        "internal_error",
        "Unable to load platform payment settings"
      );
    }
    return { ...DEFAULT_PUBLIC_PLATFORM_SETTINGS, upi_auto_confirm: false };
  }
}

export type SystemRuntimeSettings = {
  app_name: string;
  maintenance_mode: boolean;
  bookings_enabled: boolean;
  drives_enabled: boolean;
  poll_interval_ms: number;
  dispatch_config: RuntimeDispatchConfig;
  worker_share_bps: number;
  warranty_hold_bps: number;
  platform_fee_bps: number;
  default_society_commission_bps: number;
  warranty_hours: number;
  wa_otp_template: string | null;
  merchant_upi_vpa: string;
  merchant_payee_name: string;
  active_payment_gateway: PaymentGatewayMode;
  upi_auto_confirm: boolean;
  upi_adjustment_bps: number;
};

export async function getSystemRuntimeSettingsFromTrx(
  trx: Transaction<DB>
): Promise<SystemRuntimeSettings> {
  const res = await sql<{
    app_name: string;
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
  }>`
    SELECT
      app_name,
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
      upi_adjustment_bps
    FROM public.get_system_runtime_settings()
  `.execute(trx);

  const row = res.rows[0];
  if (!row) {
    return {
      app_name: DEFAULT_PLATFORM_SETTINGS.app_name,
      maintenance_mode: DEFAULT_PLATFORM_SETTINGS.maintenance_mode,
      bookings_enabled: DEFAULT_PLATFORM_SETTINGS.bookings_enabled,
      drives_enabled: DEFAULT_PLATFORM_SETTINGS.drives_enabled,
      poll_interval_ms: DEFAULT_PLATFORM_SETTINGS.poll_interval_ms,
      dispatch_config: DEFAULT_DISPATCH_CONFIG,
      worker_share_bps: DEFAULT_PLATFORM_SETTINGS.worker_share_bps,
      warranty_hold_bps: DEFAULT_PLATFORM_SETTINGS.warranty_hold_bps,
      platform_fee_bps: DEFAULT_PLATFORM_SETTINGS.platform_fee_bps,
      default_society_commission_bps:
        DEFAULT_PLATFORM_SETTINGS.default_society_commission_bps,
      warranty_hours: DEFAULT_PLATFORM_SETTINGS.warranty_hours,
      wa_otp_template: DEFAULT_PLATFORM_SETTINGS.wa_otp_template,
      merchant_upi_vpa: DEFAULT_PLATFORM_SETTINGS.merchant_upi_vpa,
      merchant_payee_name: DEFAULT_PLATFORM_SETTINGS.merchant_payee_name,
      active_payment_gateway: DEFAULT_PLATFORM_SETTINGS.active_payment_gateway,
      upi_auto_confirm: DEFAULT_PLATFORM_SETTINGS.upi_auto_confirm,
      upi_adjustment_bps: DEFAULT_PLATFORM_SETTINGS.upi_adjustment_bps,
    };
  }

  return {
    app_name: row.app_name || DEFAULT_PLATFORM_SETTINGS.app_name,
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
    merchant_upi_vpa: row.merchant_upi_vpa || DEFAULT_PLATFORM_SETTINGS.merchant_upi_vpa,
    merchant_payee_name:
      row.merchant_payee_name || DEFAULT_PLATFORM_SETTINGS.merchant_payee_name,
    active_payment_gateway: normalizeGatewayMode(row.active_payment_gateway),
    upi_auto_confirm: Boolean(row.upi_auto_confirm),
    upi_adjustment_bps: Number(row.upi_adjustment_bps ?? 0),
  };
}

export async function getAuthenticatedPlatformGates(trx: Transaction<DB>): Promise<{
  maintenance_mode: boolean;
  bookings_enabled: boolean;
  drives_enabled: boolean;
  dispatch_config: RuntimeDispatchConfig;
}> {
  const row = await trx
    .selectFrom("platform_settings")
    .select([
      "maintenance_mode",
      "bookings_enabled",
      "drives_enabled",
      "dispatch_config",
    ])
    .where("id", "=", 1)
    .executeTakeFirst();

  if (!row) {
    return {
      maintenance_mode: false,
      bookings_enabled: true,
      drives_enabled: true,
      dispatch_config: DEFAULT_DISPATCH_CONFIG,
    };
  }

  return {
    maintenance_mode: Boolean(row.maintenance_mode),
    bookings_enabled: Boolean(row.bookings_enabled),
    drives_enabled: Boolean(row.drives_enabled),
    dispatch_config: normalizeDispatchConfig(row.dispatch_config),
  };
}
