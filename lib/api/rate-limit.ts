import { sql } from "kysely";
import { withSystem, type DbClient } from "@/lib/db";
import { HttpApiError } from "@/lib/api/errors";

export type RateLimitCheckInput = {
  bucket: string;
  limit: number;
  windowSeconds: number;
};

export type RateLimiter = (input: RateLimitCheckInput) => Promise<void>;

type CheckRateLimitRow = {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
};

/**
 * Extracts a bounded client IP identifier for rate limiting.
 * Prefers platform-injected headers (`x-vercel-forwarded-for`, `cf-connecting-ip`, `x-real-ip`)
 * over client-spoofable `x-forwarded-for`. In production, raw `x-forwarded-for` is ignored
 * unless `TRUSTED_PROXY_HEADER=x-forwarded-for` is explicitly configured.
 */
export function extractClientIp(
  request: Request,
  envSource: Record<string, string | undefined> = process.env
): string {
  const vercelIp = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ?? "";
  if (vercelIp.length > 0 && vercelIp.length <= 64) {
    return vercelIp;
  }

  const cfIp = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  if (cfIp.length > 0 && cfIp.length <= 64) {
    return cfIp;
  }

  const realIp = request.headers.get("x-real-ip")?.trim() ?? "";
  if (realIp.length > 0 && realIp.length <= 64) {
    return realIp;
  }

  const nodeEnv = envSource.NODE_ENV ?? process.env.NODE_ENV;
  const allowXff =
    nodeEnv !== "production" || envSource.TRUSTED_PROXY_HEADER === "x-forwarded-for";
  if (allowXff) {
    const forwarded = request.headers.get("x-forwarded-for");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim() ?? "";
      if (first.length > 0 && first.length <= 64) {
        return first;
      }
    }
  }

  return "unknown";
}

/**
 * Executes a single atomic fixed-window rate-limit check in Postgres via `public.check_rate_limit()`.
 * Runs inside an independent `withSystem()` transaction so blocked attempts still count even if the
 * downstream handler rejects inside its own transaction.
 */
export function createPgRateLimiter(
  dbClient?: DbClient,
  envSource: Record<string, string | undefined> = process.env
): RateLimiter {
  return async function check(input: RateLimitCheckInput): Promise<void> {
    if (!dbClient && !envSource.DATABASE_URL) {
      return;
    }

    const row = await withSystem(async (trx) => {
      const res = await sql<CheckRateLimitRow>`
        SELECT allowed, remaining, retry_after_seconds
        FROM public.check_rate_limit(
          ${input.bucket}::text,
          ${input.limit}::int,
          ${input.windowSeconds}::int
        )
      `.execute(trx);

      const out = res.rows[0];
      if (!out) {
        throw new Error("check_rate_limit returned no row");
      }
      return out;
    }, dbClient);

    if (!row.allowed) {
      const retryAfter = Math.max(1, Number(row.retry_after_seconds || 1));
      throw new HttpApiError(
        429,
        "rate_limited",
        `Too many requests. Please wait ${retryAfter} seconds before trying again.`,
        { retry_after_seconds: retryAfter },
        { "Retry-After": String(retryAfter) }
      );
    }
  };
}

export async function enforceRateLimit(
  limiter: RateLimiter,
  checks: RateLimitCheckInput[]
): Promise<void> {
  for (const check of checks) {
    await limiter(check);
  }
}
