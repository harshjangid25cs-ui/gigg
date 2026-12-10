import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import pg from "pg";
import { assertLocalDbUrl } from "../../scripts/assert-local-db.mjs";
import { SESSION_COOKIE_NAME, signSessionToken } from "../../lib/auth";

const { Pool } = pg;

const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_OWNER_URL);

const E2E_SECRET =
  process.env.SESSION_SIGNING_SECRET ??
  "giggs-e2e-test-session-signing-secret-32-chars";

const IDS = {
  admin: "9a000000-0000-4000-8000-000000000001",
  cust: "9b000000-0000-4000-8000-000000000001",
  workerOrig: "9c000000-0000-4000-8000-000000000001",
  workerRework: "9d000000-0000-4000-8000-000000000001",
  skill: "9e000000-0000-4000-8000-000000000001",
  service: "9f000000-0000-4000-8000-000000000001",
  job: "90000000-0000-4000-8000-000000000001",
  payment: "91000000-0000-4000-8000-000000000001",
  claim: "92000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(`DELETE FROM public.payouts WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.warranty_claims WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.warranty_holds WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.payments WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.job_events WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.jobs WHERE id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [IDS.service]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [IDS.skill]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`, [
      [IDS.workerOrig, IDS.workerRework],
    ]);
    await client.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [
      [IDS.admin, IDS.cust, IDS.workerOrig, IDS.workerRework],
    ]);
  } finally {
    client.release();
  }
}

async function seedFixtures() {
  await cleanupFixtures();
  const client = await ownerPool.connect();
  try {
    await client.query(
      `INSERT INTO public.users (id, full_name, phone, role, onboarded_at) VALUES
         ($1, 'E2E Rework Admin', '+919900009901', 'super_admin', now()),
         ($2, 'E2E Rework Customer', '+919900009902', 'customer', now()),
         ($3, 'E2E Rework Original', '+919900009903', 'worker', now()),
         ($4, 'E2E Rework Assignee', '+919900009904', 'worker', now())`,
      [IDS.admin, IDS.cust, IDS.workerOrig, IDS.workerRework]
    );
    await client.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
       VALUES ($1, 'verified', true), ($2, 'verified', true)`,
      [IDS.workerOrig, IDS.workerRework]
    );
    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'e2e_rework_skill')`,
      [IDS.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'E2E Valve Rework Service', 'standard', 120.00, 600.00, true)`,
      [IDS.service, IDS.skill]
    );
    await client.query(
      `INSERT INTO public.jobs (
         id, box_code, customer_id, worker_id, service_id, status,
         service_address, location, base_price, completed_at, after_photo_path
       ) VALUES (
         $1, 'E2ERWK1', $2, $3, $4, 'rework_in_progress',
         'Malviya Nagar Sector 3 E2E',
         public.ST_SetSRID(public.ST_MakePoint(75.81, 26.85), 4326)::public.geography,
         600.00, now() - interval '2 hours',
         'jobs/90000000-0000-4000-8000-000000000001/after_photo/00000000-0000-0000-0000-000000000001.jpg'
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
       VALUES ($1, $2, 'Tap still dripping after seal change', 'approved', $3, $4)`,
      [IDS.claim, IDS.job, IDS.admin, IDS.workerRework]
    );
  } finally {
    client.release();
  }
}

function makeWorkerCookie(userId: string) {
  return {
    name: SESSION_COOKIE_NAME,
    value: signSessionToken(
      {
        userId,
        role: "worker",
        expSeconds: Math.floor(Date.now() / 1000) + 3600,
      },
      E2E_SECRET
    ),
    domain: "127.0.0.1",
    path: "/",
    httpOnly: true,
    sameSite: "Lax" as const,
  };
}

test.describe("Assigned Rework Worker Dashboard & Execution E2E", () => {
  test.beforeEach(async () => {
    await seedFixtures();
  });

  test.afterAll(async () => {
    await cleanupFixtures();
    await ownerPool.end();
  });

  test("assigned rework worker sees Rework Assigned badge on /worker and opens /worker/jobs/[id] without 404", async ({
    browser,
  }) => {
    const workerCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    await workerCtx.addCookies([makeWorkerCookie(IDS.workerRework)]);
    const page = await workerCtx.newPage();

    await page.goto("/worker");
    await expect(page.getByTestId("worker-rework-badge")).toBeVisible();
    await expect(page.getByText("E2E Valve Rework Service")).toBeVisible();

    await page.getByRole("link", { name: "Open job" }).click();
    await page.waitForURL(new RegExp(`/worker/jobs/${IDS.job}$`));

    await expect(page.getByTestId("worker-rework-card")).toBeVisible();
    await expect(page.getByTestId("worker-job-address")).toContainText(
      "Malviya Nagar Sector 3 E2E"
    );
    await expect(page.getByTestId("worker-rework-card")).toContainText(
      "Tap still dripping after seal change"
    );
    await expect(page.getByTestId("rework-after-photo-input")).toBeVisible();

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);

    await workerCtx.close();
  });
});
