import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import {
  createSignedCookieAuthVerifier,
  SESSION_COOKIE_NAME,
  signSessionToken,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import {
  createAdminMarkPayoutPaidHandler,
  createAdminOverviewHandler,
  createAdminSetUserRoleHandler,
  createAdminVerifyPayoutAccountHandler,
} from "@/lib/api/handlers/admin";
import { createGetMeHandler, createLogoutHandler } from "@/lib/api/handlers/auth";
import { createFileIncidentHandler } from "@/lib/api/handlers/incidents";
import { createPostJobMessageHandler } from "@/lib/api/handlers/messages";
import {
  createGetMyPayoutAccountsHandler,
  createUpsertMyPayoutAccountHandler,
} from "@/lib/api/handlers/payout-accounts";
import { createTickHandler } from "@/lib/api/handlers/tick";
import { createPgRateLimiter } from "@/lib/api/rate-limit";
import type { StorageGateway } from "@/lib/storage";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 4 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 8 });

const PASSC_ENV: Record<string, string | undefined> = {
  NODE_ENV: "test",
  DATABASE_URL: LOCAL_APP_URL,
  SESSION_SIGNING_SECRET: "pass-c-test-session-signing-secret-min-32-chars",
  CRON_SECRET: "pass-c-cron-secret-value-min-32-chars!!",
};

const IDS = {
  admin: "c3300000-0000-4000-8000-000000000001",
  cust: "c3300000-0000-4000-8000-000000000002",
  worker: "c3300000-0000-4000-8000-000000000003",
  socAdmin: "c3300000-0000-4000-8000-000000000004",
  tempAdmin: "c3300000-0000-4000-8000-000000000005",
  skill: "c3300000-0000-4000-8000-000000000011",
  service: "c3300000-0000-4000-8000-000000000012",
  staleJob: "c3300000-0000-4000-8000-000000000021",
  noShowJob: "c3300000-0000-4000-8000-000000000022",
  retentionPurgeJob: "c3300000-0000-4000-8000-000000000023",
  retentionOpenDisputeJob: "c3300000-0000-4000-8000-000000000024",
  activeMsgJob: "c3300000-0000-4000-8000-000000000025",
  payout: "c3300000-0000-4000-8000-000000000031",
  payment: "c3300000-0000-4000-8000-000000000032",
  dispute: "c3300000-0000-4000-8000-000000000033",
  incPurge: "c3300000-0000-4000-8000-000000000034",
  msgPurge: "c3300000-0000-4000-8000-000000000035",
} as const;

const PURGE_BEFORE_KEY = `jobs/${IDS.retentionPurgeJob}/before_photo/c3300000-0000-4000-8000-000000000091.jpg`;
const PURGE_AFTER_KEY = `jobs/${IDS.retentionPurgeJob}/after_photo/c3300000-0000-4000-8000-000000000092.jpg`;
const KEEP_BEFORE_KEY = `jobs/${IDS.retentionOpenDisputeJob}/before_photo/c3300000-0000-4000-8000-000000000093.jpg`;

function makeVerifier(session: {
  userId: string;
  role: string;
  tokenVersion?: number;
}): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

async function cleanup() {
  const jobIds = [
    IDS.staleJob,
    IDS.noShowJob,
    IDS.retentionPurgeJob,
    IDS.retentionOpenDisputeJob,
    IDS.activeMsgJob,
  ];
  const userIds = [IDS.admin, IDS.cust, IDS.worker, IDS.socAdmin, IDS.tempAdmin];

  await ownerPool.query(
    `DELETE FROM public.rate_limit_buckets WHERE bucket LIKE '%${IDS.cust}%' OR bucket LIKE '%${IDS.activeMsgJob}%' OR bucket = 'internal-tick:global'`
  );
  await ownerPool.query(
    `DELETE FROM public.ops_audit_logs WHERE actor_user_id = ANY($1::uuid[]) OR target_id = ANY($1::uuid[]) OR target_id = $2`,
    [userIds, IDS.payout]
  );
  await ownerPool.query(`DELETE FROM public.incidents WHERE job_id = ANY($1::uuid[]) OR reporter_id = ANY($2::uuid[])`, [
    jobIds,
    userIds,
  ]);
  await ownerPool.query(`DELETE FROM public.disputes WHERE job_id = ANY($1::uuid[])`, [jobIds]);
  await ownerPool.query(`DELETE FROM public.job_messages WHERE job_id = ANY($1::uuid[])`, [jobIds]);
  await ownerPool.query(`DELETE FROM public.payouts WHERE id = $1 OR job_id = ANY($2::uuid[])`, [
    IDS.payout,
    jobIds,
  ]);
  await ownerPool.query(`DELETE FROM public.payments WHERE id = $1 OR job_id = ANY($2::uuid[])`, [
    IDS.payment,
    jobIds,
  ]);
  await ownerPool.query(`DELETE FROM public.job_events WHERE job_id = ANY($1::uuid[])`, [jobIds]);
  await ownerPool.query(`DELETE FROM public.jobs WHERE id = ANY($1::uuid[])`, [jobIds]);
  await ownerPool.query(`DELETE FROM public.payout_accounts WHERE user_id = ANY($1::uuid[])`, [
    userIds,
  ]);
  await ownerPool.query(`DELETE FROM public.services WHERE id = $1`, [IDS.service]);
  await ownerPool.query(`DELETE FROM public.skills WHERE id = $1`, [IDS.skill]);
  await ownerPool.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [IDS.worker]);
  await ownerPool.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [userIds]);
}

describe("Hardening Pass C Live Postgres Integration", () => {
  beforeAll(async () => {
    await cleanup();

    await ownerPool.query(
      `INSERT INTO public.users (id, phone, full_name, role, onboarded_at)
       VALUES
         ($1, '+919828880001', 'Pass C SuperAdmin', 'super_admin', now()),
         ($2, '+919828880002', 'Pass C Customer', 'customer', now()),
         ($3, '+919828880003', 'Pass C Worker', 'worker', now()),
         ($4, '+919828880004', 'Pass C SocAdmin', 'society_admin', now()),
         ($5, '+919828880005', 'Pass C TempAdmin', 'super_admin', now())`,
      [IDS.admin, IDS.cust, IDS.worker, IDS.socAdmin, IDS.tempAdmin]
    );

    await ownerPool.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
       VALUES ($1, 'verified', true)`,
      [IDS.worker]
    );

    await ownerPool.query(`INSERT INTO public.skills (id, name) VALUES ($1, 'passc_plumber')`, [
      IDS.skill,
    ]);

    await ownerPool.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Pass C Pipe Repair', 'standard', 149.00, 499.00, true)`,
      [IDS.service, IDS.skill]
    );
  });

  afterAll(async () => {
    await cleanup();
    await ownerPool.end();
    await closePool();
  });

  it("supports worker & society_admin payout account onboarding, super_admin verification, audit log, and manual payout settlement", async () => {
    const custCreateRes = await createUpsertMyPayoutAccountHandler({
      verifier: makeVerifier({ userId: IDS.cust, role: "customer" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/payout-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_holder_name: "Customer Forbidden",
          upi_vpa: "cust@okaxis",
        }),
      })
    );
    expect(custCreateRes.status).toBe(403);

    const workerPostRes = await createUpsertMyPayoutAccountHandler({
      verifier: makeVerifier({ userId: IDS.worker, role: "worker" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/payout-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_holder_name: "Ramesh Worker",
          upi_vpa: "ramesh@okaxis",
          account_last4: "4321",
        }),
      })
    );
    expect(workerPostRes.status).toBe(201);
    const workerPostJson = (await workerPostRes.json()) as {
      account: { id: string; is_verified: boolean; upi_vpa: string };
    };
    expect(workerPostJson.account.is_verified).toBe(false);
    expect(workerPostJson.account.upi_vpa).toBe("ramesh@okaxis");
    expect("provider_fund_account_id" in workerPostJson.account).toBe(false);

    const socPostRes = await createUpsertMyPayoutAccountHandler({
      verifier: makeVerifier({ userId: IDS.socAdmin, role: "society_admin" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/payout-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_holder_name: "Society RWA",
          upi_vpa: "rwa@okicici",
        }),
      })
    );
    expect(socPostRes.status).toBe(201);

    const workerGetRes = await createGetMyPayoutAccountsHandler({
      verifier: makeVerifier({ userId: IDS.worker, role: "worker" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(new Request("http://localhost/api/payout-accounts"));
    expect(workerGetRes.status).toBe(200);
    const workerGetJson = (await workerGetRes.json()) as {
      accounts: Array<Record<string, unknown>>;
    };
    expect(workerGetJson.accounts.length).toBe(1);
    expect("provider_fund_account_id" in (workerGetJson.accounts[0] ?? {})).toBe(false);

    const verifyRes = await createAdminVerifyPayoutAccountHandler({
      verifier: makeVerifier({ userId: IDS.admin, role: "super_admin" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request(
        `http://localhost/api/admin/payout-accounts/${workerPostJson.account.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            is_verified: true,
            provider_fund_account_id: "fa_secret_ref_001",
          }),
        }
      ),
      { params: Promise.resolve({ id: workerPostJson.account.id }) }
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      payout_account: {
        is_verified: boolean;
        has_fund_account: boolean;
      };
    };
    expect(verifyJson.payout_account.is_verified).toBe(true);
    expect(verifyJson.payout_account.has_fund_account).toBe(true);
    expect("provider_fund_account_id" in verifyJson.payout_account).toBe(false);

    // Insert a queued payout & manually mark paid with UTR
    await ownerPool.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, location, service_address, status, base_price, final_price, created_at)
       VALUES ($1, 'PASSC-05', $2, $3, $4, ST_SetSRID(ST_MakePoint(75.7873, 26.9124), 4326)::geography, 'Flat 10', 'paid_initial', 499.00, 499.00, now())`,
      [IDS.activeMsgJob, IDS.cust, IDS.worker, IDS.service]
    );
    await ownerPool.query(
      `INSERT INTO public.payouts (id, job_id, recipient_user_id, payout_type, amount, idempotency_key, status)
       VALUES ($1, $2, $3, 'worker_initial', 399.20, 'passc-manual-payout-1', 'queued')`,
      [IDS.payout, IDS.activeMsgJob, IDS.worker]
    );

    const markPaidRes = await createAdminMarkPayoutPaidHandler({
      verifier: makeVerifier({ userId: IDS.admin, role: "super_admin" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request(`http://localhost/api/admin/payouts/${IDS.payout}/mark-paid`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ utr_number: "431299887766" }),
      }),
      { params: Promise.resolve({ id: IDS.payout }) }
    );
    expect(markPaidRes.status).toBe(200);
    const markPaidJson = (await markPaidRes.json()) as {
      payout: { status: string; provider_ref: string | null };
    };
    expect(markPaidJson.payout.status).toBe("paid");
    expect(markPaidJson.payout.provider_ref).toBe("manual_upi_431299887766");

    const auditRows = await ownerPool.query<{ action: string }>(
      `SELECT action FROM public.ops_audit_logs WHERE actor_user_id = $1 ORDER BY created_at DESC`,
      [IDS.admin]
    );
    const actions = auditRows.rows.map((r) => r.action);
    expect(actions).toContain("verify_payout_account");
    expect(actions).toContain("mark_payout_paid_manually");
  });

  it("immediately rejects signed session cookies after /api/auth/logout and admin role demotion", async () => {
    const cookieVerifier = createSignedCookieAuthVerifier(PASSC_ENV);
    const secret = PASSC_ENV.SESSION_SIGNING_SECRET!;
    const futureExp = Math.floor(Date.now() / 1000) + 3600;

    // 1. Worker logs out -> token_version bumps -> previously signed cookie returns 401
    const workerCookie = signSessionToken(
      { userId: IDS.worker, role: "worker", expSeconds: futureExp, tokenVersion: 1 },
      secret
    );

    const meBefore = await createGetMeHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/me", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${workerCookie}` },
      })
    );
    expect(meBefore.status).toBe(200);

    const logoutRes = await createLogoutHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/auth/logout", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${workerCookie}` },
      })
    );
    expect(logoutRes.status).toBe(200);

    const meAfterLogout = await createGetMeHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/me", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${workerCookie}` },
      })
    );
    expect(meAfterLogout.status).toBe(401);

    // 2. TempAdmin is demoted to customer -> stale super_admin cookie rejected immediately
    const tempAdminCookie = signSessionToken(
      { userId: IDS.tempAdmin, role: "super_admin", expSeconds: futureExp, tokenVersion: 1 },
      secret
    );

    const demoteRes = await createAdminSetUserRoleHandler({
      verifier: makeVerifier({ userId: IDS.admin, role: "super_admin" }),
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request(`http://localhost/api/admin/users/${IDS.tempAdmin}/role`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "customer" }),
      }),
      { params: Promise.resolve({ id: IDS.tempAdmin }) }
    );
    expect(demoteRes.status).toBe(200);

    const staleAdminOverviewRes = await createAdminOverviewHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
      envSource: PASSC_ENV,
    })(
      new Request("http://localhost/api/admin/overview", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tempAdminCookie}` },
      })
    );
    expect(staleAdminOverviewRes.status).toBe(401);
  });

  it("enforces Postgres 429 rate limits on POST /api/incidents and POST /api/jobs/[id]/messages", async () => {
    const pgLimiter = createPgRateLimiter(appClient, PASSC_ENV);

    const incHandler = createFileIncidentHandler({
      verifier: makeVerifier({ userId: IDS.cust, role: "customer" }),
      dbClient: appClient,
      rateLimiter: pgLimiter,
      envSource: PASSC_ENV,
      sendSosAlert: async () => {},
    });

    for (let i = 0; i < 10; i++) {
      const okRes = await incHandler(
        new Request("http://localhost/api/incidents", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            incident_type: "safety",
            description: `Incident ${i}`,
          }),
        })
      );
      expect(okRes.status).toBe(201);
    }

    const throttledIncRes = await incHandler(
      new Request("http://localhost/api/incidents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          incident_type: "safety",
          description: "Incident 11",
        }),
      })
    );
    expect(throttledIncRes.status).toBe(429);
    expect(throttledIncRes.headers.get("retry-after")).toBeTruthy();

    // Seed message bucket near limit and prove 61st fails 429
    const msgHandler = createPostJobMessageHandler({
      verifier: makeVerifier({ userId: IDS.cust, role: "customer" }),
      dbClient: appClient,
      rateLimiter: pgLimiter,
      envSource: PASSC_ENV,
    });
    const bucketKey = `job-messages:user:${IDS.cust}:${IDS.activeMsgJob}`;
    await ownerPool.query(
      `INSERT INTO public.rate_limit_buckets (bucket, window_started_at, hit_count)
       VALUES ($1, now(), 60)
       ON CONFLICT (bucket) DO UPDATE SET window_started_at = now(), hit_count = 60`,
      [bucketKey]
    );

    const throttledMsgRes = await msgHandler(
      new Request(`http://localhost/api/jobs/${IDS.activeMsgJob}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "Too many messages" }),
      }),
      { params: Promise.resolve({ id: IDS.activeMsgJob }) }
    );
    expect(throttledMsgRes.status).toBe(429);
  });

  it("executes expire_stale_jobs, process_worker_no_shows, and 90-day retention purge in POST /api/internal/tick while preserving open disputes", async () => {
    // 1. Stale open job (expires_at < now())
    await ownerPool.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, service_id, location, service_address, status, base_price, expires_at, created_at)
       VALUES ($1, 'PASSC-01', $2, $3, ST_SetSRID(ST_MakePoint(75.7873, 26.9124), 4326)::geography, 'Stale Flat', 'open', 499.00, now() - interval '10 minutes', now() - interval '4 hours')`,
      [IDS.staleJob, IDS.cust, IDS.service]
    );

    // 2. Worker no-show job (assigned past 3h, still before expires_at -> requeued to 'open')
    await ownerPool.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, location, service_address, status, base_price, claimed_at, expires_at, created_at)
       VALUES ($1, 'PASSC-02', $2, $3, $4, ST_SetSRID(ST_MakePoint(75.7873, 26.9124), 4326)::geography, 'NoShow Flat', 'assigned', 499.00, now() - interval '4 hours', now() + interval '2 hours', now() - interval '5 hours')`,
      [IDS.noShowJob, IDS.cust, IDS.worker, IDS.service]
    );

    // 3. Closed job past 90d eligible for purge (with photos, message, and incident GPS)
    await ownerPool.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, location, service_address, status, base_price, before_photo_path, after_photo_path, channel_closed_at, created_at)
       VALUES ($1, 'PASSC-03', $2, $3, $4, ST_SetSRID(ST_MakePoint(75.7873, 26.9124), 4326)::geography, 'Old Flat', 'closed', 499.00, $5, $6, now() - interval '95 days', now() - interval '100 days')`,
      [IDS.retentionPurgeJob, IDS.cust, IDS.worker, IDS.service, PURGE_BEFORE_KEY, PURGE_AFTER_KEY]
    );
    await ownerPool.query(
      `INSERT INTO public.job_messages (id, job_id, sender_id, body, created_at)
       VALUES ($1, $2, $3, 'Old sensitive chat', now() - interval '95 days')`,
      [IDS.msgPurge, IDS.retentionPurgeJob, IDS.cust]
    );
    await ownerPool.query(
      `INSERT INTO public.incidents (id, job_id, reporter_id, incident_type, description, location, status, resolved_at, created_at)
       VALUES ($1, $2, $3, 'safety', 'Old resolved incident', ST_SetSRID(ST_MakePoint(75.7873, 26.9124), 4326)::geography, 'resolved', now() - interval '94 days', now() - interval '95 days')`,
      [IDS.incPurge, IDS.retentionPurgeJob, IDS.cust]
    );

    // 4. Closed job past 90d WITH an open dispute -> MUST BE PRESERVED
    await ownerPool.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, location, service_address, status, base_price, before_photo_path, channel_closed_at, created_at)
       VALUES ($1, 'PASSC-04', $2, $3, $4, ST_SetSRID(ST_MakePoint(75.7873, 26.9124), 4326)::geography, 'Dispute Flat', 'closed', 499.00, $5, now() - interval '95 days', now() - interval '100 days')`,
      [IDS.retentionOpenDisputeJob, IDS.cust, IDS.worker, IDS.service, KEEP_BEFORE_KEY]
    );
    await ownerPool.query(
      `INSERT INTO public.disputes (id, job_id, opened_by, reason, status)
       VALUES ($1, $2, $3, 'Open dispute holds retention', 'open')`,
      [IDS.dispute, IDS.retentionOpenDisputeJob, IDS.cust]
    );

    const deleteSpy = vi.fn(async () => {});
    const stubStorage: StorageGateway = {
      presignPut: async () => "https://example.invalid/put",
      presignGet: async () => "https://example.invalid/get",
      headObject: async () => ({ exists: false }),
      deleteObject: deleteSpy,
    };

    const tickHandler = createTickHandler({
      dbClient: appClient,
      storage: stubStorage,
      envSource: PASSC_ENV,
      rateLimiter: async () => {},
    });

    const tickRes = await tickHandler(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: {
          authorization: `Bearer ${PASSC_ENV.CRON_SECRET}`,
        },
      })
    );
    expect(tickRes.status).toBe(200);
    const tickJson = (await tickRes.json()) as {
      steps: {
        expire_stale_jobs: { expired_count: number };
        process_worker_no_shows: { processed_count: number };
        retention_cleanup: { jobs_purged: number; objects_deleted: number };
      };
    };
    expect(tickJson.steps.expire_stale_jobs.expired_count).toBeGreaterThanOrEqual(1);
    expect(tickJson.steps.process_worker_no_shows.processed_count).toBeGreaterThanOrEqual(1);
    expect(tickJson.steps.retention_cleanup.jobs_purged).toBe(1);
    expect(tickJson.steps.retention_cleanup.objects_deleted).toBe(2);

    expect(deleteSpy).toHaveBeenCalledWith(PURGE_BEFORE_KEY);
    expect(deleteSpy).toHaveBeenCalledWith(PURGE_AFTER_KEY);
    expect(deleteSpy).not.toHaveBeenCalledWith(KEEP_BEFORE_KEY);

    const staleCheck = await ownerPool.query<{ status: string }>(
      `SELECT status FROM public.jobs WHERE id = $1`,
      [IDS.staleJob]
    );
    expect(staleCheck.rows[0]?.status).toBe("expired");

    const noShowCheck = await ownerPool.query<{ status: string; worker_id: string | null }>(
      `SELECT status, worker_id FROM public.jobs WHERE id = $1`,
      [IDS.noShowJob]
    );
    expect(noShowCheck.rows[0]?.status).toBe("open");
    expect(noShowCheck.rows[0]?.worker_id).toBeNull();

    const purgeJobCheck = await ownerPool.query<{
      before_photo_path: string | null;
      after_photo_path: string | null;
      retention_purged_at: Date | null;
    }>(
      `SELECT before_photo_path, after_photo_path, retention_purged_at FROM public.jobs WHERE id = $1`,
      [IDS.retentionPurgeJob]
    );
    expect(purgeJobCheck.rows[0]?.before_photo_path).toBeNull();
    expect(purgeJobCheck.rows[0]?.after_photo_path).toBeNull();
    expect(purgeJobCheck.rows[0]?.retention_purged_at).not.toBeNull();

    const msgCheck = await ownerPool.query(
      `SELECT id FROM public.job_messages WHERE job_id = $1`,
      [IDS.retentionPurgeJob]
    );
    expect(msgCheck.rows.length).toBe(0);

    const incCheck = await ownerPool.query<{ location: unknown }>(
      `SELECT location FROM public.incidents WHERE id = $1`,
      [IDS.incPurge]
    );
    expect(incCheck.rows[0]?.location).toBeNull();

    const keepJobCheck = await ownerPool.query<{
      before_photo_path: string | null;
      retention_purged_at: Date | null;
    }>(
      `SELECT before_photo_path, retention_purged_at FROM public.jobs WHERE id = $1`,
      [IDS.retentionOpenDisputeJob]
    );
    expect(keepJobCheck.rows[0]?.before_photo_path).toBe(KEEP_BEFORE_KEY);
    expect(keepJobCheck.rows[0]?.retention_purged_at).toBeNull();
  });
});
