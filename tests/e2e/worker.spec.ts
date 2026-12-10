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

const E2E_W = {
  cust: "2a000000-0000-4000-8000-000000000001",
  worker: "2b000000-0000-4000-8000-000000000001",
  skill: "2c000000-0000-4000-8000-000000000001",
  service: "2d000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

type StoredObject = {
  body: Buffer;
  contentType: string;
};

function startLoopbackR2Server(port: number): Promise<{
  close: () => Promise<void>;
  stats: { putCount: number; headCount: number; keys: string[] };
}> {
  const store = new Map<string, StoredObject>();
  const stats = { putCount: 0, headCount: 0, keys: [] as string[] };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    // Force path-style endpoint URL: /<bucket>/<objectKey...>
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
            : "application/octet-stream";
        store.set(objectKey, { body, contentType });
        stats.putCount += 1;
        stats.keys.push(objectKey);
        res.statusCode = 200;
        res.end();
      });
      return;
    }

    if (req.method === "HEAD") {
      stats.headCount += 1;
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

    if (req.method === "DELETE") {
      store.delete(objectKey);
      res.statusCode = 204;
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        stats,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

async function cleanupE2EWorkerFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [E2E_W.cust]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id = $1`,
      [E2E_W.cust]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      E2E_W.cust,
    ]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [
      E2E_W.worker,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      E2E_W.service,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [E2E_W.skill]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      E2E_W.worker,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2)`, [
      E2E_W.cust,
      E2E_W.worker,
    ]);
  } finally {
    client.release();
  }
}

test.describe("T09 Worker Flow E2E (Offer -> Claim -> Arrival OTP -> Loopback R2 Complete)", () => {
  let r2Server: Awaited<ReturnType<typeof startLoopbackR2Server>>;

  test.beforeAll(async () => {
    r2Server = await startLoopbackR2Server(E2E_R2_PORT);
    await cleanupE2EWorkerFixtures();

    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'E2E T09 Customer', '+917999000001'),
           ($2, 'E2E T09 Worker',   '+917999000002')`,
        [E2E_W.cust, E2E_W.worker]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES
           ($1, 'verified', 'kyc_e2e_t09_w', 4.90, 18, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
        [E2E_W.worker]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_e2e_t09')`,
        [E2E_W.skill]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'heavy')`,
        [E2E_W.worker, E2E_W.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'Tap & Mixer Worker E2E', 'standard', 120.00, 650.00, true)`,
        [E2E_W.service, E2E_W.skill]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });

  test.afterAll(async () => {
    await cleanupE2EWorkerFixtures();
    await ownerPool.end();
    await r2Server.close();
  });

  test("unauthenticated browser on /worker sees sign-in required and availability API fails closed with 401", async ({
    page,
    request,
  }) => {
    await page.goto("/worker");
    await expect(
      page.getByRole("heading", { name: "Sign in required" })
    ).toBeVisible();

    const availRes = await request.post("/api/workers/me/availability", {
      data: { is_available: true, location: { lat: 12.9716, lng: 77.6408 } },
    });
    expect(availRes.status()).toBe(401);
  });

  test("complete worker journey from Go Online -> poll offer -> Claim -> Customer Arrival OTP -> R2 after_photo -> work_completed", async ({
    browser,
  }) => {
    const UNBUILT_SHELL_PREFETCHES =
      /^http:\/\/127\.0\.0\.1:\d+\/(drives|messages|profile)\?_rsc=/;
    const EXPECTED_INTENTIONAL_422 =
      /^http:\/\/127\.0\.0\.1:\d+\/api\/jobs\/[0-9a-f-]{36}\/arrive$/;
    const consoleErrors: string[] = [];
    const failedHttpUrls: string[] = [];

    const now = Math.floor(Date.now() / 1000);
    const workerToken = signSessionToken(
      { userId: E2E_W.worker, role: "worker", expSeconds: now + 3600 },
      E2E_SECRET
    );
    const custToken = signSessionToken(
      { userId: E2E_W.cust, role: "customer", expSeconds: now + 3600 },
      E2E_SECRET
    );

    const workerContext = await browser.newContext();
    const custContext = await browser.newContext();

    try {
      await workerContext.addCookies([
        {
          name: SESSION_COOKIE_NAME,
          value: workerToken,
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      await custContext.addCookies([
        {
          name: SESSION_COOKIE_NAME,
          value: custToken,
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);

      const workerPage = await workerContext.newPage();
      const custPage = await custContext.newPage();

      for (const p of [workerPage, custPage]) {
        p.on("console", (msg) => {
          if (msg.type() === "error") {
            const locUrl = msg.location().url ?? "";
            const text = msg.text();
            if (
              !UNBUILT_SHELL_PREFETCHES.test(locUrl) &&
              !(EXPECTED_INTENTIONAL_422.test(locUrl) && text.includes("422"))
            ) {
              consoleErrors.push(`${text} (${locUrl})`);
            }
          }
        });
        p.on("response", (res) => {
          // Intentional invalid-OTP negative step triggers expected HTTP 422; track unexpected failures only
          if (
            res.status() >= 400 &&
            res.status() !== 422 &&
            !UNBUILT_SHELL_PREFETCHES.test(res.url())
          ) {
            failedHttpUrls.push(`${res.status()} ${res.url()}`);
          }
        });
        p.on("pageerror", (err) => consoleErrors.push(err.message));
      }

      // 1. Worker opens /worker at 360px -> axe WCAG 2.2 AA & touch targets >= 44px
      await workerPage.setViewportSize({ width: 360, height: 740 });
      await workerPage.goto("/worker");
      await expect(
        workerPage.getByRole("heading", { name: "Worker Dashboard" })
      ).toBeVisible();

      const axeWorker360 = await new AxeBuilder({ page: workerPage })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        axeWorker360.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        )
      ).toEqual([]);

      const targetsWorker = workerPage.locator(
        "button:visible, input:visible, nav a:visible"
      );
      const targetsCount = await targetsWorker.count();
      for (let i = 0; i < targetsCount; i++) {
        const box = await targetsWorker.nth(i).boundingBox();
        if (box) {
          expect(box.width).toBeGreaterThanOrEqual(43.5);
          expect(box.height).toBeGreaterThanOrEqual(43.5);
        }
      }

      // Worker goes online at Indiranagar coordinates
      await workerPage.getByLabel("Worker latitude").fill("12.9716");
      await workerPage.getByLabel("Worker longitude").fill("77.6408");
      await workerPage.getByRole("button", { name: "Go Online" }).click();
      await expect(
        workerPage.getByTestId("worker-availability-badge")
      ).toContainText("Online");

      // 2. Customer books the job via /jobs/new
      await custPage.setViewportSize({ width: 390, height: 844 });
      await custPage.goto("/jobs/new");
      await custPage
        .getByRole("radio", { name: /Tap & Mixer Worker E2E/i })
        .click();
      await custPage
        .getByLabel("Service address")
        .fill("42 Worker E2E Cross, Indiranagar");
      await custPage.getByLabel("Latitude").fill("12.9716");
      await custPage.getByLabel("Longitude").fill("77.6408");
      await custPage
        .getByRole("button", { name: /Confirm & Find Worker/i })
        .click();
      await custPage.waitForURL(/\/jobs\/[0-9a-f-]{36}$/);

      // 3. Worker dashboard polls /api/me/offers -> receives redacted offer card (no address!)
      const offerCard = workerPage
        .getByTestId("worker-offer-card")
        .filter({ hasText: "Tap & Mixer Worker E2E" });
      await expect(offerCard).toBeVisible({ timeout: 10000 });
      await expect(offerCard).toContainText("₹650");
      await expect(offerCard).not.toContainText("42 Worker E2E Cross");

      // Worker claims offer -> navigates to /worker/jobs/<id> with customer address revealed
      await offerCard.getByRole("button", { name: "Claim job" }).click();
      await workerPage.waitForURL(/\/worker\/jobs\/[0-9a-f-]{36}$/);
      await expect(
        workerPage.getByTestId("worker-job-address")
      ).toContainText("42 Worker E2E Cross, Indiranagar");

      // 4. Customer polling /jobs/<id> sees Assigned Worker & 4-digit Arrival OTP
      const customerOtpEl = custPage.getByTestId("customer-arrival-otp");
      await expect(customerOtpEl).toBeVisible({ timeout: 10000 });
      const realOtp = (await customerOtpEl.innerText()).trim();
      expect(realOtp).toMatch(/^\d{4}$/);

      // 5. Responsive scroll check across 320..1440 & axe at 1280 on /worker/jobs/[id]
      for (const width of [320, 390, 768, 1024, 1440]) {
        await workerPage.setViewportSize({ width, height: 800 });
        const { scrollWidth, clientWidth } = await workerPage.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(
          scrollWidth,
          `No horizontal overflow at ${width}px on /worker/jobs/[id]`
        ).toBeLessThanOrEqual(clientWidth);
      }

      await workerPage.setViewportSize({ width: 1280, height: 800 });
      const axeDetail1280 = await new AxeBuilder({ page: workerPage })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        axeDetail1280.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        )
      ).toEqual([]);

      // 6. Worker tries wrong OTP -> sees 422 error; enters real OTP -> transitions to Work in progress
      const wrongOtp = realOtp === "0000" ? "0001" : "0000";
      await workerPage.getByLabel("4-digit arrival OTP").fill(wrongOtp);
      await workerPage
        .getByRole("button", { name: "Verify Arrival & Start Job" })
        .click();
      await expect(
        workerPage.getByRole("alert").filter({ hasText: /Invalid arrival OTP/i })
      ).toBeVisible();

      await workerPage.getByLabel("4-digit arrival OTP").fill(realOtp);
      await workerPage
        .getByRole("button", { name: "Verify Arrival & Start Job" })
        .click();
      await expect(workerPage.getByTestId("job-status-badge")).toContainText(
        "Work in progress"
      );

      // Customer polling stops showing Arrival OTP once work begins
      await expect(custPage.getByTestId("job-status-badge")).toContainText(
        "Work in progress",
        { timeout: 10000 }
      );
      await expect(customerOtpEl).toBeHidden();

      // 7. Worker uploads after_photo via real presign + PUT to loopback R2 + HEAD + /complete
      const tinyJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        0xff, 0xd9,
      ]);
      await workerPage.getByLabel("Completion photo (after work)").setInputFiles({
        name: "after-repair.jpg",
        mimeType: "image/jpeg",
        buffer: tinyJpeg,
      });

      await workerPage.getByRole("button", { name: "Complete Job" }).click();
      await expect(workerPage.getByTestId("job-status-badge")).toContainText(
        "Work completed"
      );
      await expect(
        workerPage.getByRole("heading", { name: "Work Completed" })
      ).toBeVisible();

      expect(r2Server.stats.putCount).toBeGreaterThanOrEqual(1);
      expect(r2Server.stats.headCount).toBeGreaterThanOrEqual(1);
      expect(failedHttpUrls).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await workerContext.close();
      await custContext.close();
    }
  });
});
