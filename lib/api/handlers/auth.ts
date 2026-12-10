import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  APP_ROLES,
  defaultSessionVerifier,
  resolveServerActor,
  SESSION_COOKIE_NAME,
  signSessionToken,
  type AppRole,
  type AuthSessionVerifier,
} from "@/lib/auth";
import {
  generateLoginOtp,
  hashLoginOtp,
  normalizeIndianPhone,
} from "@/lib/auth/otp";
import {
  createDefaultOtpProvider,
  OtpTransportUnavailableError,
  type OtpTransportProvider,
} from "@/lib/auth/otp-provider";
import { LOGIN_OTP_CONFIG } from "@/lib/config";
import { withActor, withSystem, type DbClient } from "@/lib/db";
import { getOtpHmacSecret, getSessionSigningSecret } from "@/lib/env";
import {
  DEFAULT_PLATFORM_SETTINGS,
  getSystemRuntimeSettingsFromTrx,
} from "@/lib/platform-settings";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  createPgRateLimiter,
  enforceRateLimit,
  extractClientIp,
  type RateLimiter,
} from "@/lib/api/rate-limit";
import { parseStrictJsonBody } from "@/lib/api/validation";

export type AuthHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  otpProvider?: OtpTransportProvider;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: RateLimiter;
};

const sendOtpBodySchema = z.strictObject({
  phone: z.string().trim().min(10).max(20),
});

const verifyOtpBodySchema = z.strictObject({
  phone: z.string().trim().min(10).max(20),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "OTP must be 6 numeric digits"),
});

const onboardingBodySchema = z.strictObject({
  full_name: z.string().trim().min(2).max(80),
  role: z.enum(APP_ROLES),
});

type IssueOtpRow = {
  issued: boolean;
  retry_after_seconds: number;
  reason: string;
};

type VerifyOtpRow = {
  status: "ok" | "none" | "expired" | "invalid" | "locked";
  user_id: string | null;
  role: AppRole | null;
  full_name: string | null;
  is_new_user: boolean;
  needs_onboarding: boolean;
  token_version: number;
};

type CompleteOnboardingRow = {
  id: string;
  full_name: string;
  phone: string;
  role: AppRole;
  onboarded_at: Date | string;
  token_version: number;
};

function setSessionCookie(
  response: NextResponse,
  token: string,
  envSource: Record<string, string | undefined>
): void {
  response.cookies.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: (envSource.NODE_ENV ?? process.env.NODE_ENV) === "production",
    path: "/",
    maxAge: LOGIN_OTP_CONFIG.sessionTtlSeconds,
  });
}

function clearSessionCookie(
  response: NextResponse,
  envSource: Record<string, string | undefined>
): void {
  response.cookies.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: (envSource.NODE_ENV ?? process.env.NODE_ENV) === "production",
    path: "/",
    maxAge: 0,
  });
}

/**
 * Factory for `POST /api/auth/send-otp`.
 * - Enforces fail-closed `OTP_HMAC_SECRET >= 32` chars.
 * - Normalizes Indian phone inputs strictly to `+91XXXXXXXXXX`.
 * - Enforces 30s cooldown & hourly limit inside `public.issue_otp_challenge()`.
 * - Rolls back cooldown via `clear_otp_cooldown_on_send_failure()` if transport fails.
 * - Never leaks plaintext OTPs in HTTP responses.
 */
export function createSendOtpHandler(deps: AuthHandlerDeps = {}) {
  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const body = await parseStrictJsonBody(sendOtpBodySchema, request);
      const phone = normalizeIndianPhone(body.phone);
      if (!phone) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Please enter a valid 10-digit Indian mobile number"
        );
      }

      const otpSecret = getOtpHmacSecret(envSource);
      if (!otpSecret) {
        throw new HttpApiError(
          500,
          "internal_error",
          "OTP signing secret is not configured"
        );
      }

      let provider: OtpTransportProvider;
      try {
        provider = deps.otpProvider ?? createDefaultOtpProvider(envSource);
      } catch (err) {
        if (err instanceof OtpTransportUnavailableError) {
          throw new HttpApiError(503, "internal_error", err.message);
        }
        throw err;
      }

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, envSource);
      const clientIp = extractClientIp(request);
      await enforceRateLimit(limiter, [
        { bucket: `send-otp:ip:${clientIp}`, limit: 60, windowSeconds: 900 },
        {
          bucket: `send-otp:phone:${phone.phoneE164}`,
          limit: 15,
          windowSeconds: 900,
        },
      ]);

      const code = generateLoginOtp();
      const codeHash = hashLoginOtp({
        phoneE164: phone.phoneE164,
        code,
        secret: otpSecret,
      });

      const issueResult = await withSystem(async (trx) => {
        const res = await sql<IssueOtpRow>`
          SELECT issued, retry_after_seconds, reason
          FROM public.issue_otp_challenge(
            ${phone.phoneE164}::varchar,
            ${codeHash}::text,
            ${LOGIN_OTP_CONFIG.ttlSeconds}::int,
            ${LOGIN_OTP_CONFIG.cooldownSeconds}::int,
            ${LOGIN_OTP_CONFIG.maxPerHour}::int
          )
        `.execute(trx);

        const row = res.rows[0];
        if (!row) {
          throw new Error("issue_otp_challenge returned no row");
        }

        let appName = DEFAULT_PLATFORM_SETTINGS.app_name;
        let template: string | null = null;
        if (row.issued) {
          try {
            const runtime = await getSystemRuntimeSettingsFromTrx(trx);
            appName = runtime.app_name;
            template = runtime.wa_otp_template;
          } catch {
            // Fall back to defaults in isolated unit tests
          }
        }

        return {
          ...row,
          appName,
          template,
        };
      }, deps.dbClient);

      if (!issueResult.issued) {
        const message =
          issueResult.reason === "hourly_limit"
            ? "Too many verification codes requested. Please try again later."
            : `Please wait ${issueResult.retry_after_seconds} seconds before requesting another code.`;

        return NextResponse.json(
          {
            error: {
              code: "rule_violation",
              message,
              details: {
                reason: issueResult.reason,
                retry_after_seconds: issueResult.retry_after_seconds,
              },
            },
          },
          {
            status: 429,
            headers: {
              "Cache-Control": "no-store",
              "Retry-After": String(issueResult.retry_after_seconds),
            },
          }
        );
      }

      try {
        await provider.sendOtp({
          phoneE164: phone.phoneE164,
          phoneDigits10: phone.phoneDigits10,
          code,
          appName: issueResult.appName,
          template: issueResult.template,
        });
      } catch (err) {
        try {
          await withSystem(async (trx) => {
            await sql`
              SELECT public.clear_otp_cooldown_on_send_failure(
                ${phone.phoneE164}::varchar,
                ${codeHash}::text
              )
            `.execute(trx);
          }, deps.dbClient);
        } catch {
          // Non-fatal rollback best-effort; still report delivery failure cleanly
        }

        const isUnavailable = err instanceof OtpTransportUnavailableError;
        return NextResponse.json(
          {
            error: {
              code: "internal_error",
              message: isUnavailable
                ? err.message
                : "Could not deliver the verification code on WhatsApp. Please try again.",
            },
          },
          {
            status: isUnavailable ? 503 : 502,
            headers: { "Cache-Control": "no-store" },
          }
        );
      }

      return NextResponse.json(
        {
          ok: true,
          expires_in_seconds: LOGIN_OTP_CONFIG.ttlSeconds,
          resend_after_seconds: LOGIN_OTP_CONFIG.cooldownSeconds,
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
 * Factory for `POST /api/auth/verify-otp`.
 * - Verifies HMAC digest inside `public.verify_otp_challenge()`.
 * - Reads authoritative `(user_id, role, full_name, needs_onboarding)` from Postgres.
 * - Mints signed `HttpOnly` `giggs_session` cookie via `signSessionToken()`.
 */
export function createVerifyOtpHandler(deps: AuthHandlerDeps = {}) {
  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const body = await parseStrictJsonBody(verifyOtpBodySchema, request);
      const phone = normalizeIndianPhone(body.phone);
      if (!phone) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Please enter a valid 10-digit Indian mobile number"
        );
      }

      const otpSecret = getOtpHmacSecret(envSource);
      const sessionSecret = getSessionSigningSecret(envSource);
      if (!otpSecret || !sessionSecret) {
        throw new HttpApiError(
          500,
          "internal_error",
          "Authentication secrets are not configured"
        );
      }

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, envSource);
      const clientIp = extractClientIp(request);
      await enforceRateLimit(limiter, [
        { bucket: `verify-otp:ip:${clientIp}`, limit: 60, windowSeconds: 900 },
        {
          bucket: `verify-otp:phone:${phone.phoneE164}`,
          limit: 15,
          windowSeconds: 900,
        },
      ]);

      const codeHash = hashLoginOtp({
        phoneE164: phone.phoneE164,
        code: body.otp,
        secret: otpSecret,
      });

      const verified = await withSystem(async (trx) => {
        const res = await sql<VerifyOtpRow>`
          SELECT status, user_id, role, full_name, is_new_user, needs_onboarding, token_version
          FROM public.verify_otp_challenge(
            ${phone.phoneE164}::varchar,
            ${codeHash}::text,
            ${LOGIN_OTP_CONFIG.maxAttempts}::int
          )
        `.execute(trx);

        const row = res.rows[0];
        if (!row) {
          throw new Error("verify_otp_challenge returned no row");
        }
        return row;
      }, deps.dbClient);

      if (verified.status === "locked") {
        throw new HttpApiError(
          429,
          "rule_violation",
          "Too many incorrect attempts. Please request a new code."
        );
      }

      if (verified.status === "none") {
        throw new HttpApiError(
          400,
          "validation_failed",
          "No active verification code. Please request a new one."
        );
      }

      if (verified.status === "expired") {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Verification code has expired. Please request a new one."
        );
      }

      if (verified.status === "invalid") {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Incorrect verification code. Please check and try again."
        );
      }

      if (!verified.user_id || !verified.role) {
        throw new Error("Verified OTP missing user identity");
      }

      const expSeconds =
        Math.floor(Date.now() / 1000) + LOGIN_OTP_CONFIG.sessionTtlSeconds;
      const token = signSessionToken(
        {
          userId: verified.user_id,
          role: verified.role,
          expSeconds,
          tokenVersion: Number(verified.token_version ?? 1),
        },
        sessionSecret
      );

      const response = NextResponse.json(
        {
          user: {
            id: verified.user_id,
            full_name: verified.full_name ?? "Giggs User",
            role: verified.role,
          },
          needs_onboarding: verified.needs_onboarding,
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );

      setSessionCookie(response, token, envSource);
      return response;
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/auth/onboarding`.
 * - Allows ONLY `'customer'` or `'worker'` self-assignment (rejecting `'super_admin'`/`'society_admin'` with 403).
 * - Immediately re-mints the signed `giggs_session` cookie with the updated role.
 */
export function createOnboardingHandler(deps: AuthHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource,
      });
      const body = await parseStrictJsonBody(onboardingBodySchema, request);

      if (body.role !== "customer" && body.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Privileged roles cannot be self-assigned"
        );
      }

      const sessionSecret = getSessionSigningSecret(envSource);
      if (!sessionSecret) {
        throw new HttpApiError(
          500,
          "internal_error",
          "Session signing secret is not configured"
        );
      }

      const onboarded = await withActor(
        actor,
        async (trx) => {
          const res = await sql<CompleteOnboardingRow>`
            SELECT id, full_name, phone, role, onboarded_at, token_version
            FROM public.complete_user_onboarding(
              ${body.full_name}::varchar,
              ${body.role}::public.app_role
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("complete_user_onboarding returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      const expSeconds =
        Math.floor(Date.now() / 1000) + LOGIN_OTP_CONFIG.sessionTtlSeconds;
      const token = signSessionToken(
        {
          userId: onboarded.id,
          role: onboarded.role,
          expSeconds,
          tokenVersion: Number(onboarded.token_version ?? 1),
        },
        sessionSecret
      );

      const onboardedIso =
        onboarded.onboarded_at instanceof Date
          ? onboarded.onboarded_at.toISOString()
          : new Date(onboarded.onboarded_at).toISOString();

      const response = NextResponse.json(
        {
          user: {
            id: onboarded.id,
            full_name: onboarded.full_name,
            role: onboarded.role,
            onboarded_at: onboardedIso,
          },
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );

      setSessionCookie(response, token, envSource);
      return response;
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/auth/logout`.
 * Increments `public.users.token_version` when an authenticated actor is resolved,
 * immediately invalidating all prior cookies before clearing the browser cookie.
 */
export function createLogoutHandler(deps: AuthHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request?: Request): Promise<Response> {
    const envSource = deps.envSource ?? process.env;
    if (request) {
      try {
        const actor = await resolveServerActor(verifier, request, {
          dbClient: deps.dbClient,
          envSource,
        });
        if (deps.dbClient || envSource.DATABASE_URL) {
          await withActor(
            actor,
            async (trx) => {
              await sql`SELECT public.bump_own_token_version()`.execute(trx);
            },
            deps.dbClient
          );
        }
      } catch {
        // Still clear client cookie even if caller's session is already missing/expired
      }
    }

    const response = NextResponse.json(
      { ok: true },
      {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      }
    );
    clearSessionCookie(response, envSource);
    return response;
  };
}

/**
 * Factory for `GET /api/me` (`docs/API_CONTRACTS.md`).
 */
export function createGetMeHandler(deps: AuthHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource,
      });

      const userRow = await withActor(
        actor,
        async (trx) => {
          return await trx
            .selectFrom("users")
            .select(["id", "full_name", "role"])
            .where("id", "=", actor.userId)
            .executeTakeFirst();
        },
        deps.dbClient
      );

      if (!userRow) {
        throw new HttpApiError(401, "unauthenticated", "Authentication required");
      }

      return NextResponse.json(
        {
          id: userRow.id,
          full_name: userRow.full_name,
          role: userRow.role,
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
