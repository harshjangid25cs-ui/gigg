import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { closePool, createDbClient, withActor } from "@/lib/db";
import { DISPATCH_CONFIG } from "@/lib/config";
import type { DB } from "@/types/database";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

// Dedicated high-concurrency pool (max: 55) so all 50 parallel worker claim_job()
// transactions execute genuinely simultaneously against Postgres without pool queuing.
const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 4 });
const raceClient = createDbClient(LOCAL_APP_URL, { max: 55 });

const WORKER_COUNT = 50;

const CR = {
  cust: "f1000000-0000-4000-8000-000000000001",
  unratedW: "f2000000-0000-4000-8000-000000000099",
  skill: "f3000000-0000-4000-8000-000000000001",
  svc: "f4000000-0000-4000-8000-000000000001",
  raceJob: "f5000000-0000-4000-8000-000000000001",
  expOfferJob: "f5000000-0000-4000-8000-000000000002",
  ineligJob: "f5000000-0000-4000-8000-000000000003",
  waveJob: "f5000000-0000-4000-8000-000000000004",
} as const;

const WORKER_IDS: string[] = Array.from(
  { length: WORKER_COUNT },
  (_, idx) => `f2000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`
);

const ALL_WORKER_IDS = [...WORKER_IDS, CR.unratedW];

// Bengaluru Indiranagar center: PostGIS uses ST_MakePoint(lng, lat)
const JOB_LNG = 77.6408;
const JOB_LAT = 12.9716;

function percentile(sortedMs: number[], pct: number): number {
  if (sortedMs.length === 0) return 0;
  const idx = Math.min(
    sortedMs.length - 1,
    Math.ceil((pct / 100) * sortedMs.length) - 1
  );
  return sortedMs[idx] ?? 0;
}

function extractPgError(err: unknown): { code?: string; message: string } {
  if (typeof err === "object" && err !== null) {
    const rec = err as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof rec.code === "string") {
      return {
        code: rec.code,
        message: typeof rec.message === "string" ? rec.message : String(err),
      };
    }
    if (typeof rec.cause === "object" && rec.cause !== null) {
      const cause = rec.cause as { code?: unknown; message?: unknown };
      return {
        code: typeof cause.code === "string" ? cause.code : undefined,
        message:
          typeof cause.message === "string" ? cause.message : String(err),
      };
    }
  }
  return {
    message: err instanceof Error ? err.message : String(err),
  };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [CR.cust]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id = $1`,
      [CR.cust]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      CR.cust,
    ]);
    await client.query(
      `DELETE FROM public.worker_skills WHERE worker_id = ANY($1::uuid[])`,
      [ALL_WORKER_IDS]
    );
    await client.query(`DELETE FROM public.services WHERE id = $1`, [CR.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [CR.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`,
      [ALL_WORKER_IDS]
    );
    await client.query(
      `DELETE FROM public.users WHERE id = $1 OR id = ANY($2::uuid[])`,
      [CR.cust, ALL_WORKER_IDS]
    );
  } finally {
    client.release();
  }
}

describe("T05: 50-Parallel-Worker claim_job() Concurrency Race & Dispatch", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES ($1, 'Race Customer', '+917200000000')`,
        [CR.cust]
      );

      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_race')`,
        [CR.skill]
      );

      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'Race Pipe Repair', 'standard', 99.00, 500.00, true)`,
        [CR.svc, CR.skill]
      );

      // Seed 50 rated Wave-1 eligible workers ~500m from job center
      for (let i = 0; i < WORKER_IDS.length; i++) {
        const wId = WORKER_IDS[i]!;
        const phone = `+91720000${String(i + 1).padStart(4, "0")}`;
        // Spread slightly within ~500m using ST_MakePoint(lng, lat)
        const wLng = JOB_LNG + (i % 5) * 0.0005;
        const wLat = JOB_LAT + Math.floor(i / 5) * 0.0004;

        await client.query(
          `INSERT INTO public.users (id, full_name, phone) VALUES ($1, $2, $3)`,
          [wId, `Race Worker ${i + 1}`, phone]
        );
        await client.query(
          `INSERT INTO public.worker_profiles
             (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
           VALUES ($1, 'verified', $2, 4.60, 10, true, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, now())`,
          [wId, `kyc_race_${i + 1}`, wLng, wLat]
        );
        await client.query(
          `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'standard')`,
          [wId, CR.skill]
        );
      }

      // Seed 1 unrated verified worker ~300m away (D-07: excluded Wave 1, included Wave 2+)
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES ($1, 'Unrated Worker', '+917200000099')`,
        [CR.unratedW]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES ($1, 'verified', 'kyc_race_unrated', 0.00, 0, true, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, now())`,
        [CR.unratedW, JOB_LNG + 0.001, JOB_LAT + 0.001]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'standard')`,
        [CR.unratedW, CR.skill]
      );

      // Seed test jobs
      await client.query(
        `INSERT INTO public.jobs (id, box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
         VALUES
           ($1, 'RACE50JOB1', $5, $6, 'open', 'Race Secret Addr 1', ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, 500.00, now() + interval '3 hours'),
           ($2, 'RACEEXP001', $5, $6, 'open', 'Race Secret Addr 2', ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, 500.00, now() + interval '3 hours'),
           ($3, 'RACEINELG1', $5, $6, 'open', 'Race Secret Addr 3', ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, 500.00, now() + interval '3 hours'),
           ($4, 'RACEWAVE01', $5, $6, 'open', 'Race Secret Addr 4', ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, 500.00, now() + interval '3 hours')`,
        [
          CR.raceJob,
          CR.expOfferJob,
          CR.ineligJob,
          CR.waveJob,
          CR.cust,
          CR.svc,
          JOB_LNG,
          JOB_LAT,
        ]
      );

      // Seed edge-case offers for expOfferJob and ineligJob
      await client.query(
        `INSERT INTO public.job_offers (job_id, worker_id, wave_number, approx_distance_km, offered_price, status, expires_at)
         VALUES
           ($1, $3, 1, 0.2, 500.00, 'sent', now() - interval '5 seconds'),
           ($2, $4, 1, 0.2, 500.00, 'sent', now() + interval '5 minutes')`,
        [CR.expOfferJob, CR.ineligJob, WORKER_IDS[0], WORKER_IDS[1]]
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await cleanupFixtures();
    await raceClient.destroy();
    await closePool();
    await ownerPool.end();
  });

  it("50 parallel workers racing on claim_job(): strictly 1 winner, 49 already_taken (P0001), 1 event, 1 accepted / 49 taken offers", async () => {
    // 1. Dispatch Wave 1 offers via advance_wave using DISPATCH_CONFIG (expect 50 offers for the 50 rated workers)
    const offersCreated = await withActor(
      { userId: CR.cust, role: "customer" },
      async (trx) => {
        const res = await sql<{ advance_wave: number }>`
          SELECT public.advance_wave(
            ${CR.raceJob}::uuid,
            ${JSON.stringify(DISPATCH_CONFIG)}::jsonb
          ) AS advance_wave
        `.execute(trx);
        return res.rows[0]?.advance_wave ?? 0;
      },
      raceClient
    );
    expect(offersCreated).toBe(WORKER_COUNT);

    // 2. Fire all 50 claim_job() calls concurrently with Promise.all on the max: 55 pool
    const results = await Promise.all(
      WORKER_IDS.map(async (workerId) => {
        const startedAt = performance.now();
        try {
          const job = await withActor(
            { userId: workerId, role: "worker" },
            async (trx) => {
              const res = await sql<DB["jobs"]>`
                SELECT * FROM public.claim_job(${CR.raceJob}::uuid)
              `.execute(trx);
              return res.rows[0];
            },
            raceClient
          );
          const durationMs = performance.now() - startedAt;
          return {
            ok: true as const,
            workerId,
            job,
            durationMs,
          };
        } catch (err) {
          const durationMs = performance.now() - startedAt;
          const pgErr = extractPgError(err);
          return {
            ok: false as const,
            workerId,
            code: pgErr.code,
            message: pgErr.message,
            durationMs,
          };
        }
      })
    );

    // 3. Log p50 / p95 claim latency across all 50 concurrent calls
    const sortedLatencies = results
      .map((r) => r.durationMs)
      .sort((a, b) => a - b);
    const p50Ms = percentile(sortedLatencies, 50);
    const p95Ms = percentile(sortedLatencies, 95);
    console.log(
      `[T05 50-Worker Race] p50=${p50Ms.toFixed(2)}ms, p95=${p95Ms.toFixed(2)}ms, min=${sortedLatencies[0]?.toFixed(2)}ms, max=${sortedLatencies[sortedLatencies.length - 1]?.toFixed(2)}ms`
    );

    // (a) Strictly 1 winner and 49 losers failing with P0001 (already_taken)
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(WORKER_COUNT - 1);

    const winner = winners[0]!;
    expect(winner.job?.status).toBe("assigned");
    expect(winner.job?.worker_id).toBe(winner.workerId);
    expect(winner.job?.arrival_otp_hash).toBeTruthy();

    for (const loser of losers) {
      expect(loser.code).toBe("P0001");
      expect(loser.message).toMatch(/already_taken/i);
    }

    // (b) Verify jobs table state
    const { rows: jobRows } = await ownerPool.query(
      `SELECT status, worker_id, claimed_at, arrival_otp_hash FROM public.jobs WHERE id = $1`,
      [CR.raceJob]
    );
    expect(jobRows).toHaveLength(1);
    expect(jobRows[0]?.status).toBe("assigned");
    expect(jobRows[0]?.worker_id).toBe(winner.workerId);
    expect(jobRows[0]?.claimed_at).not.toBeNull();
    expect(jobRows[0]?.arrival_otp_hash).not.toBeNull();

    // (c) Exactly 1 open -> assigned row in job_events
    const { rows: eventRows } = await ownerPool.query(
      `SELECT from_status, to_status, actor_user_id
       FROM public.job_events
       WHERE job_id = $1 AND from_status = 'open' AND to_status = 'assigned'`,
      [CR.raceJob]
    );
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]?.actor_user_id).toBe(winner.workerId);

    // (d) Exactly 1 accepted offer (winner) and 49 already_taken offers
    const { rows: offerStats } = await ownerPool.query(
      `SELECT status, count(*)::int AS cnt, array_agg(worker_id) AS workers
       FROM public.job_offers
       WHERE job_id = $1
       GROUP BY status`,
      [CR.raceJob]
    );
    const accepted = offerStats.find((s) => s.status === "accepted");
    const taken = offerStats.find((s) => s.status === "already_taken");
    expect(accepted?.cnt).toBe(1);
    expect(accepted?.workers).toContain(winner.workerId);
    expect(taken?.cnt).toBe(WORKER_COUNT - 1);

    // Same-winner retry returns the assigned job row idempotently
    const retryJob = await withActor(
      { userId: winner.workerId, role: "worker" },
      async (trx) => {
        const res = await sql<DB["jobs"]>`
          SELECT * FROM public.claim_job(${CR.raceJob}::uuid)
        `.execute(trx);
        return res.rows[0];
      },
      raceClient
    );
    expect(retryJob?.id).toBe(CR.raceJob);
    expect(retryJob?.status).toBe("assigned");
    expect(retryJob?.worker_id).toBe(winner.workerId);
  });

  it("advance_wave is idempotent within active wave and activates unrated workers in Wave 2+ (D-07)", async () => {
    const first = await withActor(
      { userId: CR.cust, role: "customer" },
      async (trx) => {
        const res = await sql<{ advance_wave: number }>`
          SELECT public.advance_wave(
            ${CR.waveJob}::uuid,
            ${JSON.stringify(DISPATCH_CONFIG)}::jsonb
          ) AS advance_wave
        `.execute(trx);
        return res.rows[0]?.advance_wave;
      },
      raceClient
    );
    expect(first).toBe(WORKER_COUNT);

    // Immediate repeat creates 0 additional offers
    const second = await withActor(
      { userId: CR.cust, role: "customer" },
      async (trx) => {
        const res = await sql<{ advance_wave: number }>`
          SELECT public.advance_wave(
            ${CR.waveJob}::uuid,
            ${JSON.stringify(DISPATCH_CONFIG)}::jsonb
          ) AS advance_wave
        `.execute(trx);
        return res.rows[0]?.advance_wave;
      },
      raceClient
    );
    expect(second).toBe(0);

    // Expire Wave 1 offers and run Wave 2 -> picks up CR.unratedW (rating_count = 0)
    await ownerPool.query(
      `UPDATE public.job_offers SET expires_at = now() - interval '1 second' WHERE job_id = $1`,
      [CR.waveJob]
    );

    const wave2 = await withActor(
      { userId: CR.cust, role: "customer" },
      async (trx) => {
        const res = await sql<{ advance_wave: number }>`
          SELECT public.advance_wave(
            ${CR.waveJob}::uuid,
            ${JSON.stringify(DISPATCH_CONFIG)}::jsonb
          ) AS advance_wave
        `.execute(trx);
        return res.rows[0]?.advance_wave;
      },
      raceClient
    );
    expect(wave2).toBe(1);

    const unratedOffers = await withActor(
      { userId: CR.unratedW, role: "worker" },
      async (trx) =>
        trx
          .selectFrom("job_offers")
          .select(["wave_number", "status"])
          .where("job_id", "=", CR.waveJob)
          .execute(),
      raceClient
    );
    expect(unratedOffers).toEqual([{ wave_number: 2, status: "sent" }]);
  });

  it("rejects expired offer with P0001 and worker who became unavailable with 42501", async () => {
    await expect(
      withActor(
        { userId: WORKER_IDS[0]!, role: "worker" },
        async (trx) => {
          await sql`SELECT * FROM public.claim_job(${CR.expOfferJob}::uuid)`.execute(
            trx
          );
        },
        raceClient
      )
    ).rejects.toThrow(/offer_expired/i);

    // Flip worker[1] offline after receiving offer on CR.ineligJob
    await ownerPool.query(
      `UPDATE public.worker_profiles SET is_available = false WHERE user_id = $1`,
      [WORKER_IDS[1]]
    );

    try {
      await expect(
        withActor(
          { userId: WORKER_IDS[1]!, role: "worker" },
          async (trx) => {
            await sql`SELECT * FROM public.claim_job(${CR.ineligJob}::uuid)`.execute(
              trx
            );
          },
          raceClient
        )
      ).rejects.toThrow(/forbidden/i);
    } finally {
      await ownerPool.query(
        `UPDATE public.worker_profiles SET is_available = true WHERE user_id = $1`,
        [WORKER_IDS[1]]
      );
    }
  });
});
