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

const E2E_R2_PORT = Number(process.env.E2E_R2_PORT ?? "3006");

// Valid 1x1 JPEG so Chromium decodes naturalWidth > 0 cleanly
const TINY_VALID_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64"
);

const E2E_RM = {
  cust: "5a000000-0000-4000-8000-000000000001",
  worker: "5b000000-0000-4000-8000-000000000001",
  skill: "5c000000-0000-4000-8000-000000000001",
  service: "5d000000-0000-4000-8000-000000000001",
  job: "5e000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

function startLoopbackR2Server(port: number): Promise<{
  close: () => Promise<void>;
}> {
  const store = new Map<string, { body: Buffer; contentType: string }>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const rawPath = reqUrl.pathname.replace(/^\/+/, "");
    const slashIdx = rawPath.indexOf("/");
    const objectKey = slashIdx >= 0 ? rawPath.slice(slashIdx + 1) : rawPath;

    res.setHeader("Access-Control-Allow-Origin", "http://127.0.0.1:3005");
    res.setHeader("Access-Control-Allow-Methods", "PUT, GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, content-type");

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const contentType =
          typeof req.headers["content-type"] === "string"
            ? req.headers["content-type"]
            : "image/jpeg";
        store.set(objectKey, { body, contentType });
        res.statusCode = 200;
        res.end();
      });
      return;
    }

    if (req.method === "HEAD") {
      const obj = store.get(objectKey);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", obj.contentType);
      res.setHeader("Content-Length", String(obj.body.length));
      res.end();
      return;
    }

    if (req.method === "GET") {
      const obj = store.get(objectKey);
      if (!obj) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", obj.contentType);
      res.setHeader("Content-Length", String(obj.body.length));
      res.end(obj.body);
      return;
    }

    res.statusCode = 405;
    res.end();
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

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(`DELETE FROM public.ratings WHERE job_id = $1`, [E2E_RM.job]);
    await client.query(`DELETE FROM public.job_messages WHERE job_id = $1`, [
      E2E_RM.job,
    ]);
    await client.query(`DELETE FROM public.payments WHERE job_id = $1`, [
      E2E_RM.job,
    ]);
    await client.query(`DELETE FROM public.job_events WHERE job_id = $1`, [
      E2E_RM.job,
    ]);
    await client.query(`DELETE FROM public.jobs WHERE id = $1`, [E2E_RM.job]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      E2E_RM.service,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [
      E2E_RM.skill,
    ]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      E2E_RM.worker,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2)`, [
      E2E_RM.cust,
      E2E_RM.worker,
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
      `INSERT INTO public.users (id, full_name, phone) VALUES
         ($1, 'E2E RM Customer', '+919900005501'),
         ($2, 'E2E RM Worker',   '+919900005502')`,
      [E2E_RM.cust, E2E_RM.worker]
    );

    await client.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, avg_rating, rating_count, is_available)
       VALUES ($1, 'verified', 0.00, 0, true)`,
      [E2E_RM.worker]
    );

    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'e2e_rm_plumbing')`,
      [E2E_RM.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate)
       VALUES ($1, $2, 'E2E Sink Valve Fix', 'standard', 99.00, 480.00)`,
      [E2E_RM.service, E2E_RM.skill]
    );

    await client.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, final_price, completed_at)
       VALUES (
         $1, 'E2ERM01', $2, $3, $4, 'paid_initial',
         '44 Indiranagar 12th Main',
         public.ST_SetSRID(public.ST_MakePoint(77.6408, 12.9716), 4326)::public.geography,
         480.00, 480.00, now()
       )`,
      [E2E_RM.job, E2E_RM.cust, E2E_RM.worker, E2E_RM.service]
    );

    await client.query(
      `INSERT INTO public.payments (job_id, attempt_number, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status, gateway_txn_id)
       VALUES ($1, 1, 480.00, 384.00, 38.40, 57.60, 'paid', 'e2e_rm_pay_1')`,
      [E2E_RM.job]
    );
  } finally {
    client.release();
  }
}

test.describe("T16 Ratings & In-Job Messaging E2E", () => {
  let r2Server: { close: () => Promise<void> } | null = null;

  test.beforeAll(async () => {
    r2Server = await startLoopbackR2Server(E2E_R2_PORT);
    await seedFixtures();
  });

  test.afterAll(async () => {
    await cleanupFixtures();
    if (r2Server) {
      await r2Server.close();
      r2Server = null;
    }
    await ownerPool.end();
  });

  test("unauthenticated /messages shows sign-in required and ratings/messages APIs fail closed 401", async ({
    page,
    request,
  }) => {
    await page.goto("/messages");
    await expect(
      page.getByRole("heading", { name: "Sign in required" })
    ).toBeVisible();

    const r1 = await request.post(`/api/jobs/${E2E_RM.job}/ratings`, {
      data: { score: 5 },
    });
    expect(r1.status()).toBe(401);

    const r2 = await request.get(`/api/jobs/${E2E_RM.job}/messages`);
    expect(r2.status()).toBe(401);

    const r3 = await request.post(`/api/jobs/${E2E_RM.job}/messages`, {
      data: { body: "Unauth" },
    });
    expect(r3.status()).toBe(401);
  });

  test("customer sends message + R2 attachment on /messages, worker previews signed attachment & replies, customer submits 4-star rating & sees DB-triggered worker avg", async ({
    browser,
  }) => {
    const now = Math.floor(Date.now() / 1000);
    const makeCookie = (userId: string, role: "customer" | "worker") => ({
      name: SESSION_COOKIE_NAME,
      value: signSessionToken(
        { userId, role, expSeconds: now + 3600 },
        E2E_SECRET
      ),
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax" as const,
    });

    const custContext = await browser.newContext();
    const workerContext = await browser.newContext();

    try {
      await custContext.addCookies([makeCookie(E2E_RM.cust, "customer")]);
      await workerContext.addCookies([makeCookie(E2E_RM.worker, "worker")]);

      const custPage = await custContext.newPage();
      const workerPage = await workerContext.newPage();

      // 1. Customer opens /messages at 360px, checks 320px responsiveness + WCAG 2.2 AA axe
      await custPage.setViewportSize({ width: 320, height: 568 });
      await custPage.goto(`/messages?jobId=${E2E_RM.job}`);
      await expect(
        custPage.getByRole("heading", { name: "E2E Sink Valve Fix" })
      ).toBeVisible();

      const overflow320 = await custPage.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth
      );
      expect(overflow320).toBe(false);

      await custPage.setViewportSize({ width: 360, height: 640 });
      const axeCust = await new AxeBuilder({ page: custPage })
        .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
        .analyze();
      const custViolations = axeCust.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical"
      );
      expect(custViolations).toEqual([]);

      // Customer uploads JPEG attachment + sends message
      await custPage
        .locator("#job-message-input")
        .fill("Please confirm valve model photo");
      await custPage.locator("#job-message-attachment").setInputFiles({
        name: "valve.jpg",
        mimeType: "image/jpeg",
        buffer: TINY_VALID_JPEG,
      });
      await custPage.getByRole("button", { name: "Send Message" }).click();

      await expect(
        custPage
          .getByTestId("job-messages-list")
          .getByText("Please confirm valve model photo")
      ).toBeVisible();
      const custImg = custPage.locator(
        'img[alt="Attachment from E2E RM Customer"]'
      );
      await expect(custImg).toBeVisible();
      await expect
        .poll(() =>
          custImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)
        )
        .toBeGreaterThan(0);

      // 2. Worker opens /messages at 1280px, sees attachment preview + runs axe, then replies
      await workerPage.setViewportSize({ width: 1280, height: 800 });
      await workerPage.goto(`/messages?jobId=${E2E_RM.job}`);
      await expect(
        workerPage
          .getByTestId("job-messages-list")
          .getByText("Please confirm valve model photo")
      ).toBeVisible();

      const workerImg = workerPage.locator(
        'img[alt="Attachment from E2E RM Customer"]'
      );
      await expect(workerImg).toBeVisible();
      await expect
        .poll(() =>
          workerImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)
        )
        .toBeGreaterThan(0);

      const axeWorker = await new AxeBuilder({ page: workerPage })
        .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
        .analyze();
      const workerViolations = axeWorker.violations.filter(
        (v) => v.impact === "serious" || v.impact === "critical"
      );
      expect(workerViolations).toEqual([]);

      await workerPage
        .locator("#job-message-input")
        .fill("Confirmed, valve replacement is complete.");
      await workerPage.getByRole("button", { name: "Send Message" }).click();
      await expect(
        workerPage
          .getByTestId("job-messages-list")
          .getByText("Confirmed, valve replacement is complete.")
      ).toBeVisible();

      // 3. Customer polls reply via live polling without reload
      await expect(
        custPage
          .getByTestId("job-messages-list")
          .getByText("Confirmed, valve replacement is complete.")
      ).toBeVisible({ timeout: 8000 });

      // 4. Customer opens /jobs/[id], submits a 4-star rating + comment, and verifies DB trigger update
      await custPage.goto(`/jobs/${E2E_RM.job}`);
      await expect(custPage.getByTestId("customer-rating-card")).toBeVisible();
      await custPage.getByRole("radio", { name: "4 stars" }).click();
      await custPage
        .locator("#job-rating-comment")
        .fill("Clean and punctual work");
      await custPage.getByRole("button", { name: "Submit Rating" }).click();

      await expect(
        custPage.getByTestId("customer-rating-summary")
      ).toBeVisible();
      await expect(custPage.getByText("4 / 5", { exact: true })).toBeVisible();

      // Reload confirms persistence + trigger-updated worker avg_rating 4.00 (1 jobs)
      await custPage.reload();
      await expect(
        custPage.getByTestId("customer-rating-summary")
      ).toBeVisible();
      await expect(
        custPage.getByText("Rating: 4.00 (1 jobs)")
      ).toBeVisible();
    } finally {
      await custContext.close();
      await workerContext.close();
    }
  });
});
