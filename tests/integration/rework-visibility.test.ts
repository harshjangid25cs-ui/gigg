import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { createDbClient } from "@/lib/db";
import {
  createGetJobHandler,
  createGetMyJobsHandler,
  createPostJobHandler,
} from "@/lib/api/handlers/jobs";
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
const appClient = createDbClient(LOCAL_APP_URL, { max: 4 });

const IDS = {
  admin: "f1100000-0000-4000-8000-000000000001",
  cust: "f1100000-0000-4000-8000-000000000002",
  workerOrig: "f1100000-0000-4000-8000-000000000003",
  workerRework: "f1100000-0000-4000-8000-000000000004",
  workerOther: "f1100000-0000-4000-8000-000000000005",
  skill: "f1100000-0000-4000-8000-000000000006",
  service: "f1100000-0000-4000-8000-000000000007",
  job: "f1100000-0000-4000-8000-000000000008",
  payment: "f1100000-0000-4000-8000-000000000009",
  claim: "f1100000-0000-4000-8000-000000000010",
} as const;

function makeVerifier(session: { userId: string; role: string }): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(`DELETE FROM public.payouts WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.warranty_claims WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.warranty_holds WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.payments WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.job_events WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.jobs WHERE id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = ANY($1::uuid[])`, [
      [IDS.workerOrig, IDS.workerRework, IDS.workerOther],
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [IDS.service]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [IDS.skill]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`, [
      [IDS.workerOrig, IDS.workerRework, IDS.workerOther],
    ]);
    await client.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [
      [IDS.admin, IDS.cust, IDS.workerOrig, IDS.workerRework, IDS.workerOther],
    ]);
  } finally {
    client.release();
  }
}

describe("Pass A Rework Worker Visibility & Pre-Creation Guard Integration", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query(
        `INSERT INTO public.users (id, phone, full_name, role, onboarded_at)
         VALUES
           ($1, '+919829091001', 'Rework Int Admin', 'super_admin', now()),
           ($2, '+919829091002', 'Rework Int Cust', 'customer', now()),
           ($3, '+919829091003', 'Rework Int Orig', 'worker', now()),
           ($4, '+919829091004', 'Rework Int Assigned', 'worker', now()),
           ($5, '+919829091005', 'Rework Int Other', 'worker', now())`,
        [IDS.admin, IDS.cust, IDS.workerOrig, IDS.workerRework, IDS.workerOther]
      );
      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
         VALUES ($1, 'verified', true), ($2, 'verified', true), ($3, 'verified', true)`,
        [IDS.workerOrig, IDS.workerRework, IDS.workerOther]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'rework_int_skill')`,
        [IDS.skill]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level)
         VALUES ($1, $4, 'standard'), ($2, $4, 'standard'), ($3, $4, 'standard')`,
        [IDS.workerOrig, IDS.workerRework, IDS.workerOther, IDS.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'Rework Pipe Repair', 'standard', 120.00, 600.00, true)`,
        [IDS.service, IDS.skill]
      );
      await client.query(
        `INSERT INTO public.jobs (
           id, box_code, customer_id, worker_id, service_id, status,
           service_address, location, base_price, completed_at, after_photo_path
         ) VALUES (
           $1, 'RWKINT1', $2, $3, $4, 'rework_in_progress',
           'B-77 Tonk Road',
           public.ST_SetSRID(public.ST_MakePoint(75.81, 26.85), 4326)::public.geography,
           600.00, now() - interval '2 hours',
           'jobs/f1100000-0000-4000-8000-000000000008/after_photo/00000000-0000-0000-0000-000000000001.jpg'
         )`,
        [IDS.job, IDS.cust, IDS.workerOrig, IDS.service]
      );
      await client.query(
        `INSERT INTO public.payments (
           id, job_id, attempt_number, total_amount, worker_share_bps, warranty_hold_bps, platform_fee_bps,
           worker_initial_payout, warranty_hold_amount, platform_gross_fee, society_admin_commission,
           payment_method, status
         ) VALUES (
           $1, $2, 1, 600.00, 8000, 800, 1200,
           480.00, 48.00, 72.00, 0.00,
           'razorpay', 'paid'
         )`,
        [IDS.payment, IDS.job]
      );
      await client.query(
        `INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
         VALUES ($1, $2, 48.00, 'forfeited_for_rework', now() + interval '46 hours')`,
        [IDS.job, IDS.payment]
      );
      await client.query(
        `INSERT INTO public.warranty_claims (id, job_id, reason, status, reviewed_by, rework_worker_id)
         VALUES ($1, $2, 'Joint still dripping under sink', 'approved', $3, $4)`,
        [IDS.claim, IDS.job, IDS.admin, IDS.workerRework]
      );
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await cleanupFixtures();
    await ownerPool.end();
    await appClient.destroy();
  });

  it("allows assigned rework worker to list and fetch the job while denying unrelated workers", async () => {
    const getMyJobs = createGetMyJobsHandler({
      verifier: makeVerifier({ userId: IDS.workerRework, role: "worker" }),
      dbClient: appClient,
    });
    const listRes = await getMyJobs(new Request("http://localhost/api/me/jobs"));
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as Array<{
      id: string;
      status: string;
      is_rework_assignment?: boolean;
    }>;
    const reworkRow = listJson.find((j) => j.id === IDS.job);
    expect(reworkRow).toBeDefined();
    expect(reworkRow?.status).toBe("rework_in_progress");
    expect(reworkRow?.is_rework_assignment).toBe(true);

    const getReworkJob = createGetJobHandler({
      verifier: makeVerifier({ userId: IDS.workerRework, role: "worker" }),
      dbClient: appClient,
    });
    const detailRes = await getReworkJob(
      new Request(`http://localhost/api/jobs/${IDS.job}`),
      { params: Promise.resolve({ id: IDS.job }) }
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      id: string;
      status: string;
      service_address: string | null;
      arrival_otp?: string | null;
      latest_payment?: unknown;
      warranty_claim?: { reason?: string } | null;
      is_rework_assignment?: boolean;
    };
    expect(detailJson.id).toBe(IDS.job);
    expect(detailJson.status).toBe("rework_in_progress");
    expect(detailJson.service_address).toBe("B-77 Tonk Road");
    expect(detailJson.is_rework_assignment).toBe(true);
    expect(detailJson.warranty_claim?.reason).toBe("Joint still dripping under sink");
    expect(detailJson.arrival_otp).toBeUndefined();
    expect(detailJson.latest_payment).toBeUndefined();

    const getOtherJob = createGetJobHandler({
      verifier: makeVerifier({ userId: IDS.workerOther, role: "worker" }),
      dbClient: appClient,
    });
    const deniedRes = await getOtherJob(
      new Request(`http://localhost/api/jobs/${IDS.job}`),
      { params: Promise.resolve({ id: IDS.job }) }
    );
    expect(deniedRes.status).toBe(404);
  });

  it("rejects pre-creation before_photo_path before calling storage headObject", async () => {
    let headCalled = false;
    const spyStorage: StorageGateway = {
      async presignPut() {
        return "https://example.invalid/put";
      },
      async presignGet() {
        return "https://example.invalid/get";
      },
      async headObject() {
        headCalled = true;
        return { exists: true, contentType: "image/jpeg", contentLength: 100 };
      },
      async deleteObject() {},
    };

    const postJob = createPostJobHandler({
      verifier: makeVerifier({ userId: IDS.cust, role: "customer" }),
      dbClient: appClient,
      storage: spyStorage,
    });
    const res = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: IDS.service,
          location: { lat: 26.85, lng: 75.81 },
          service_address: "Test Addr",
          before_photo_path:
            "jobs/00000000-0000-0000-0000-000000000000/before_photo/00000000-0000-0000-0000-000000000001.jpg",
        }),
      })
    );
    expect(res.status).toBe(422);
    expect(headCalled).toBe(false);
  });
});
