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

const E2E_D = {
  cust: "4a000000-0000-4000-8000-000000000001",
  worker: "4b000000-0000-4000-8000-000000000001",
  admin: "4c000000-0000-4000-8000-000000000001",
  society: "4e000000-0000-4000-8000-000000000001",
  flat: "4e100000-0000-4000-8000-000000000001",
  skill: "4d000000-0000-4000-8000-000000000001",
  service: "4d100000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

async function cleanupE2EDriveFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [E2E_D.cust]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      E2E_D.cust,
    ]);
    await client.query(`DELETE FROM public.drives WHERE society_id = $1`, [
      E2E_D.society,
    ]);
    await client.query(`DELETE FROM public.society_members WHERE user_id = $1`, [
      E2E_D.cust,
    ]);
    await client.query(`DELETE FROM public.flats WHERE id = $1`, [E2E_D.flat]);
    await client.query(`DELETE FROM public.societies WHERE id = $1`, [
      E2E_D.society,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      E2E_D.service,
    ]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [
      E2E_D.worker,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [E2E_D.skill]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      E2E_D.worker,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2, $3)`, [
      E2E_D.cust,
      E2E_D.worker,
      E2E_D.admin,
    ]);
  } finally {
    client.release();
  }
}

async function seedE2EDriveFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `INSERT INTO public.users (id, full_name, phone) VALUES
         ($1, 'E2E Drive Resident', '+919500000001'),
         ($2, 'E2E Drive Worker', '+919500000002'),
         ($3, 'E2E Drive Admin', '+919500000003')`,
      [E2E_D.cust, E2E_D.worker, E2E_D.admin]
    );
    await client.query(
      `INSERT INTO public.worker_profiles
         (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
       VALUES
         ($1, 'verified', 'kyc_e2e_drv_w', 4.90, 20, true, ST_SetSRID(ST_MakePoint(77.6410, 12.9718), 4326)::geography, now())`,
      [E2E_D.worker]
    );
    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'e2e_drive_plumbing')`,
      [E2E_D.skill]
    );
    await client.query(
      `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'heavy')`,
      [E2E_D.worker, E2E_D.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Society Tap Maintenance', 'standard', 120.00, 420.00, true)`,
      [E2E_D.service, E2E_D.skill]
    );
    await client.query(
      `INSERT INTO public.societies (id, name, address, location, admin_user_id, commission_bps)
       VALUES ($1, 'E2E Sunbeam Enclave', '77 Sunbeam Rd', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, $2, 200)`,
      [E2E_D.society, E2E_D.admin]
    );
    await client.query(
      `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES ($1, $2, 'B', '704')`,
      [E2E_D.flat, E2E_D.society]
    );
  } finally {
    client.release();
  }
}

test.describe("T15 Society Drives Flow E2E (Customer + Society Admin + Worker)", () => {
  test.beforeEach(async () => {
    await cleanupE2EDriveFixtures();
    await seedE2EDriveFixtures();
  });

  test.afterAll(async () => {
    await cleanupE2EDriveFixtures();
    await ownerPool.end();
  });

  test("unauthenticated /drives shows sign-in required and POST /api/drives fails closed 401", async ({
    page,
    request,
  }) => {
    await page.goto("/drives");
    await expect(
      page.getByRole("heading", { name: "Sign in required" })
    ).toBeVisible();

    const createRes = await request.post("/api/drives", {
      data: {
        skill_id: E2E_D.skill,
        scheduled_date: "2027-01-15",
        expires_at: "2027-01-16T12:00:00.000Z",
      },
    });
    expect(createRes.status()).toBe(401);
  });

  test("full society drive journey: membership request -> admin approve -> create drive -> customer join -> open drive -> worker claim -> customer sees assigned + Arrival OTP + axe & responsive checks", async ({
    browser,
  }) => {
    const now = Math.floor(Date.now() / 1000);
    const makeCookie = (userId: string, role: "customer" | "society_admin" | "worker") => ({
      name: SESSION_COOKIE_NAME,
      value: signSessionToken({ userId, role, expSeconds: now + 3600 }, E2E_SECRET),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax" as const,
    });

    const custContext = await browser.newContext();
    const adminContext = await browser.newContext();
    const workerContext = await browser.newContext();

    try {
      await custContext.addCookies([makeCookie(E2E_D.cust, "customer")]);
      await adminContext.addCookies([makeCookie(E2E_D.admin, "society_admin")]);
      await workerContext.addCookies([makeCookie(E2E_D.worker, "worker")]);

      const custPage = await custContext.newPage();
      const adminPage = await adminContext.newPage();
      const workerPage = await workerContext.newPage();

      // 1. Customer opens /drives at 360px and requests flat membership
      await custPage.setViewportSize({ width: 360, height: 640 });
      await custPage.goto(
        `/drives?societyId=${E2E_D.society}&flatId=${E2E_D.flat}`
      );
      await custPage.getByRole("button", { name: "Request Membership" }).click();
      await expect(custPage.getByText("Pending approval")).toBeVisible();

      // Axe WCAG 2.2 AA check at 360px on Customer /drives view
      const axeCust = await new AxeBuilder({ page: custPage })
        .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
        .analyze();
      const custViolations = axeCust.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical"
      );
      expect(custViolations).toEqual([]);

      // 2. Admin approves membership and creates a collecting drive
      await adminPage.setViewportSize({ width: 1280, height: 800 });
      await adminPage.goto("/drives");
      await expect(adminPage.getByText("E2E Drive Resident")).toBeVisible();
      await adminPage.getByRole("button", { name: "Approve" }).click();
      await expect(adminPage.getByText("approved", { exact: true })).toBeVisible();

      // Axe WCAG 2.2 AA check at 1280px on Admin /drives view
      const axeAdmin = await new AxeBuilder({ page: adminPage })
        .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
        .analyze();
      const adminViolations = axeAdmin.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical"
      );
      expect(adminViolations).toEqual([]);

      await adminPage.selectOption("#admin-drive-skill", E2E_D.skill);
      await adminPage.getByRole("button", { name: "Create Drive" }).click();
      await expect(
        adminPage.getByText("Drive created. Share token:")
      ).toBeVisible();

      // 3. Customer reloads /drives, sees approved membership & active collecting drive, and books onto drive
      await custPage.reload();
      await expect(custPage.getByText("Approved")).toBeVisible();
      await expect(
        custPage.getByRole("button", { name: "Book onto Drive" })
      ).toBeVisible();
      await custPage.getByRole("button", { name: "Book onto Drive" }).click();
      await custPage.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
      await expect(custPage.getByText("Queued for drive")).toBeVisible();

      // 4. Admin opens the drive (queued_jobs_count >= 1)
      await adminPage.reload();
      await expect(adminPage.getByText("Queued flats: 1")).toBeVisible();
      await adminPage
        .getByRole("button", { name: "Open Drive for Workers" })
        .click();
      await expect(adminPage.getByText("open", { exact: true })).toBeVisible();

      // 5. Worker sees redacted open drive on /drives at 320px and claims whole drive
      await workerPage.setViewportSize({ width: 320, height: 568 });
      await workerPage.goto("/drives");
      await expect(workerPage.getByText("e2e_drive_plumbing")).toBeVisible();
      // Redacted check: Society name & address must NOT appear prior to claiming
      const workerHtmlBeforeClaim = await workerPage.content();
      expect(workerHtmlBeforeClaim).not.toContain("E2E Sunbeam Enclave");
      expect(workerHtmlBeforeClaim).not.toContain("77 Sunbeam Rd");

      const overflow320 = await workerPage.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth
      );
      expect(overflow320).toBe(false);

      await workerPage.getByRole("button", { name: "Claim Whole Drive" }).click();
      await expect(
        workerPage.getByText("Drive claimed! 1 jobs assigned to you.")
      ).toBeVisible();

      // 6. Customer polls /jobs/[id] and sees Assigned + 4-digit Arrival OTP
      await custPage.reload();
      await expect(custPage.getByTestId("job-status-badge")).toContainText(
        "Worker assigned"
      );
      await expect(
        custPage.getByRole("heading", { name: "Arrival Verification OTP" })
      ).toBeVisible();
      await expect(custPage.getByText(/^\d{4}$/)).toBeVisible();
    } finally {
      await custContext.close();
      await adminContext.close();
      await workerContext.close();
    }
  });
});
