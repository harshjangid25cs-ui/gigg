import { NextResponse } from "next/server";
import { sql } from "kysely";
import { DISPATCH_CONFIG } from "@/lib/config";
import { withSystem, type DbClient } from "@/lib/db";
import { assertCronAuthorized } from "@/lib/api/cron-auth";
import { apiErrorResponse } from "@/lib/api/errors";

export type TickHandlerDeps = {
  dbClient?: DbClient;
  envSource?: Record<string, string | undefined>;
};

/**
 * Factory for `POST /api/internal/tick` (Scheduler backstop).
 * T06 scope: validates bearer `CRON_SECRET` via SHA-256 + `timingSafeEqual`
 * and executes idempotent `advance_wave(NULL, DISPATCH_CONFIG)` inside `withSystem()`.
 */
export function createTickHandler(deps: TickHandlerDeps = {}) {
  return async function POST(request: Request): Promise<Response> {
    try {
      assertCronAuthorized(request, deps.envSource);

      const offersCreated = await withSystem(async (trx) => {
        const res = await sql<{ offers_created: number }>`
          SELECT public.advance_wave(
            NULL::uuid,
            ${JSON.stringify(DISPATCH_CONFIG)}::jsonb
          ) AS offers_created
        `.execute(trx);
        return res.rows[0]?.offers_created ?? 0;
      }, deps.dbClient);

      return NextResponse.json(
        {
          steps: {
            advance_wave: {
              offers_created: Number(offersCreated),
            },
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
