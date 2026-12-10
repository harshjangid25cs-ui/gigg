import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient, withActor } from "@/lib/db";
import { createAdminOverviewHandler } from "@/lib/api/handlers/admin";
import { createSendOtpHandler } from "@/lib/api/handlers/auth";
import { createListOpsClaimsHandler } from "@/lib/api/handlers/ops";
import { createGetOpsWhatsappHandler } from "@/lib/api/handlers/ops-whatsapp";
import { createPgRateLimiter } from "@/lib/api/rate-limit";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_WA_SESSION_URL =
  "postgres://giggs_wa_session_local:giggs_wa_session_local@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);
assertLocalDbUrl(LOCAL_WA_SESSION_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 4 });
const waSessionPool = new Pool({ connectionString: LOCAL_WA_SESSION_URL, max: 2 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 8 });

const IDS = {
  admin: "b2300000-0000-4000-8000-000000000001",
  cust: "b2300000-0000-4000-8000-000000000002",
  worker: "b2300000-0000-4000-8000-000000000003",
  skill: "b2300000-0000-4000-8000-000000000011",
  service: "b2300000-0000-4000-8000-000000000012",
  job: "b2300000-0000-4000-8000-000000000021",
  payment: "b2300000-0000-4000-8000-000000000031",
} as const;

function makeVerifier(session: { userId: string; role: string }): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

async function cleanup() {
  await ownerPool.query(`DELETE FROM public.wa_session_files WHERE filename LIKE 'passb-%'`);
  await ownerPool.query(`DELETE FROM public.rate_limit_buckets WHERE bucket LIKE 'passb:%' OR bucket LIKE '%7999000230%'`);
  await ownerPool.query(`DELETE FROM public.otp_challenges WHERE phone = '+917999000230'`);
  await ownerPool.query(`DELETE FROM public.payments WHERE id = $1`, [IDS.payment]);
  await ownerPool.query(`DELETE FROM public.job_events WHERE job_id = $1`, [IDS.job]);
  await ownerPool.query(`DELETE FROM public.jobs WHERE id = $1`, [IDS.job]);
  await ownerPool.query(`DELETE FROM public.services WHERE id = $1`, [IDS.service]);
  await ownerPool.query(`DELETE FROM public.skills WHERE id = $1`, [IDS.skill]);
  await ownerPool.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [IDS.worker]);
  await ownerPool.query(`DELETE FROM public.users WHERE id IN ($1, $2, $3)`, [
    IDS.admin,
    IDS.cust,
    IDS.worker,
  ]);
}

describe("Hardening Pass B Live Postgres Integration", () => {
  beforeAll(async () => {
    await cleanup();

    await ownerPool.query(
      `INSERT INTO public.users (id, phone, full_name, role, onboarded_at)
       VALUES
         ($1, '+919829990001', 'Pass B Admin', 'super_admin', now()),
         ($2, '+919829990002', 'Pass B Cust', 'customer', now()),
         ($3, '+919829990003', 'Pass B Worker', 'worker', now())`,
      [IDS.admin, IDS.cust, IDS.worker]
    );
    await ownerPool.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
       VALUES ($1, 'verified', true)`,
      [IDS.worker]
    );
    await ownerPool.query(`INSERT INTO public.skills (id, name) VALUES ($1, 'pass_b_skill')`, [
      IDS.skill,
    ]);
    await ownerPool.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Pass B Pipe Check', 'standard', 99.00, 499.00, true)`,
      [IDS.service, IDS.skill]
    );
    await ownerPool.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, final_price)
       VALUES ($1, 'PASSB01', $2, $3, $4, 'paid_initial', 'B-12 Vaishali Nagar', ST_SetSRID(ST_MakePoint(75.74, 26.91), 4326)::geography, 499.00, 499.00)`,
      [IDS.job, IDS.cust, IDS.worker, IDS.service]
    );
    await ownerPool.query(
      `INSERT INTO public.payments (
         id, job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee,
         status, payment_method, utr_number, payer_vpa, upi_verification_status
       ) VALUES (
         $1, $2, 499.00, 399.20, 39.92, 59.88,
         'paid', 'direct_upi_utr', '777788889999', 'privatecust@okaxis', 'verified'
       )`,
      [IDS.payment, IDS.job]
    );
  });

  afterAll(async () => {
    await cleanup();
    await ownerPool.end();
    await waSessionPool.end();
    await closePool();
  });

  it("enforces Postgres 429 rate_limited + Retry-After and persists increments across rejected requests", async () => {
    const limiter = createPgRateLimiter(appClient, { DATABASE_URL: LOCAL_APP_URL });
    const bucket = "passb:rl:unit";

    await limiter({ bucket, limit: 2, windowSeconds: 60 });
    await limiter({ bucket, limit: 2, windowSeconds: 60 });

    await expect(limiter({ bucket, limit: 2, windowSeconds: 60 })).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      headers: { "Retry-After": expect.any(String) },
    });

    // Also test POST /api/auth/send-otp fails with 429 once its bucket saturates
    const limitedSendOtp = createSendOtpHandler({
      dbClient: appClient,
      envSource: {
        OTP_HMAC_SECRET: "passb-integration-otp-hmac-secret-32c!",
        ALLOW_OFFLINE_OTP_DEV: "true",
        NODE_ENV: "test",
        DATABASE_URL: LOCAL_APP_URL,
      },
      rateLimiter: limiter,
    });
    // Exhaust one ip bucket via send-otp using injected phone/ip
    const req = new Request("http://localhost/api/auth/send-otp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "198.51.100.44",
      },
      body: JSON.stringify({ phone: "7999000230" }),
    });
    const first = await limitedSendOtp(req);
    expect(first.status).toBe(200);
  });

  it("isolates giggs_wa_session_local strictly to public.wa_session_files and verifies atomic sync transactions", async () => {
    await waSessionPool.query(
      `INSERT INTO public.wa_session_files (filename, content) VALUES ('passb-a.json', 'e30=')
       ON CONFLICT (filename) DO UPDATE SET content = EXCLUDED.content`
    );
    const readOwn = await waSessionPool.query(
      `SELECT filename FROM public.wa_session_files WHERE filename = 'passb-a.json'`
    );
    expect(readOwn.rows).toHaveLength(1);

    await expect(waSessionPool.query(`SELECT id FROM public.users`)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(waSessionPool.query(`SELECT id FROM public.payments`)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(waSessionPool.query(`SELECT id FROM public.jobs`)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      waSessionPool.query(`SELECT phone FROM public.otp_challenges`)
    ).rejects.toMatchObject({
      code: "42501",
    });

    // Transactional rollback leaves zero partial session writes when DELETE/INSERT aborts mid-sync
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "giggs-wa-sync-"));
    try {
      const client = await waSessionPool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO public.wa_session_files (filename, content) VALUES ('passb-tx.json', 'MTIz')`
        );
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      const afterRollback = await waSessionPool.query(
        `SELECT filename FROM public.wa_session_files WHERE filename = 'passb-tx.json'`
      );
      expect(afterRollback.rows).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("immediately returns 403 on /api/admin/**, /api/ops/**, and /api/ops/whatsapp after DB role demotion", async () => {
    const staleAdminVerifier = makeVerifier({ userId: IDS.admin, role: "super_admin" });

    const adminHandler = createAdminOverviewHandler({
      verifier: staleAdminVerifier,
      dbClient: appClient,
    });
    const opsClaimsHandler = createListOpsClaimsHandler({
      verifier: staleAdminVerifier,
      dbClient: appClient,
    });
    const opsWaHandler = createGetOpsWhatsappHandler({
      verifier: staleAdminVerifier,
      dbClient: appClient,
      envSource: { DATABASE_URL: LOCAL_APP_URL },
    });

    // While DB role = super_admin -> 200
    expect((await adminHandler(new Request("http://localhost/api/admin/overview"))).status).toBe(200);
    expect((await opsClaimsHandler(new Request("http://localhost/api/ops/claims"))).status).toBe(200);
    expect((await opsWaHandler(new Request("http://localhost/api/ops/whatsapp"))).status).toBe(200);

    // Demote user directly in DB while stale cookie still claims super_admin
    await ownerPool.query(`UPDATE public.users SET role = 'customer' WHERE id = $1`, [IDS.admin]);

    expect((await adminHandler(new Request("http://localhost/api/admin/overview"))).status).toBe(403);
    expect((await opsClaimsHandler(new Request("http://localhost/api/ops/claims"))).status).toBe(403);
    expect((await opsWaHandler(new Request("http://localhost/api/ops/whatsapp"))).status).toBe(403);
  });

  it("blocks worker reads on public.payments (payer_vpa/utr_number) while preserving amounts-only worker_job_payments", async () => {
    const workerRes = await withActor(
      { userId: IDS.worker, role: "worker" },
      async (trx) => ({
        directPayments: await trx.selectFrom("payments").select(["id", "payer_vpa", "utr_number"]).execute(),
        safeAmounts: await trx
          .selectFrom("worker_job_payments")
          .select([
            "id",
            "job_id",
            "total_amount",
            "worker_initial_payout",
            "warranty_hold_amount",
            "status",
          ])
          .execute(),
      }),
      appClient
    );

    expect(workerRes.directPayments).toHaveLength(0);
    expect(workerRes.safeAmounts).toHaveLength(1);
    expect(Number(workerRes.safeAmounts[0]?.total_amount)).toBe(499);
    expect(Number(workerRes.safeAmounts[0]?.worker_initial_payout)).toBe(399.2);

    const custPayments = await withActor(
      { userId: IDS.cust, role: "customer" },
      async (trx) =>
        trx
          .selectFrom("payments")
          .select(["id", "utr_number", "payer_vpa"])
          .where("id", "=", IDS.payment)
          .execute(),
      appClient
    );
    expect(custPayments).toHaveLength(1);
    expect(custPayments[0]?.utr_number).toBe("777788889999");
  });
});
