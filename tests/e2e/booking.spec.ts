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

const E2E_IDS = {
  cust: "1a000000-0000-4000-8000-000000000001",
  skill: "1b000000-0000-4000-8000-000000000001",
  service: "1c000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

async function cleanupE2EFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [E2E_IDS.cust]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id = $1`,
      [E2E_IDS.cust]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      E2E_IDS.cust,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      E2E_IDS.service,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [
      E2E_IDS.skill,
    ]);
    await client.query(`DELETE FROM public.users WHERE id = $1`, [
      E2E_IDS.cust,
    ]);
  } finally {
    client.release();
  }
}

test.describe("T08 Customer Booking Flow E2E (Live Postgres + Signed Cookie)", () => {
  test.beforeAll(async () => {
    await cleanupE2EFixtures();
    await ownerPool.query(
      `INSERT INTO public.users (id, full_name, phone)
       VALUES ($1, 'E2E Customer', '+917900000099')`,
      [E2E_IDS.cust]
    );
    await ownerPool.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_e2e')`,
      [E2E_IDS.skill]
    );
    await ownerPool.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Tap & Mixer Replacement E2E', 'standard', 99.00, 550.00, true)`,
      [E2E_IDS.service, E2E_IDS.skill]
    );
  });

  test.afterAll(async () => {
    await cleanupE2EFixtures();
    await ownerPool.end();
  });

  test("unauthenticated browser sees sign-in required and POST /api/jobs fails closed with 401", async ({
    page,
    request,
  }) => {
    await page.goto("/jobs/new");
    await expect(
      page.getByRole("heading", { name: /Sign in required/i })
    ).toBeVisible();

    const apiRes = await request.post("/api/jobs", {
      data: {
        service_id: E2E_IDS.service,
        location: { lat: 12.9716, lng: 77.6408 },
        service_address: "Unauthenticated Attempt",
      },
    });
    expect(apiRes.status()).toBe(401);
  });

  test("authenticated customer books a job via /jobs/new, sees live polling on /jobs/[id], cancels via confirmation sheet, and passes axe + responsive checks", async ({
    context,
    page,
  }) => {
    const UNBUILT_SHELL_PREFETCHES = /^http:\/\/127\.0\.0\.1:\d+\/(drives|messages|profile)\?_rsc=/;
    const consoleErrors: string[] = [];
    const failedHttpUrls: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const locUrl = msg.location().url ?? "";
        if (!UNBUILT_SHELL_PREFETCHES.test(locUrl)) {
          consoleErrors.push(`${msg.text()} (${locUrl})`);
        }
      }
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && !UNBUILT_SHELL_PREFETCHES.test(res.url())) {
        failedHttpUrls.push(`${res.status()} ${res.url()}`);
      }
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const token = signSessionToken(
      {
        userId: E2E_IDS.cust,
        role: "customer",
        expSeconds: Math.floor(Date.now() / 1000) + 3600,
      },
      E2E_SECRET
    );

    await context.addCookies([
      {
        name: SESSION_COOKIE_NAME,
        value: token,
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

    // 1. Mobile 360px: visit /jobs/new, check axe & layout, fill & book
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto("/jobs/new");
    await expect(
      page.getByRole("heading", { name: "Book a Service" })
    ).toBeVisible();

    const axeNew360 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      axeNew360.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical"
      )
    ).toEqual([]);

    // Select our seeded service & fill address/coordinates
    await page
      .getByRole("radio", { name: /Tap & Mixer Replacement E2E/i })
      .click();
    await page
      .getByLabel("Service address")
      .fill("Flat 301, Koramangala 4th Block, Bengaluru");
    await page.getByLabel("Latitude").fill("12.9352");
    await page.getByLabel("Longitude").fill("77.6245");

    // Touch target >= 44px on /jobs/new interactive controls
    const targetsNew = page.locator("button:visible, input:visible, nav a:visible");
    const targetsNewCount = await targetsNew.count();
    for (let i = 0; i < targetsNewCount; i++) {
      const box = await targetsNew.nth(i).boundingBox();
      if (box) {
        expect(box.width).toBeGreaterThanOrEqual(43.5);
        expect(box.height).toBeGreaterThanOrEqual(43.5);
      }
    }

    await page
      .getByRole("button", { name: /Confirm & Find Worker/i })
      .click();

    // Wait for redirect to /jobs/<uuid>
    await page.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);
    await expect(
      page.getByRole("heading", { name: "Tap & Mixer Replacement E2E" })
    ).toBeVisible();
    await expect(page.getByTestId("job-status-badge")).toContainText(
      /Searching for worker/i
    );
    await expect(page.getByTestId("job-price")).toContainText("₹550");

    // Check responsive horizontal scroll across 320, 390, 768, 1024, 1440 + axe at 1280
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(
        scrollWidth,
        `No horizontal overflow at ${width}px`
      ).toBeLessThanOrEqual(clientWidth);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    const axeDetail1280 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      axeDetail1280.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical"
      )
    ).toEqual([]);

    // 2. Cancel via confirmation sheet -> status transitions cleanly to cancelled_by_customer
    await page.getByRole("button", { name: "Cancel booking" }).click();
    await expect(
      page.getByRole("dialog", { name: /Cancel this booking\?/i })
    ).toBeVisible();
    await page
      .getByLabel("Cancellation reason")
      .fill("Rescheduling to tomorrow");
    await page.getByRole("button", { name: "Confirm cancellation" }).click();

    await expect(page.getByTestId("job-status-badge")).toContainText(
      /Cancelled by customer/i
    );

    // 3. Visit /jobs list and confirm our booked job appears
    await page.goto("/jobs");
    await expect(
      page.getByRole("heading", { name: "Your Jobs" })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Tap & Mixer Replacement E2E" })
    ).toBeVisible();

    expect(failedHttpUrls).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
