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
  cust: "8a000000-0000-4000-8000-000000000001",
  worker: "8b000000-0000-4000-8000-000000000001",
  admin: "8c000000-0000-4000-8000-000000000001",
  skill: "8d000000-0000-4000-8000-000000000001",
  service: "8e000000-0000-4000-8000-000000000001",
  job: "8f000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

async function resetUpiDefaults() {
  const client = await ownerPool.connect();
  try {
    await client.query(`
      UPDATE public.platform_settings
         SET merchant_upi_vpa = 'giggs@okaxis',
             merchant_payee_name = 'Giggs Home Services',
             active_payment_gateway = 'auto',
             upi_auto_confirm = false,
             upi_adjustment_bps = 0
       WHERE id = 1
    `);
  } finally {
    client.release();
  }
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await resetUpiDefaults();
    await client.query(`DELETE FROM public.payouts WHERE job_id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.warranty_holds WHERE job_id = $1`, [
      IDS.job,
    ]);
    await client.query(`DELETE FROM public.payments WHERE job_id = $1`, [
      IDS.job,
    ]);
    await client.query(`DELETE FROM public.job_events WHERE job_id = $1`, [
      IDS.job,
    ]);
    await client.query(`DELETE FROM public.jobs WHERE id = $1`, [IDS.job]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      IDS.service,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [IDS.skill]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      IDS.worker,
    ]);
    await client.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [
      [IDS.cust, IDS.worker, IDS.admin],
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
         ($1, 'E2E UPI Customer', '+919900008801', 'customer', now()),
         ($2, 'E2E UPI Worker', '+919900008802', 'worker', now()),
         ($3, 'E2E UPI Admin', '+919900008803', 'super_admin', now())`,
      [IDS.cust, IDS.worker, IDS.admin]
    );
    await client.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
       VALUES ($1, 'verified', true)`,
      [IDS.worker]
    );
    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'e2e_upi_skill')`,
      [IDS.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'E2E Plumbing Check', 'standard', 150.00, 600.00, true)`,
      [IDS.service, IDS.skill]
    );
    await client.query(
      `INSERT INTO public.jobs (
         id, box_code, customer_id, worker_id, service_id, status,
         service_address, location, base_price, completed_at, after_photo_path
       ) VALUES (
         $1, 'E2EUPI1', $2, $3, $4, 'work_completed',
         'Malviya Nagar E2E',
         public.ST_SetSRID(public.ST_MakePoint(75.81, 26.85), 4326)::public.geography,
         600.00, now(),
         'jobs/8f000000-0000-4000-8000-000000000001/after_photo/00000000-0000-0000-0000-000000000001.jpg'
       )`,
      [IDS.job, IDS.cust, IDS.worker, IDS.service]
    );
  } finally {
    client.release();
  }
}

function makeCookie(userId: string, role: "customer" | "super_admin") {
  return {
    name: SESSION_COOKIE_NAME,
    value: signSessionToken(
      {
        userId,
        role,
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

test.describe("Direct UPI Admin Config, QR Price Override & Customer Checkout E2E", () => {
  test.beforeEach(async () => {
    await seedFixtures();
  });

  test.afterAll(async () => {
    await cleanupFixtures();
    await ownerPool.end();
  });

  test("admin updates UPI VPA & job QR price, customer pays via UPI QR & UTR, admin verifies UTR", async ({
    browser,
  }) => {
    const adminCtx = await browser.newContext();
    await adminCtx.addCookies([makeCookie(IDS.admin, "super_admin")]);
    const adminPage = await adminCtx.newPage();

    await adminPage.goto("/admin");
    await adminPage.getByRole("tab", { name: "UPI & QR Pricing" }).click();

    await expect(adminPage.getByTestId("admin-merchant-upi-vpa")).toBeVisible();
    await adminPage
      .getByTestId("admin-merchant-upi-vpa")
      .fill("harsh.giggs@okicici");
    await adminPage
      .getByTestId("admin-merchant-payee-name")
      .fill("Giggs Direct Care");
    await adminPage
      .getByTestId("admin-payment-gateway")
      .selectOption("direct_upi_utr");
    await adminPage.getByTestId("admin-upi-adj-bps").fill("-500");
    await adminPage.getByTestId("admin-save-upi-settings").click();

    await expect(
      adminPage.getByText(/Saved UPI settings \(harsh\.giggs@okicici/i)
    ).toBeVisible();

    // Admin overrides E2EUPI1 job QR price to ₹1000 (-5% = ₹950 on QR)
    const jobRow = adminPage.getByTestId(`admin-job-price-row-${IDS.job}`);
    await expect(jobRow).toBeVisible();
    await jobRow.getByLabel("Custom price for E2EUPI1").fill("1000");
    await jobRow.getByRole("button", { name: "Set QR Price" }).click();
    await expect(
      adminPage.getByText(/Updated job QR price to ₹1,000/i)
    ).toBeVisible();

    const adminAxe = await new AxeBuilder({ page: adminPage }).analyze();
    expect(adminAxe.violations).toEqual([]);

    // Customer opens /jobs/[id] and sees updated VPA + ₹950 discounted QR
    const custCtx = await browser.newContext();
    await custCtx.addCookies([makeCookie(IDS.cust, "customer")]);
    const custPage = await custCtx.newPage();

    await custPage.goto(`/jobs/${IDS.job}`);
    await expect(custPage.getByTestId("customer-payment-card")).toBeVisible();
    await expect(
      custPage.getByTestId("customer-merchant-upi-vpa")
    ).toHaveText("harsh.giggs@okicici");

    await custPage.getByTestId("generate-upi-qr-btn").click();
    await expect(custPage.getByTestId("upi-qr-image")).toBeVisible();
    await expect(custPage.getByTestId("upi-deep-link")).toHaveAttribute(
      "href",
      /pa=harsh\.giggs%40okicici.*am=950\.00/
    );

    const custAxe = await new AxeBuilder({ page: custPage }).analyze();
    expect(custAxe.violations).toEqual([]);

    await custPage.getByTestId("upi-utr-input").fill("876543210987");
    await custPage.getByTestId("upi-payer-vpa-input").fill("cust@ybl");
    await custPage.getByTestId("submit-upi-utr-btn").click();

    await expect(
      custPage.getByTestId("customer-upi-pending-card")
    ).toBeVisible();
    await expect(
      custPage.getByTestId("customer-upi-pending-card")
    ).toContainText("876543210987");

    // Admin refreshes and verifies the submitted UTR in the queue
    await adminPage.reload();
    await adminPage.getByRole("tab", { name: "UPI & QR Pricing" }).click();
    await expect(adminPage.getByText("876543210987")).toBeVisible();
    await adminPage.getByRole("button", { name: "Verify UTR" }).click();
    await expect(
      adminPage.getByText(/UPI payment marked verified/i)
    ).toBeVisible();

    await custPage.reload();
    await expect(
      custPage.getByTestId("customer-upi-receipt-card")
    ).toBeVisible();
    await expect(
      custPage.getByTestId("customer-upi-receipt-card")
    ).toContainText("Verified by Admin");

    await adminCtx.close();
    await custCtx.close();
  });
});
