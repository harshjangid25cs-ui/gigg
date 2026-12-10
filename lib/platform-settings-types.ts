import * as z from "zod";
import {
  APP_CONFIG,
  DISPATCH_CONFIG,
  MONEY_CONFIG,
  POLL_INTERVAL_MS,
  type WaveConfig,
} from "@/lib/config";

export const waveConfigSchema = z.strictObject({
  radiusMeters: z.number().int().min(100).max(100_000),
  minRating: z.number().min(0).max(5),
  ttlSeconds: z.number().int().min(5).max(3600),
});

export const dispatchConfigSchema = z.strictObject({
  freshnessWindowSeconds: z.number().int().min(30).max(86_400),
  jobExpiryHours: z.number().int().min(1).max(72),
  wave1: waveConfigSchema,
  wave2: waveConfigSchema,
  wave3Plus: waveConfigSchema,
});

export type RuntimeDispatchConfig = {
  freshnessWindowSeconds: number;
  jobExpiryHours: number;
  wave1: WaveConfig;
  wave2: WaveConfig;
  wave3Plus: WaveConfig;
};

export const paymentGatewayModeSchema = z.enum([
  "auto",
  "direct_upi_utr",
  "razorpay",
]);

export type PaymentGatewayMode = z.infer<typeof paymentGatewayModeSchema>;

export type PublicPlatformSettingsDto = {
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
  active_payment_gateway: PaymentGatewayMode;
  upi_auto_confirm: boolean;
  upi_adjustment_bps: number;
  merchant_upi_vpa: string;
  merchant_payee_name: string;
  razorpay_checkout_enabled: boolean;
};

export type PlatformSettingsDto = PublicPlatformSettingsDto & {
  dispatch_config: RuntimeDispatchConfig;
  worker_share_bps: number;
  warranty_hold_bps: number;
  platform_fee_bps: number;
  default_society_commission_bps: number;
  warranty_hours: number;
  wa_otp_template: string | null;
  updated_at: string;
};

export const DEFAULT_PUBLIC_PLATFORM_SETTINGS: PublicPlatformSettingsDto = {
  app_name: APP_CONFIG.appName,
  tagline: APP_CONFIG.tagline,
  city_name: "Jaipur",
  hero_badge_text: "On-Demand & Society Drives",
  hero_title: "Trusted home repairs, verified at your door",
  hero_subtitle:
    "Book background-checked plumbers, electricians, and carpenters across Jaipur with live arrival OTP verification and a 48-hour warranty reserve.",
  announcement_banner: null,
  maintenance_mode: false,
  bookings_enabled: true,
  drives_enabled: true,
  poll_interval_ms: POLL_INTERVAL_MS,
  active_payment_gateway: "auto",
  upi_auto_confirm: false,
  upi_adjustment_bps: 0,
  merchant_upi_vpa: "giggs@okaxis",
  merchant_payee_name: "Giggs Home Services",
  razorpay_checkout_enabled: false,
};

export const DEFAULT_DISPATCH_CONFIG: RuntimeDispatchConfig = {
  freshnessWindowSeconds: DISPATCH_CONFIG.freshnessWindowSeconds,
  jobExpiryHours: DISPATCH_CONFIG.jobExpiryHours,
  wave1: { ...DISPATCH_CONFIG.wave1 },
  wave2: { ...DISPATCH_CONFIG.wave2 },
  wave3Plus: { ...DISPATCH_CONFIG.wave3Plus },
};

export const DEFAULT_PLATFORM_SETTINGS: PlatformSettingsDto = {
  ...DEFAULT_PUBLIC_PLATFORM_SETTINGS,
  dispatch_config: DEFAULT_DISPATCH_CONFIG,
  worker_share_bps: MONEY_CONFIG.workerShareBps,
  warranty_hold_bps: MONEY_CONFIG.warrantyHoldBps,
  platform_fee_bps: MONEY_CONFIG.platformFeeBps,
  default_society_commission_bps: MONEY_CONFIG.defaultSocietyCommissionBps,
  warranty_hours: MONEY_CONFIG.warrantyHours,
  wa_otp_template: null,
  updated_at: new Date(0).toISOString(),
};

export function normalizeDispatchConfig(raw: unknown): RuntimeDispatchConfig {
  const parsed = dispatchConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return DEFAULT_DISPATCH_CONFIG;
  }
  return parsed.data;
}
