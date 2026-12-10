import * as z from "zod";

export const envSchema = z.object({
  DATABASE_URL: z.url(),
  MIGRATION_DATABASE_URL: z.url(),
});

export const runtimeEnvSchema = z.object({
  DATABASE_URL: z.url(),
  CRON_SECRET: z.string().min(16).optional(),
  SESSION_SIGNING_SECRET: z.string().min(32).optional(),
});

export const cronEnvSchema = z.object({
  CRON_SECRET: z.string().min(16),
});

export const storageEnvSchema = z
  .object({
    R2_ACCOUNT_ID: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    R2_ACCESS_KEY_ID: z.string().min(1),
    R2_SECRET_ACCESS_KEY: z.string().min(1),
    R2_BUCKET_NAME: z.string().min(1),
    R2_ENDPOINT: z.string().trim().min(1).optional(),
    R2_REGION: z.string().trim().min(1).optional(),
    R2_ENDPOINT_OVERRIDE: z.string().min(1).optional(),
  })
  .refine(
    (val) =>
      Boolean(
        val.R2_ACCOUNT_ID || val.R2_ENDPOINT || val.R2_ENDPOINT_OVERRIDE
      ),
    {
      message: "Either R2_ACCOUNT_ID or R2_ENDPOINT is required",
      path: ["R2_ACCOUNT_ID"],
    }
  );

export const paymentEnvSchema = z.object({
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1),
  RAZORPAY_KEY_ID: z.string().min(1).optional(),
  RAZORPAY_KEY_SECRET: z.string().min(1).optional(),
  RAZORPAYX_ACCOUNT_NUMBER: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;
export type RuntimeEnv = z.infer<typeof runtimeEnvSchema>;
export type CronEnv = z.infer<typeof cronEnvSchema>;
export type StorageEnv = z.infer<typeof storageEnvSchema>;
export type PaymentEnv = z.infer<typeof paymentEnvSchema>;

function parseSanitizedEnv<TSchema extends z.ZodType>(
  schema: TSchema,
  envSource: Record<string, string | undefined>
): z.infer<TSchema> {
  const parsed = schema.safeParse(envSource);
  if (!parsed.success) {
    // Extract only paths and standard messages, NEVER exposing raw input values
    const sanitizedIssues = parsed.error.issues.map((issue) => ({
      field: issue.path.join("."),
      code: issue.code,
      message: issue.message,
    }));
    const safeErrorMsg = `Invalid environment variables: ${JSON.stringify(sanitizedIssues)}`;
    console.error(`❌ ${safeErrorMsg}`);
    throw new Error(safeErrorMsg);
  }
  return parsed.data;
}

/**
 * Validates full tooling/migration environment variables (`DATABASE_URL` + `MIGRATION_DATABASE_URL`).
 * Guarantees that sensitive credential strings are NEVER printed to logs or error messages.
 */
export function getEnv(envSource: Record<string, string | undefined> = process.env): Env {
  return parseSanitizedEnv(envSchema, envSource);
}

/**
 * Validates runtime-only environment variables (`DATABASE_URL` only).
 * Used by server runtime code (`lib/db.ts`) so runtime never requires migration credentials.
 */
export function getRuntimeEnv(envSource: Record<string, string | undefined> = process.env): RuntimeEnv {
  return parseSanitizedEnv(runtimeEnvSchema, envSource);
}

/**
 * Validates cron/internal tick secret (`CRON_SECRET`, minimum 16 chars).
 * Called exclusively by `/api/internal/tick` so standard endpoints never require it.
 */
export function getCronEnv(envSource: Record<string, string | undefined> = process.env): CronEnv {
  return parseSanitizedEnv(cronEnvSchema, envSource);
}

/**
 * Validates Cloudflare R2 / S3-compatible object storage credentials and bucket configuration.
 * Server-only; never included under NEXT_PUBLIC_.
 */
export function getStorageEnv(envSource: Record<string, string | undefined> = process.env): StorageEnv {
  return parseSanitizedEnv(storageEnvSchema, envSource);
}

/**
 * Returns configured S3/R2 region, defaulting to `"auto"` for Cloudflare R2 compatibility.
 */
export function getR2Region(
  envSource: Record<string, string | undefined> = process.env
): string {
  const raw = envSource.R2_REGION;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return "auto";
}

/**
 * Returns the optional 32+ char HMAC session signing secret (pending O-03).
 * Fail-closed: returns null if unset, empty, or shorter than 32 characters.
 */
export function getSessionSigningSecret(
  envSource: Record<string, string | undefined> = process.env
): string | null {
  const raw = envSource.SESSION_SIGNING_SECRET;
  if (typeof raw !== "string" || raw.length < 32) {
    return null;
  }
  return raw;
}

/**
 * Validates payment gateway credentials/webhook config from envSource.
 * Server-only; never exposed under NEXT_PUBLIC_.
 */
export function getPaymentEnv(
  envSource: Record<string, string | undefined> = process.env
): PaymentEnv {
  return parseSanitizedEnv(paymentEnvSchema, envSource);
}

/**
 * Fail-closed accessor for Razorpay webhook signing secret.
 * Returns null whenever unset or whitespace-empty.
 */
export function getRazorpayWebhookSecret(
  envSource: Record<string, string | undefined> = process.env
): string | null {
  const raw = envSource.RAZORPAY_WEBHOOK_SECRET;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  return raw;
}

const whatsappWorkerEnvSchema = z.object({
  url: z.url(),
  secret: z.string().min(32),
});

export type WhatsappWorkerEnv = z.infer<typeof whatsappWorkerEnvSchema>;

/**
 * Fail-closed accessor for OTP HMAC key (`OTP_HMAC_SECRET`, minimum 32 chars).
 * Returns null when unset or shorter than 32 characters; callers must reject requests.
 */
export function getOtpHmacSecret(
  envSource: Record<string, string | undefined> = process.env
): string | null {
  const raw = envSource.OTP_HMAC_SECRET;
  if (typeof raw !== "string" || raw.length < 32) {
    return null;
  }
  return raw;
}

/**
 * Decoupled 32+ char HMAC secret for deterministic 4-digit customer/worker arrival OTP derivation.
 * Strictly requires `ARRIVAL_OTP_SECRET` in dev and production (fail-closed); falls back to
 * `SESSION_SIGNING_SECRET` only when `NODE_ENV === "test"` and `ARRIVAL_OTP_SECRET` is omitted.
 */
export function getArrivalOtpSecret(
  envSource: Record<string, string | undefined> = process.env
): string | null {
  const raw = envSource.ARRIVAL_OTP_SECRET;
  if (typeof raw === "string" && raw.length > 0) {
    return raw.length >= 32 ? raw : null;
  }

  const nodeEnv = envSource.NODE_ENV ?? process.env.NODE_ENV;
  if (nodeEnv === "test") {
    return getSessionSigningSecret(envSource);
  }

  return null;
}

/**
 * Public Razorpay Key ID safe to pass to Razorpay Standard Checkout (`checkout.js`).
 * Returns null unless full server + public checkout credentials are configured.
 */
export function getRazorpayCheckoutKeyId(
  envSource: Record<string, string | undefined> = process.env
): string | null {
  const publicKey = envSource.NEXT_PUBLIC_RAZORPAY_KEY_ID?.trim();
  const serverKey = envSource.RAZORPAY_KEY_ID?.trim();
  const serverSecret = envSource.RAZORPAY_KEY_SECRET?.trim();
  if (!publicKey || !serverKey || !serverSecret) {
    return null;
  }
  return publicKey;
}

/**
 * Optional operations alert phone number (10 Indian digits or E.164 `+91XXXXXXXXXX`)
 * used for best-effort WhatsApp notifications on SOS incidents.
 */
export function getSuperAdminAlertPhone(
  envSource: Record<string, string | undefined> = process.env
): string | null {
  const raw = envSource.SUPER_ADMIN_ALERT_PHONE?.trim();
  if (!raw) {
    return null;
  }
  const digits = raw.replace(/\D/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) {
    return digits;
  }
  if (/^91[6-9]\d{9}$/.test(digits)) {
    return digits.slice(2);
  }
  return null;
}

/**
 * Server-only accessor for the external WhatsApp OTP worker (`WA_WORKER_URL` + `WA_WORKER_SECRET`).
 * Returns null when `WA_WORKER_URL` is unset so callers can report `{ state: "unconfigured" }`
 * or select the offline/test OTP transport; fails closed if URL is set without a valid 32+ char secret.
 */
export function getWhatsappWorkerEnv(
  envSource: Record<string, string | undefined> = process.env
): WhatsappWorkerEnv | null {
  const rawUrl = envSource.WA_WORKER_URL;
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return null;
  }

  return parseSanitizedEnv(whatsappWorkerEnvSchema, {
    url: rawUrl.trim().replace(/\/+$/, ""),
    secret: envSource.WA_WORKER_SECRET ?? "",
  });
}
