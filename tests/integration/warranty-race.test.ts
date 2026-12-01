import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { SESSION_COOKIE_NAME, signSessionToken, type AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient, withSystem } from "@/lib/db";
import { warrantyHoldReleaseKey } from "@/lib/money";
import { createSignReadHandler } from "@/lib/api/handlers/files";
import { createTickHandler } from "@/lib/api/handlers/tick";
import { createFileWarrantyClaimHandler } from "@/lib/api/handlers/warranty";
import type { StorageGateway } from "@/lib/storage";
import { POST as prodClaimPOST } from "@/app/api/jobs/[id]/warranty-claims/route";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 8 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 16 });

const WRT = {
  custA: "a1410000-0000-4000-8000-000000000001",
  custB: "a1410000-0000-4000-8000-000000000002",
  workerA: "b1410000-0000-4000-8000-000000000001",
  workerAcct: "f1410000-0000-4000-8000-000000000001",
  skill: "d1410000-0000-4000-8000-000000000001",
  svc: "d1420000-0000-4000-8000-000000000001",
} as const;

const CRON_SECRET = "t14-warranty-cron-secret-value-16!";

function makeVerifier(session: { userId: string; role: string } | null): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function createFakeStorageGateway(): {
  gateway: StorageGateway;
  objects: Map<string, { contentType: string; contentLength: number }>;
} {
  const objects = new Map<string, { contentType: string; contentLength: number }>();
  const gateway: StorageGateway = {
    async presignPut({ objectKey }) {
      return `https://mock-r2.local/${objectKey}`;
    },
    async presignGet({ objectKey }) {
      return `https://mock-r2.local/${objectKey}?signed=1`;
    },
    async headObject(objectKey) {
      const entry = objects.get(objectKey);
      if (!entry) return { exists: false };
      return {
        exists: true,
        contentType: entry.contentType,
        contentLength: entry.contentLength,
      };
    },
    async deleteObject(objectKey) {
      objects.delete(objectKey);
    },
  };
  return { gateway, objects };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.payouts p USING public.jobs j WHERE p.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [WRT.custA, WRT.custB]
    );
    await client.query(
      `DELETE FROM public.warranty_claims wc USING public.jobs j WHERE wc.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [WRT.custA, WRT.custB]
    );
    await client.query(
      `DELETE FROM public.warranty_holds wh USING public.jobs j WHERE wh.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [WRT.custA, WRT.custB]
    );
    await client.query(
      `DELETE FROM public.payments py USING public.jobs j WHERE py.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [WRT.custA, WRT.custB]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [WRT.custA, WRT.custB]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id IN ($1, $2)`, [
      WRT.custA,
      WRT.custB,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [WRT.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [WRT.skill]);
    await client.query(`DELETE FROM public.payout_accounts WHERE id = $1`, [
      WRT.workerAcct,
    ]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      WRT.workerA,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2, $3)`, [
      WRT.custA,
      WRT.custB,
      WRT.workerA,
    ]);
  } finally {
    client.release();
  }
}

async function seedFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `INSERT INTO public.users (id, full_name, phone) VALUES
         ($1, 'T14 Race Cust A', '+917410000001'),
         ($2, 'T14 Race Cust B', '+917410000002'),
         ($3, 'T14 Race Worker A', '+917410000003')`,
      [WRT.custA, WRT.custB, WRT.workerA]
    );
    await client.query(
      `INSERT INTO public.worker_profiles
         (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
       VALUES
         ($1, 'verified', 'kyc_t14_race_wa', 4.90, 22, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
      [WRT.workerA]
    );
    await client.query(
      `INSERT INTO public.payout_accounts
         (id, user_id, account_type, upi_vpa, provider_fund_account_id, is_default, is_verified)
       VALUES
         ($1, $2, 'upi', 'worker.t14@upi', 'fa_t14_race_worker', true, true)`,
      [WRT.workerAcct, WRT.workerA]
    );
    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'plumbing_t14_race')`,
      [WRT.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Pipe Joint T14', 'standard', 120.00, 380.00, true)`,
      [WRT.svc, WRT.skill]
    );
  } finally {
    client.release();
  }
}

async function seedPaidJobWithHold(releaseOffsetSeconds: number): Promise<{
  jobId: string;
  paymentId: string;
}> {
  const jobId = crypto.randomUUID();
  const paymentId = crypto.randomUUID();
  const client = await ownerPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO public.jobs (
         id, box_code, customer_id, worker_id, service_id,
         status, service_address, location, base_price, after_photo_path,
         claimed_at, completed_at, warranty_expires_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         'paid_initial', '14 Indiranagar Race Ln', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
         500.00, $6, now() - interval '49 hours', now() - interval '48 hours',
         now() + ($7 * interval '1 second')
       )`,
      [
        jobId,
        `T14-${jobId.slice(0, 8)}`,
        WRT.custA,
        WRT.workerA,
        WRT.svc,
        `jobs/${jobId}/after_photo/${crypto.randomUUID()}.jpg`,
        releaseOffsetSeconds,
      ]
    );
    await client.query(
      `INSERT INTO public.payments (
         id, job_id, attempt_number, total_amount,
         worker_initial_payout, warranty_hold_amount, platform_gross_fee, status
       ) VALUES ($1, $2, 1, 500.00, 400.00, 40.00, 60.00, 'paid')`,
      [paymentId, jobId]
    );
    await client.query(
      `INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
       VALUES ($1, $2, 40.00, 'held', now() + ($3 * interval '1 second'))`,
      [jobId, paymentId, releaseOffsetSeconds]
    );
    await client.query("COMMIT");
    return { jobId, paymentId };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

describe("T14 Warranty Hold Release, Customer Claim & Concurrency Race Tests", () => {
  const { gateway: fakeStorage, objects: r2Objects } = createFakeStorageGateway();

  beforeAll(async () => {
    await cleanupFixtures();
    await seedFixtures();
  });

  afterAll(async () => {
    await cleanupFixtures();
    await closePool();
    await appClient.destroy();
    await ownerPool.end();
  });

  it("files customer claim with R2 photo verification, preserves hold as held, supports sign-read, and ignores subsequent release ticks", async () => {
    const { jobId } = await seedPaidJobWithHold(3600);
    const photoKey = `jobs/${jobId}/claim_photo/${crypto.randomUUID()}.jpg`;
    r2Objects.set(photoKey, { contentType: "image/jpeg", contentLength: 2048 });

    // Other customer denied (403)
    const otherCustClaim = createFileWarrantyClaimHandler({
      verifier: makeVerifier({ userId: WRT.custB, role: "customer" }),
      dbClient: appClient,
      storage: fakeStorage,
    });
    const rOther = await otherCustClaim(
      new Request(`http://localhost/api/jobs/${jobId}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Wrong owner" }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(rOther.status).toBe(403);

    const custClaim = createFileWarrantyClaimHandler({
      verifier: makeVerifier({ userId: WRT.custA, role: "customer" }),
      dbClient: appClient,
      storage: fakeStorage,
    });
    const rOk = await custClaim(
      new Request(`http://localhost/api/jobs/${jobId}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Leak resumed beneath sink",
          claim_photo_path: photoKey,
        }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(rOk.status).toBe(201);
    const body = (await rOk.json()) as { claim_id: string };
    expect(body.claim_id).toMatch(/^[0-9a-f-]{36}$/);

    // sign-read allows customer & assigned worker, hides from outsider custB (404)
    for (const actor of [
      { userId: WRT.custA, role: "customer" },
      { userId: WRT.workerA, role: "worker" },
    ]) {
      const signHandler = createSignReadHandler({
        verifier: makeVerifier(actor),
        dbClient: appClient,
        storage: fakeStorage,
      });
      const signRes = await signHandler(
        new Request("http://localhost/api/files/sign-read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ object_key: photoKey }),
        })
      );
      expect(signRes.status).toBe(200);
    }
    const signDenied = await createSignReadHandler({
      verifier: makeVerifier({ userId: WRT.custB, role: "customer" }),
      dbClient: appClient,
      storage: fakeStorage,
    })(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ object_key: photoKey }),
      })
    );
    expect(signDenied.status).toBe(404);

    // Even if release_at becomes past, tick MUST NOT release a claimed job
    await ownerPool.query(
      `UPDATE public.warranty_holds SET release_at = now() - interval '1 minute' WHERE job_id = $1`,
      [jobId]
    );
    const tickRes = await createTickHandler({
      dbClient: appClient,
      envSource: { CRON_SECRET },
    })(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      })
    );
    expect(tickRes.status).toBe(200);
    const tickJson = (await tickRes.json()) as {
      steps: { release_warranty_hold: { released_count: number } };
    };
    expect(tickJson.steps.release_warranty_hold.released_count).toBe(0);

    const holdAfter = await ownerPool.query(
      `SELECT status FROM public.warranty_holds WHERE job_id = $1`,
      [jobId]
    );
    expect(holdAfter.rows[0].status).toBe("held");
  });

  it("Guardrail 3(1): concurrent Promise.all customer warranty-claims -> strictly 1 wins (201), others return 409", async () => {
    const { jobId } = await seedPaidJobWithHold(3600);
    const custClaim = createFileWarrantyClaimHandler({
      verifier: makeVerifier({ userId: WRT.custA, role: "customer" }),
      dbClient: appClient,
      storage: fakeStorage,
    });

    const responses = await Promise.all([
      custClaim(
        new Request(`http://localhost/api/jobs/${jobId}/warranty-claims`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Concurrent claim attempt 1" }),
        }),
        { params: Promise.resolve({ id: jobId }) }
      ),
      custClaim(
        new Request(`http://localhost/api/jobs/${jobId}/warranty-claims`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Concurrent claim attempt 2" }),
        }),
        { params: Promise.resolve({ id: jobId }) }
      ),
      custClaim(
        new Request(`http://localhost/api/jobs/${jobId}/warranty-claims`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Concurrent claim attempt 3" }),
        }),
        { params: Promise.resolve({ id: jobId }) }
      ),
    ]);

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);

    const claimsCount = await ownerPool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.warranty_claims WHERE job_id = $1`,
      [jobId]
    );
    expect(claimsCount.rows[0].cnt).toBe(1);

    const eventsCount = await ownerPool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.job_events WHERE job_id = $1 AND to_status = 'warranty_claim_under_review'`,
      [jobId]
    );
    expect(eventsCount.rows[0].cnt).toBe(1);
  });

  it("Guardrail 3(2): concurrent Promise.all /api/internal/tick on a due hold -> strictly 1 release, 1 closed job + channel_closed_at, and 1 queued/dispatched payout", async () => {
    const { jobId, paymentId } = await seedPaidJobWithHold(-120);
    const tickHandler = createTickHandler({
      dbClient: appClient,
      envSource: { CRON_SECRET },
    });

    const makeTick = () =>
      tickHandler(
        new Request("http://localhost/api/internal/tick", {
          method: "POST",
          headers: { authorization: `Bearer ${CRON_SECRET}` },
        })
      );

    const [r1, r2, r3] = await Promise.all([makeTick(), makeTick(), makeTick()]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);

    const j1 = (await r1.json()) as {
      steps: { release_warranty_hold: { released_count: number } };
    };
    const j2 = (await r2.json()) as {
      steps: { release_warranty_hold: { released_count: number } };
    };
    const j3 = (await r3.json()) as {
      steps: { release_warranty_hold: { released_count: number } };
    };

    const totalReleased =
      j1.steps.release_warranty_hold.released_count +
      j2.steps.release_warranty_hold.released_count +
      j3.steps.release_warranty_hold.released_count;
    expect(totalReleased).toBe(1);

    const jobRow = await ownerPool.query(
      `SELECT status, channel_closed_at FROM public.jobs WHERE id = $1`,
      [jobId]
    );
    expect(jobRow.rows[0].status).toBe("closed");
    expect(jobRow.rows[0].channel_closed_at).not.toBeNull();

    const holdRow = await ownerPool.query(
      `SELECT status, settled_at FROM public.warranty_holds WHERE job_id = $1`,
      [jobId]
    );
    expect(holdRow.rows[0].status).toBe("released_to_worker");
    expect(holdRow.rows[0].settled_at).not.toBeNull();

    const payouts = await ownerPool.query(
      `SELECT idempotency_key, amount::text, status FROM public.payouts WHERE job_id = $1`,
      [jobId]
    );
    expect(payouts.rows).toHaveLength(1);
    expect(payouts.rows[0]).toMatchObject({
      idempotency_key: warrantyHoldReleaseKey(paymentId),
      amount: "40.00",
      status: "processing", // dispatched cleanly in the same tick!
    });

    const eventsCount = await ownerPool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.job_events WHERE job_id = $1 AND to_status = 'closed'`,
      [jobId]
    );
    expect(eventsCount.rows[0].cnt).toBe(1);
  });

  it("Guardrail 3(3): lock-contention race proves claim vs release mutual exclusion in both orderings", async () => {
    // --- Ordering (a): Claim holds jobs FOR UPDATE across boundary while release contends on lock ---
    // Seed job A just inside window (+60s) AND an unrelated due job B (-60s) for SKIP LOCKED batch proof
    const { jobId: contestedJobId } = await seedPaidJobWithHold(60);
    const { jobId: unrelatedDueJobId } = await seedPaidJobWithHold(-60);

    let claimTxDone = false;
    let signalClaimHoldingLock!: () => void;
    const claimHoldingLock = new Promise<void>((resolve) => {
      signalClaimHoldingLock = resolve;
    });
    let signalReleaseContentionStarted!: () => void;
    const releaseContentionStarted = new Promise<void>((resolve) => {
      signalReleaseContentionStarted = resolve;
    });

    // Tx 1 (Customer): Acquires jobs FOR UPDATE and files claim cleanly
    const claimPromise = appClient.pool.connect().then(async (conn) => {
      try {
        await conn.query("BEGIN");
        await conn.query(
          `SELECT pg_catalog.set_config('app.user_id', $1, true), pg_catalog.set_config('app.role', 'customer', true)`,
          [WRT.custA]
        );
        await conn.query(
          `SELECT public.file_warranty_claim($1::uuid, 'Contention test: filed just before cutoff', NULL)`,
          [contestedJobId]
        );
        signalClaimHoldingLock();
        await releaseContentionStarted;
        // Brief pause so contending single-job release hits the row lock before commit
        await new Promise((r) => setTimeout(r, 80));
        await conn.query("COMMIT");
        claimTxDone = true;
      } finally {
        conn.release();
      }
    });

    await claimHoldingLock;

    // While Claim Tx holds jobs FOR UPDATE:
    // 1) Batch tick uses SKIP LOCKED -> does NOT block on contestedJobId and still releases unrelatedDueJobId!
    const batchTickWhileLockedRes = await createTickHandler({
      dbClient: appClient,
      envSource: { CRON_SECRET },
    })(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      })
    );
    expect(batchTickWhileLockedRes.status).toBe(200);
    const batchTickJson = (await batchTickWhileLockedRes.json()) as {
      steps: { release_warranty_hold: { released_count: number } };
    };
    expect(batchTickJson.steps.release_warranty_hold.released_count).toBe(1);

    // 2) Single-job release contends directly on contestedJobId jobs FOR UPDATE
    // Simulate clock crossing release_at externally via ownerPool on the hold won't block claim since claim already inserted warranty_claims!
    let releaseSawClaimCommitted = false;
    const singleReleasePromise = withSystem(async (trx) => {
      signalReleaseContentionStarted();
      const res = await sql<{ released_count: number }>`
        SELECT released_count FROM public.release_warranty_hold(${contestedJobId}::uuid)
      `.execute(trx);
      releaseSawClaimCommitted = claimTxDone;
      return res.rows[0]?.released_count ?? 0;
    }, appClient);

    const [, releasedFromContention] = await Promise.all([
      claimPromise,
      singleReleasePromise,
    ]);
    expect(releaseSawClaimCommitted).toBe(true);
    expect(releasedFromContention).toBe(0);

    const contestedState = await ownerPool.query(
      `SELECT j.status AS job_status, wh.status AS hold_status,
              (SELECT COUNT(*)::int FROM public.warranty_claims wc WHERE wc.job_id = j.id) AS claim_count,
              (SELECT COUNT(*)::int FROM public.payouts p WHERE p.job_id = j.id AND p.payout_type = 'warranty_hold_release') AS payout_count
         FROM public.jobs j
         JOIN public.warranty_holds wh ON wh.job_id = j.id
        WHERE j.id = $1`,
      [contestedJobId]
    );
    expect(contestedState.rows[0]).toEqual({
      job_status: "warranty_claim_under_review",
      hold_status: "held",
      claim_count: 1,
      payout_count: 0,
    });

    // Clean confirm unrelatedDueJobId did release smoothly
    const unrelatedState = await ownerPool.query(
      `SELECT status FROM public.jobs WHERE id = $1`,
      [unrelatedDueJobId]
    );
    expect(unrelatedState.rows[0].status).toBe("closed");

    // --- Ordering (b): Release wins first at release_at -> late claim returns 409 conflict with 0 claims ---
    const { jobId: releaseFirstJobId, paymentId: releaseFirstPayId } =
      await seedPaidJobWithHold(-10);

    const winTick = await createTickHandler({
      dbClient: appClient,
      envSource: { CRON_SECRET },
    })(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      })
    );
    expect(winTick.status).toBe(200);

    // Late customer claim via production route export + signed cookie returns 409 conflict
    const savedSessionSecret = process.env.SESSION_SIGNING_SECRET;
    process.env.SESSION_SIGNING_SECRET = "t14-session-signing-secret-32chars!";
    try {
      const token = signSessionToken(
        {
          userId: WRT.custA,
          role: "customer",
          expSeconds: Math.floor(Date.now() / 1000) + 300,
        },
        process.env.SESSION_SIGNING_SECRET
      );
      const lateClaimRes = await prodClaimPOST(
        new Request(`http://localhost/api/jobs/${releaseFirstJobId}/warranty-claims`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            cookie: `${SESSION_COOKIE_NAME}=${token}`,
          },
          body: JSON.stringify({ reason: "Late claim after hold release" }),
        }),
        { params: Promise.resolve({ id: releaseFirstJobId }) }
      );
      expect(lateClaimRes.status).toBe(409);
    } finally {
      if (savedSessionSecret === undefined) {
        delete process.env.SESSION_SIGNING_SECRET;
      } else {
        process.env.SESSION_SIGNING_SECRET = savedSessionSecret;
      }
    }

    const releasedFirstVerify = await ownerPool.query(
      `SELECT j.status AS job_status, wh.status AS hold_status,
              (SELECT COUNT(*)::int FROM public.warranty_claims wc WHERE wc.job_id = j.id) AS claim_count,
              (SELECT COUNT(*)::int FROM public.payouts p WHERE p.job_id = j.id AND p.idempotency_key = $2) AS payout_count
         FROM public.jobs j
         JOIN public.warranty_holds wh ON wh.job_id = j.id
        WHERE j.id = $1`,
      [releaseFirstJobId, warrantyHoldReleaseKey(releaseFirstPayId)]
    );
    expect(releasedFirstVerify.rows[0]).toEqual({
      job_status: "closed",
      hold_status: "released_to_worker",
      claim_count: 0,
      payout_count: 1,
    });
  });
});
