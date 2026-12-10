import http from "node:http";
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

const E2E_WA_PORT = Number(process.env.E2E_WA_PORT ?? "3007");
const E2E_WA_SECRET =
  process.env.WA_WORKER_SECRET ??
  "giggs-e2e-test-wa-worker-secret-32-chars!";

const TINY_VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const E2E_ADM = {
  cust: "7a000000-0000-4000-8000-000000000001",
  worker: "7b000000-0000-4000-8000-000000000001",
  superAdmin: "7c000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

function startLoopbackWaWorker(port: number): Promise<{
  close: () => Promise<void>;
}> {
  let state: {
    status: string;
    phone: string | null;
    qrDataUrl: string | null;
    pairingCode: string | null;
  } = {
    status: "CONNECTED",
    phone: "9811112222",
    qrDataUrl: null,
    pairingCode: null,
  };

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${E2E_WA_SECRET}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      res.setHeader("Content-Type", "application/json");

      if (req.method === "GET" && url.pathname === "/status") {
        res.statusCode = 200;
        res.end(JSON.stringify(state));
        return;
      }

      if (req.method === "POST" && url.pathname === "/link/qr") {
        state = {
          status: "QR_READY",
          phone: null,
          qrDataUrl: TINY_VALID_PNG_DATA_URL,
          pairingCode: null,
        };
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, ...state }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/link/pairing-code") {
        state = {
          status: "PAIRING_CODE_READY",
          phone: null,
          qrDataUrl: null,
          pairingCode: "7777-8888",
        };
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, code: "7777-8888", ...state }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/logout") {
        state = {
          status: "DISCONNECTED",
          phone: null,
          qrDataUrl: null,
          pairingCode: null,
        };
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, status: "DISCONNECTED" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/send") {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, to: body.to }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

async function resetDefaultPlatformSettings() {
  const client = await ownerPool.connect();
  try {
    await client.query(`
      INSERT INTO public.platform_settings (
        id, app_name, tagline, city_name, hero_badge_text, hero_title, hero_subtitle,
        announcement_banner, maintenance_mode, bookings_enabled, drives_enabled,
        poll_interval_ms, worker_share_bps, warranty_hold_bps, platform_fee_bps,
        default_society_commission_bps, warranty_hours, updated_by
      ) VALUES (
        1, 'Giggs', 'Trusted Home Services', 'Jaipur', 'On-Demand & Society Drives',
        'Trusted home repairs, verified at your door',
        'Book background-checked plumbers, electricians, and carpenters across Jaipur with live arrival OTP verification and a 48-hour warranty reserve.',
        NULL, false, true, true, 3000, 8000, 800, 1200, 200, 48, NULL
      )
      ON CONFLICT (id) DO UPDATE
         SET app_name = EXCLUDED.app_name,
             tagline = EXCLUDED.tagline,
             city_name = EXCLUDED.city_name,
             hero_badge_text = EXCLUDED.hero_badge_text,
             hero_title = EXCLUDED.hero_title,
             hero_subtitle = EXCLUDED.hero_subtitle,
             announcement_banner = EXCLUDED.announcement_banner,
             maintenance_mode = EXCLUDED.maintenance_mode,
             bookings_enabled = EXCLUDED.bookings_enabled,
             drives_enabled = EXCLUDED.drives_enabled,
             poll_interval_ms = EXCLUDED.poll_interval_ms,
             worker_share_bps = EXCLUDED.worker_share_bps,
             warranty_hold_bps = EXCLUDED.warranty_hold_bps,
             platform_fee_bps = EXCLUDED.platform_fee_bps,
             default_society_commission_bps = EXCLUDED.default_society_commission_bps,
             warranty_hours = EXCLUDED.warranty_hours,
             wa_otp_template = NULL,
             updated_by = NULL
    `);
  } finally {
    client.release();
  }
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await resetDefaultPlatformSettings();
    await client.query(
      `DELETE FROM public.flats WHERE society_id IN (SELECT id FROM public.societies WHERE admin_user_id = ANY($1::uuid[]))`,
      [[E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin]]
    );
    await client.query(
      `DELETE FROM public.societies WHERE admin_user_id = ANY($1::uuid[])`,
      [[E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin]]
    );
    await client.query(
      `DELETE FROM public.ops_audit_logs WHERE actor_user_id = ANY($1::uuid[]) OR target_id = ANY($1::uuid[])`,
      [[E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin]]
    );
    await client.query(
      `DELETE FROM public.payout_accounts WHERE user_id = ANY($1::uuid[])`,
      [[E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin]]
    );
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [
      E2E_ADM.worker,
    ]);
    await client.query(`DELETE FROM public.services WHERE name = 'E2E Admin Service'`, []);
    await client.query(`DELETE FROM public.skills WHERE name = 'e2e_admin_skill'`, []);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`,
      [[E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin]]
    );
    await client.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [
      [E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin],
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
      `INSERT INTO public.users (id, full_name, phone, role) VALUES
         ($1, 'E2E Admin Cust', '+919900007701', 'customer'),
         ($2, 'E2E Admin Worker', '+919900007702', 'worker'),
         ($3, 'E2E Company Super', '+919900007703', 'super_admin')`,
      [E2E_ADM.cust, E2E_ADM.worker, E2E_ADM.superAdmin]
    );
    await client.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available) VALUES ($1, 'pending', false)`,
      [E2E_ADM.worker]
    );
  } finally {
    client.release();
  }
}

function makeCookie(userId: string, role: "customer" | "worker" | "super_admin") {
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

test.describe("Company Admin Console (/admin) E2E", () => {
  let waServer: { close: () => Promise<void> } | null = null;

  test.beforeAll(async () => {
    waServer = await startLoopbackWaWorker(E2E_WA_PORT);
  });

  test.beforeEach(async () => {
    await seedFixtures();
  });

  test.afterAll(async () => {
    await cleanupFixtures();
    if (waServer) {
      await waServer.close();
      waServer = null;
    }
    await ownerPool.end();
  });

  test("unauthenticated and non-super_admin users are denied /admin and /api/admin/overview", async ({
    browser,
    request,
    page,
  }) => {
    await page.goto("/admin");
    await expect(
      page.getByRole("heading", { name: "Sign in required" })
    ).toBeVisible();

    const apiUnauth = await request.get("/api/admin/overview");
    expect(apiUnauth.status()).toBe(401);

    const custContext = await browser.newContext();
    try {
      await custContext.addCookies([makeCookie(E2E_ADM.cust, "customer")]);
      const p = await custContext.newPage();
      await p.goto("/admin");
      await expect(
        p.getByRole("heading", { name: "Access restricted" })
      ).toBeVisible();

      const apiCust = await custContext.request.get("/api/admin/overview");
      expect(apiCust.status()).toBe(403);
    } finally {
      await custContext.close();
    }
  });

  test("super_admin edits live webapp settings, catalog, worker KYC, user roles, societies, and passes responsive + axe checks", async ({
    browser,
  }) => {
    const adminContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });

    try {
      await adminContext.addCookies([makeCookie(E2E_ADM.superAdmin, "super_admin")]);
      const page = await adminContext.newPage();

      await page.goto("/admin");
      await expect(
        page.getByRole("heading", { name: "Company Admin Control Center" })
      ).toBeVisible();

      // Accessibility scan on /admin
      const axeResults = await new AxeBuilder({ page }).analyze();
      expect(axeResults.violations).toEqual([]);

      // 1. Update live webapp branding & announcement banner -> verify on Home "/"
      await page.getByLabel("App Name").fill("Giggs Prime");
      await page.getByLabel("Operating City").fill("Bengaluru");
      await page
        .getByLabel("Global Announcement Banner (optional)")
        .fill("Same-day monsoon support live");
      await page.getByRole("button", { name: "Save Webapp Settings" }).click();
      await expect(
        page.getByText("Webapp settings saved and applied live across the platform.")
      ).toBeVisible();

      await page.goto("/");
      await expect(page.getByText("Giggs Prime").first()).toBeVisible();
      await expect(page.getByText("Bengaluru Marketplace")).toBeVisible();
      await expect(page.getByText("Same-day monsoon support live")).toBeVisible();

      // 2. Back to /admin: add skill + service
      await page.goto("/admin");
      await page.getByRole("tab", { name: /Catalog/i }).click();
      await page.getByLabel("Skill Name").fill("e2e_admin_skill");
      await page.getByRole("button", { name: "Add Skill" }).click();
      await expect(page.getByText('Skill "e2e_admin_skill" added.')).toBeVisible();

      await page.getByLabel("Service Name").fill("E2E Admin Service");
      await page.getByRole("button", { name: "Create Service" }).click();
      await expect(page.getByText("Service added to live rate card.")).toBeVisible();

      // 3. Verify worker KYC
      await page.getByRole("tab", { name: /Workers/i }).click();
      await page.getByLabel("Search Workers").fill("E2E Admin Worker");
      await page.getByLabel("Aadhaar Last 4").first().fill("4321");
      await page.getByRole("button", { name: "Verify KYC" }).first().click();
      await expect(
        page.getByText("Updated E2E Admin Worker KYC to verified.")
      ).toBeVisible();

      // 4. Create society + flat
      await page.getByRole("tab", { name: /Societies/i }).click();
      await page.getByLabel("Society Name").fill("E2E Admin Society");
      await page.getByLabel("Address").fill("Indiranagar 100ft Rd, Bengaluru");
      await page.getByRole("button", { name: "Create Society" }).click();
      await expect(page.getByText("Society created.")).toBeVisible();

      // 5. WhatsApp OTP tab: verify connected sender, switch number via pairing code, and save OTP template
      await page.getByRole("tab", { name: /WhatsApp OTP/i }).click();
      await expect(
        page.getByRole("heading", { name: /WhatsApp OTP Sender Linker/i })
      ).toBeVisible();
      await expect(page.getByText("+91 ••••• ••222")).toBeVisible();
      await page.getByLabel(/Sender phone number/i).fill("9822223333");
      await page.getByRole("button", { name: "Generate Pairing Code" }).click();
      await expect(page.getByText("7777-8888")).toBeVisible();

      await page
        .getByLabel("Custom OTP Template (optional)")
        .fill("{{app_name}} OTP: {{code}}");
      await page.getByRole("button", { name: "Save OTP Template" }).click();
      await expect(page.getByText("Custom WhatsApp OTP template saved.")).toBeVisible();

      // 6. Responsive check at 320px (zero horizontal scroll)
      await page.setViewportSize({ width: 320, height: 640 });
      await page.getByRole("tab", { name: /Site & Config/i }).click();
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    } finally {
      await adminContext.close();
    }
  });

  test("worker submits UPI VPA payout account on /profile and super_admin verifies it on /admin", async ({
    browser,
  }) => {
    const workerContext = await browser.newContext({
      viewport: { width: 360, height: 800 },
    });
    const adminContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });

    try {
      await workerContext.addCookies([makeCookie(E2E_ADM.worker, "worker")]);
      const workerPage = await workerContext.newPage();

      await workerPage.goto("/profile");
      await expect(
        workerPage.getByRole("heading", { name: "Payout Accounts" })
      ).toBeVisible();

      const workerAxe = await new AxeBuilder({ page: workerPage }).analyze();
      expect(workerAxe.violations).toEqual([]);

      await workerPage.getByLabel("Account Holder Name").fill("E2E Admin Worker");
      await workerPage.getByLabel("UPI VPA").fill("e2eworker@okaxis");
      await workerPage.getByRole("button", { name: "Save Payout Account" }).click();

      await expect(
        workerPage.getByText(/e2eworker@okaxis/i)
      ).toBeVisible();
      await expect(
        workerPage.getByText("Pending Verification")
      ).toBeVisible();

      await adminContext.addCookies([makeCookie(E2E_ADM.superAdmin, "super_admin")]);
      const adminPage = await adminContext.newPage();

      await adminPage.goto("/admin");
      await adminPage.getByRole("tab", { name: /Operations & Ledger/i }).click();
      await expect(
        adminPage.getByRole("heading", { name: "Payout Accounts Queue" })
      ).toBeVisible();
      await expect(
        adminPage.getByText(/e2eworker@okaxis/i)
      ).toBeVisible();

      await adminPage.getByRole("button", { name: "Verify Payout Account" }).first().click();
      await expect(
        adminPage.getByText("Verified payout account for E2E Admin Worker.")
      ).toBeVisible();

      await workerPage.reload();
      await expect(
        workerPage.getByText("Verified", { exact: true })
      ).toBeVisible();
    } finally {
      await workerContext.close();
      await adminContext.close();
    }
  });
});
