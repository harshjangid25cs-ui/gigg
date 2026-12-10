import { NextResponse } from "next/server";
import { sql } from "kysely";
import { withSystem, type DbClient } from "@/lib/db";
import { getSystemRuntimeSettingsFromTrx } from "@/lib/platform-settings";
import { assertCronAuthorized } from "@/lib/api/cron-auth";
import { apiErrorResponse } from "@/lib/api/errors";
import {
  createPgRateLimiter,
  enforceRateLimit,
  type RateLimiter,
} from "@/lib/api/rate-limit";
import type { PaymentGateway } from "@/lib/payments/gateway";
import { dispatchQueuedPayouts } from "@/lib/payments/payout-dispatcher";

export type TickHandlerDeps = {
  dbClient?: DbClient;
  gateway?: PaymentGateway;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: RateLimiter;
};

/**
 * Factory for `POST /api/internal/tick` (Scheduler backstop).
 * Validates bearer `CRON_SECRET` via SHA-256 + `timingSafeEqual`, executes
 * idempotent `advance_wave(NULL, DISPATCH_CONFIG)` inside `withSystem()`,
 * and dispatches eligible queued payouts outside DB locks.
 */
export function createTickHandler(deps: TickHandlerDeps = {}) {
  return async function POST(request: Request): Promise<Response> {
    try {
      assertCronAuthorized(request, deps.envSource);

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, deps.envSource);
      await enforceRateLimit(limiter, [
        {
          bucket: "internal-tick:global",
          limit: 60,
          windowSeconds: 60,
        },
      ]);

      const offersCreated = await withSystem(async (trx) => {
        const runtime = await getSystemRuntimeSettingsFromTrx(trx);
        const res = await sql<{ offers_created: number }>`
          SELECT public.advance_wave(
            NULL::uuid,
            ${JSON.stringify(runtime.dispatch_config)}::jsonb
          ) AS offers_created
        `.execute(trx);
        return res.rows[0]?.offers_created ?? 0;
      }, deps.dbClient);

      const releasedCount = await withSystem(async (trx) => {
        const res = await sql<{ released_count: number }>`
          SELECT released_count
          FROM public.release_warranty_hold(NULL::uuid)
        `.execute(trx);
        return res.rows[0]?.released_count ?? 0;
      }, deps.dbClient);

      const prunedRateLimits = await withSystem(async (trx) => {
        const res = await sql<{ pruned_count: number }>`
          SELECT public.prune_expired_rate_limits() AS pruned_count
        `.execute(trx);
        return res.rows[0]?.pruned_count ?? 0;
      }, deps.dbClient);

      const payouts = await dispatchQueuedPayouts({
        dbClient: deps.dbClient,
        gateway: deps.gateway,
        envSource: deps.envSource,
      });

      return NextResponse.json(
        {
          steps: {
            advance_wave: {
              offers_created: Number(offersCreated),
            },
            release_warranty_hold: {
              released_count: Number(releasedCount),
            },
            pruned_rate_limits: Number(prunedRateLimits),
            payouts,
          },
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
