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

// Valid 1x1 JPEG byte sequence so Chromium decodes naturalWidth > 0 cleanly
const TINY_VALID_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64"
);

const E2E_REV = {
  cust: "3a000000-0000-4000-8000-000000000001",
  worker: "3b000000-0000-4000-8000-000000000001",
  skill: "3c000000-0000-4000-8000-000000000001",
  service: "3d000000-0000-4000-8000-000000000001",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

type StoredObject = {
  body: Buffer;
  contentType: string;
};

function startLoopbackR2Server(port: number): Promise<{
  close: () => Promise<void>;
  stats: { putCount: number; headCount: number; getCount: number };
}> {
  const store = new Map<string, StoredObject>();
  const stats = { putCount: 0, headCount: 0, getCount: 0 };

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
        stats.putCount += 1;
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
      stats.getCount += 1;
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

async function cleanupE2ERevisionFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.price_revisions pr USING public.jobs j WHERE pr.job_id = j.id AND j.customer_id = $1`,
      [E2E_REV.cust]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [E2E_REV.cust]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id = $1`,
      [E2E_REV.cust]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      E2E_REV.cust,
    ]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [
      E2E_REV.worker,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      E2E_REV.service,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [
      E2E_REV.skill,
    ]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      E2E_REV.worker,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2)`, [
      E2E_REV.cust,
      E2E_REV.worker,
    ]);
  } finally {
    client.release();
  }
}

test.describe("T10 Price Revisions E2E (Approve & Reject + Loopback R2 Preview)", () => {
  let r2Server: Awaited<ReturnType<typeof startLoopbackR2Server>>;

  test.beforeAll(async () => {
    r2Server = await startLoopbackR2Server(E2E_R2_PORT);
    await cleanupE2ERevisionFixtures();

    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'E2E T10 Customer', '+917998000001'),
           ($2, 'E2E T10 Worker',   '+917998000002')`,
        [E2E_REV.cust, E2E_REV.worker]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES
           ($1, 'verified', 'kyc_e2e_t10_w', 4.90, 22, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
        [E2E_REV.worker]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_e2e_t10')`,
        [E2E_REV.skill]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'heavy')`,
        [E2E_REV.worker, E2E_REV.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'Valve & Pipe Revision E2E', 'standard', 120.00, 600.00, true)`,
        [E2E_REV.service, E2E_REV.skill]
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
    await cleanupE2ERevisionFixtures();
    await ownerPool.end();
    await r2Server.close();
  });

  test("unauthenticated POST /api/revisions/[id]/respond fails closed with 401", async ({
    request,
  }) => {
    const res = await request.post(
      `/api/revisions/${E2E_REV.service}/respond`,
      { data: { decision: "approve" } }
    );
    expect(res.status()).toBe(401);
  });

  test("worker proposes revision with photo -> customer previews signed photo & approves -> completes at revised final_price; second job rejects to visit_fee", async ({
    browser,
  }) => {
    const UNBUILT_SHELL_PREFETCHES =
      /^http:\/\/127\.0\.0\.1:\d+\/(drives|messages|profile)\?_rsc=/;
    const consoleErrors: string[] = [];
    const failedHttpUrls: string[] = [];

    const now = Math.floor(Date.now() / 1000);
    const workerToken = signSessionToken(
      { userId: E2E_REV.worker, role: "worker", expSeconds: now + 3600 },
      E2E_SECRET
    );
    const custToken = signSessionToken(
      { userId: E2E_REV.cust, role: "customer", expSeconds: now + 3600 },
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
            if (!UNBUILT_SHELL_PREFETCHES.test(locUrl)) {
              consoleErrors.push(`${msg.text()} (${locUrl})`);
            }
          }
        });
        p.on("response", (res) => {
          if (
            res.status() >= 400 &&
            !UNBUILT_SHELL_PREFETCHES.test(res.url())
          ) {
            failedHttpUrls.push(`${res.status()} ${res.url()}`);
          }
        });
        p.on("pageerror", (err) => consoleErrors.push(err.message));
      }

      // Helper: create job, claim, verify arrival OTP -> reaches in_progress
      async function advanceJobToInProgress(address: string): Promise<string> {
        const bookRes = await custContext.request.post("/api/jobs", {
          data: {
            service_id: E2E_REV.service,
            location: { lat: 12.9716, lng: 77.6408 },
            service_address: address,
          },
        });
        expect(bookRes.status()).toBe(201);
        const { job_id: jobId } = (await bookRes.json()) as { job_id: string };

        const claimRes = await workerContext.request.post(
          `/api/jobs/${jobId}/claim`
        );
        expect(claimRes.status()).toBe(200);

        const jobPollRes = await custContext.request.get(`/api/jobs/${jobId}`);
        const { arrival_otp } = (await jobPollRes.json()) as {
          arrival_otp: string;
        };

        const arriveRes = await workerContext.request.post(
          `/api/jobs/${jobId}/arrive`,
          { data: { otp: arrival_otp } }
        );
        expect(arriveRes.status()).toBe(200);
        return jobId;
      }

      // ===== PATH 1: Approve Revision with Loopback R2 photo & complete =====
      const jobApproveId = await advanceJobToInProgress(
        "10 Revision Approve Cross"
      );

      await workerPage.setViewportSize({ width: 360, height: 740 });
      await workerPage.goto(`/worker/jobs/${jobApproveId}`);
      await expect(
        workerPage.getByRole("heading", { name: "Propose Price Revision" })
      ).toBeVisible();

      await workerPage.getByLabel("Proposed new total (₹)").fill("850");
      await workerPage
        .getByLabel("Reason for extra scope or parts")
        .fill("Heavy brass pressure regulator needed");
      await workerPage
        .getByLabel("Supporting photo (optional)")
        .setInputFiles({
          name: "broken-valve.jpg",
          mimeType: "image/jpeg",
          buffer: TINY_VALID_JPEG,
        });

      await workerPage
        .getByRole("button", { name: "Send Price Revision" })
        .click();
      await expect(
        workerPage.getByTestId("worker-revision-pending-card")
      ).toBeVisible();

      // Customer polls /jobs/[id] -> sees pending revision card + signed photo + axe check
      await custPage.setViewportSize({ width: 360, height: 740 });
      await custPage.goto(`/jobs/${jobApproveId}`);
      const revCard = custPage.getByTestId("customer-price-revision-card");
      await expect(revCard).toBeVisible({ timeout: 10000 });
      await expect(revCard).toContainText("₹850");

      const revImg = revCard.getByAltText("Revision supporting evidence");
      await expect(revImg).toBeVisible({ timeout: 10000 });
      await expect
        .poll(async () =>
          revImg.evaluate((el: HTMLImageElement) => el.naturalWidth)
        )
        .toBeGreaterThan(0);

      const axeCust360 = await new AxeBuilder({ page: custPage })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        axeCust360.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        )
      ).toEqual([]);

      await custPage.setViewportSize({ width: 1280, height: 800 });
      const axeCust1280 = await new AxeBuilder({ page: custPage })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        axeCust1280.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        )
      ).toEqual([]);

      // Customer approves -> status returns to in_progress with ₹850 final_price
      await custPage.getByRole("button", { name: "Approve New Price" }).click();
      await expect(custPage.getByTestId("job-status-badge")).toContainText(
        "Work in progress"
      );
      await expect(custPage.getByTestId("job-price")).toContainText("₹850");

      // Worker polls / sees approved banner & updated ₹850 -> completes with after_photo
      await expect(
        workerPage.getByTestId("worker-revision-approved-banner")
      ).toBeVisible({ timeout: 10000 });
      await workerPage
        .getByLabel("Completion photo (after work)")
        .setInputFiles({
          name: "after-approved.jpg",
          mimeType: "image/jpeg",
          buffer: TINY_VALID_JPEG,
        });
      await workerPage.getByRole("button", { name: "Complete Job" }).click();
      await expect(workerPage.getByTestId("job-status-badge")).toContainText(
        "Work completed"
      );
      await expect(workerPage.getByTestId("worker-job-price")).toContainText(
        "₹850"
      );

      // ===== PATH 2: Reject Revision -> Confirmation Sheet -> work_completed at visit_fee (₹120) =====
      const jobRejectId = await advanceJobToInProgress(
        "20 Revision Reject Lane"
      );

      await workerPage.goto(`/worker/jobs/${jobRejectId}`);
      await workerPage.getByLabel("Proposed new total (₹)").fill("1400");
      await workerPage
        .getByLabel("Reason for extra scope or parts")
        .fill("Full Concealed Pipe Reroute");
      await workerPage
        .getByRole("button", { name: "Send Price Revision" })
        .click();
      await expect(
        workerPage.getByTestId("worker-revision-pending-card")
      ).toBeVisible();

      await custPage.setViewportSize({ width: 390, height: 844 });
      await custPage.goto(`/jobs/${jobRejectId}`);
      await expect(
        custPage.getByTestId("customer-price-revision-card")
      ).toBeVisible();

      // Responsive overflow check 320..1440 while price_revision_pending is displayed
      for (const width of [320, 390, 768, 1024, 1440]) {
        await custPage.setViewportSize({ width, height: 800 });
        const { scrollWidth, clientWidth } = await custPage.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(
          scrollWidth,
          `No horizontal overflow at ${width}px on customer revision review`
        ).toBeLessThanOrEqual(clientWidth);
      }

      // Open Reject Confirmation Sheet verifying exact ₹120 visit fee, then Confirm Rejection
      await custPage
        .getByRole("button", { name: "Reject & Pay Visit Fee" })
        .click();
      const rejectDialog = custPage.getByRole("dialog", {
        name: "Reject revised quote?",
      });
      await expect(rejectDialog).toBeVisible();
      await expect(rejectDialog).toContainText("₹120");
      await rejectDialog
        .getByRole("button", { name: "Confirm Rejection" })
        .click();

      await expect(custPage.getByTestId("job-status-badge")).toContainText(
        "Work completed"
      );
      await expect(custPage.getByTestId("job-price")).toContainText("₹120");

      // Worker polls and also sees Work Completed settled at visit_fee ₹120
      await expect(workerPage.getByTestId("job-status-badge")).toContainText(
        "Work completed",
        { timeout: 10000 }
      );
      await expect(workerPage.getByTestId("worker-job-price")).toContainText(
        "₹120"
      );

      expect(r2Server.stats.putCount).toBeGreaterThanOrEqual(2);
      expect(r2Server.stats.headCount).toBeGreaterThanOrEqual(2);
      expect(r2Server.stats.getCount).toBeGreaterThanOrEqual(1);
      expect(failedHttpUrls).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await workerContext.close();
      await custContext.close();
    }
  });
});
