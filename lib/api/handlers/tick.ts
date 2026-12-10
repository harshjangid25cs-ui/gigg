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
import { createR2StorageGateway, type StorageGateway } from "@/lib/storage";

export type TickHandlerDeps = {
  dbClient?: DbClient;
  gateway?: PaymentGateway;
  storage?: StorageGateway;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: RateLimiter;
};

type RetentionBatchRow = {
  job_id: string;
  object_keys: string[] | null;
};

/**
 * Factory for `POST /api/internal/tick` (Scheduler backstop).
 * Validates bearer `CRON_SECRET` via SHA-256 + `timingSafeEqual`, runs
 * idempotent lifecycle transitions (`expire_stale_jobs`, `process_worker_no_shows`,
 * `advance_wave`, `release_warranty_hold`, `prune_expired_rate_limits`),
 * deletes expired retention R2 objects outside DB locks before purging DB refs,
 * and dispatches eligible queued payouts outside DB locks.
 */
export function createTickHandler(deps: TickHandlerDeps = {}) {
  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      assertCronAuthorized(request, envSource);

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, envSource);
      await enforceRateLimit(limiter, [
        {
          bucket: "internal-tick:global",
          limit: 60,
          windowSeconds: 60,
        },
      ]);

      const expiredStaleCount = await withSystem(async (trx) => {
        const res = await sql<{ count: number }>`
          SELECT public.expire_stale_jobs() AS count
        `.execute(trx);
        return res.rows[0]?.count ?? 0;
      }, deps.dbClient);

      const workerNoShowsCount = await withSystem(async (trx) => {
        const res = await sql<{ count: number }>`
          SELECT public.process_worker_no_shows() AS count
        `.execute(trx);
        return res.rows[0]?.count ?? 0;
      }, deps.dbClient);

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

      // Two-phase 90-day retention: collect expired keys -> delete R2 objects -> finalize DB purge
      const retentionBatch = await withSystem(async (trx) => {
        const res = await sql<RetentionBatchRow>`
          SELECT job_id, object_keys
          FROM public.collect_expired_retention_batch()
        `.execute(trx);
        return res.rows;
      }, deps.dbClient);

      let retentionFinalizedCount = 0;
      let retentionObjectsDeleted = 0;
      if (retentionBatch.length > 0) {
        let storage: StorageGateway | null = deps.storage ?? null;
        if (
          !storage &&
          (envSource.R2_ENDPOINT ||
            envSource.R2_ENDPOINT_OVERRIDE ||
            envSource.R2_ACCOUNT_ID) &&
          envSource.R2_ACCESS_KEY_ID &&
          envSource.R2_SECRET_ACCESS_KEY &&
          envSource.R2_BUCKET_NAME
        ) {
          storage = createR2StorageGateway(envSource);
        }

        const readyJobIds: string[] = [];
        for (const item of retentionBatch) {
          const keys = item.object_keys ?? [];
          if (keys.length === 0) {
            readyJobIds.push(item.job_id);
            continue;
          }
          if (!storage) {
            // Do not wipe DB photo keys before deleting backing R2 objects unless storage is configured
            continue;
          }
          let allDeleted = true;
          for (const key of keys) {
            try {
              await storage.deleteObject(key);
              retentionObjectsDeleted += 1;
            } catch {
              allDeleted = false;
            }
          }
          if (allDeleted) {
            readyJobIds.push(item.job_id);
          }
        }

        if (readyJobIds.length > 0) {
          retentionFinalizedCount = await withSystem(async (trx) => {
            const res = await sql<{ count: number }>`
              SELECT public.finalize_expired_retention_batch(${readyJobIds}::uuid[]) AS count
            `.execute(trx);
            return res.rows[0]?.count ?? 0;
          }, deps.dbClient);
        }
      }

      const payouts = await dispatchQueuedPayouts({
        dbClient: deps.dbClient,
        gateway: deps.gateway,
        envSource,
      });

      return NextResponse.json(
        {
          steps: {
            expire_stale_jobs: {
              expired_count: Number(expiredStaleCount),
            },
            process_worker_no_shows: {
              processed_count: Number(workerNoShowsCount),
            },
            advance_wave: {
              offers_created: Number(offersCreated),
            },
            release_warranty_hold: {
              released_count: Number(releasedCount),
            },
            pruned_rate_limits: Number(prunedRateLimits),
            retention_cleanup: {
              jobs_purged: Number(retentionFinalizedCount),
              objects_deleted: Number(retentionObjectsDeleted),
            },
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
