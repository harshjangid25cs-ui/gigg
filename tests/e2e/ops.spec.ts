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

const TINY_VALID_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64"
);

const E2E_OP = {
  cust: "6a000000-0000-4000-8000-000000000001",
  origWorker: "6b000000-0000-4000-8000-000000000001",
  reworkWorker: "6b000000-0000-4000-8000-000000000002",
  ops: "6c000000-0000-4000-8000-000000000001",
  skill: "6d000000-0000-4000-8000-000000000001",
  service: "6d100000-0000-4000-8000-000000000001",
  jobClaim: "6e000000-0000-4000-8000-000000000001",
  jobDispute: "6e000000-0000-4000-8000-000000000002",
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
    await client.query(`DELETE FROM public.incidents WHERE reporter_id = ANY($1::uuid[])`, [
      [E2E_OP.cust, E2E_OP.origWorker, E2E_OP.reworkWorker, E2E_OP.ops],
    ]);
    await client.query(`DELETE FROM public.refunds WHERE job_id = ANY($1::uuid[])`, [
      [E2E_OP.jobClaim, E2E_OP.jobDispute],
    ]);
    await client.query(`DELETE FROM public.payouts WHERE job_id = ANY($1::uuid[])`, [
      [E2E_OP.jobClaim, E2E_OP.jobDispute],
    ]);
    await client.query(`DELETE FROM public.disputes WHERE job_id = ANY($1::uuid[])`, [
      [E2E_OP.jobClaim, E2E_OP.jobDispute],
    ]);
    await client.query(
      `DELETE FROM public.warranty_claims WHERE job_id = ANY($1::uuid[])`,
      [[E2E_OP.jobClaim, E2E_OP.jobDispute]]
    );
    await client.query(
      `DELETE FROM public.warranty_holds WHERE job_id = ANY($1::uuid[])`,
      [[E2E_OP.jobClaim, E2E_OP.jobDispute]]
    );
    await client.query(
      `DELETE FROM public.payments WHERE job_id = ANY($1::uuid[])`,
      [[E2E_OP.jobClaim, E2E_OP.jobDispute]]
    );
    await client.query(
      `DELETE FROM public.job_events WHERE job_id = ANY($1::uuid[])`,
      [[E2E_OP.jobClaim, E2E_OP.jobDispute]]
    );
    await client.query(`DELETE FROM public.jobs WHERE id = ANY($1::uuid[])`, [
      [E2E_OP.jobClaim, E2E_OP.jobDispute],
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      E2E_OP.service,
    ]);
    await client.query(`DELETE FROM public.worker_skills WHERE skill_id = $1`, [
      E2E_OP.skill,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [
      E2E_OP.skill,
    ]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`,
      [[E2E_OP.origWorker, E2E_OP.reworkWorker]]
    );
    await client.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [
      [E2E_OP.cust, E2E_OP.origWorker, E2E_OP.reworkWorker, E2E_OP.ops],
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
         ($1, 'E2E Ops Customer', '+919900006601', 'customer'),
         ($2, 'E2E Orig Tech',    '+919900006602', 'worker'),
         ($3, 'E2E Rework Pro',   '+919900006603', 'worker'),
         ($4, 'E2E Ops Admin',    '+919900006604', 'super_admin')`,
      [E2E_OP.cust, E2E_OP.origWorker, E2E_OP.reworkWorker, E2E_OP.ops]
    );

    await client.query(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available) VALUES
         ($1, 'verified', true),
         ($2, 'verified', false)`,
      [E2E_OP.origWorker, E2E_OP.reworkWorker]
    );

    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'e2e_ops_carpentry')`,
      [E2E_OP.skill]
    );
    await client.query(
      `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
         ($1, $2, 'standard'),
         ($3, $2, 'heavy')`,
      [E2E_OP.origWorker, E2E_OP.skill, E2E_OP.reworkWorker]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate)
       VALUES ($1, $2, 'E2E Cabinet Hinge Repair', 'standard', 99.00, 500.00)`,
      [E2E_OP.service, E2E_OP.skill]
    );

    // Job 1: paid_initial within 48h window -> customer files claim + SOS
    await client.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, final_price, completed_at, warranty_expires_at)
       VALUES (
         $1, 'E2EOP01', $2, $3, $4, 'paid_initial',
         '101 Koramangala 4th Block',
         public.ST_SetSRID(public.ST_MakePoint(77.6408, 12.9716), 4326)::public.geography,
         500.00, 500.00, now(), now() + interval '48 hours'
       )`,
      [E2E_OP.jobClaim, E2E_OP.cust, E2E_OP.origWorker, E2E_OP.service]
    );

    const p1 = await client.query<{ id: string }>(
      `INSERT INTO public.payments (job_id, attempt_number, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status, gateway_txn_id)
       VALUES ($1, 1, 500.00, 400.00, 40.00, 60.00, 'paid', 'e2e_op_pay_1')
       RETURNING id`,
      [E2E_OP.jobClaim]
    );
    await client.query(
      `INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
       VALUES ($1, $2, 40.00, 'held', now() + interval '48 hours')`,
      [E2E_OP.jobClaim, p1.rows[0].id]
    );

    // Job 2: in_progress -> customer opens dispute with R2 evidence
    await client.query(
      `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
       VALUES (
         $1, 'E2EOP02', $2, $3, $4, 'in_progress',
         '202 HSR Sector 2',
         public.ST_SetSRID(public.ST_MakePoint(77.6408, 12.9716), 4326)::public.geography,
         500.00
       )`,
      [E2E_OP.jobDispute, E2E_OP.cust, E2E_OP.origWorker, E2E_OP.service]
    );
  } finally {
    client.release();
  }
}

test.describe("T17 Disputes, Incidents (SOS) & Ops Console E2E", () => {
  let r2Server: { close: () => Promise<void> } | null = null;

  test.beforeAll(async () => {
    r2Server = await startLoopbackR2Server(E2E_R2_PORT);
  });

  test.beforeEach(async () => {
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

  test("unauthenticated and non-ops users are denied /ops and /api/ops/** routes", async ({
    browser,
    request,
  }) => {
    const resUnauth = await request.get("/api/ops/claims");
    expect(resUnauth.status()).toBe(401);

    const custContext = await browser.newContext();
    try {
      await custContext.addCookies([
        {
          name: SESSION_COOKIE_NAME,
          value: signSessionToken(
            {
              userId: E2E_OP.cust,
              role: "customer",
              expSeconds: Math.floor(Date.now() / 1000) + 3600,
            },
            E2E_SECRET
          ),
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      const p = await custContext.newPage();
      await p.goto("/ops");
      await expect(
        p.getByRole("heading", { name: "Access restricted" })
      ).toBeVisible();

      const apiRes = await custContext.request.get("/api/ops/claims");
      expect(apiRes.status()).toBe(403);
    } finally {
      await custContext.close();
    }
  });

  test("customer files R2 claim + dispute + SOS -> ops reviews R2 evidence, approves & assigns/completes rework, resolves dispute, and closes SOS", async ({
    browser,
  }) => {
    const now = Math.floor(Date.now() / 1000);
    const makeCookie = (
      userId: string,
      role: "customer" | "super_admin"
    ) => ({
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
    const opsContext = await browser.newContext();

    try {
      await custContext.addCookies([makeCookie(E2E_OP.cust, "customer")]);
      await opsContext.addCookies([makeCookie(E2E_OP.ops, "super_admin")]);

      const custPage = await custContext.newPage();
      const opsPage = await opsContext.newPage();

      // 1. Customer opens Job 1 (paid_initial) -> logs SOS + files warranty claim with R2 photo
      await custPage.setViewportSize({ width: 360, height: 640 });
      await custPage.goto(`/jobs/${E2E_OP.jobClaim}`);

      await custPage.getByTestId("job-sos-button").click();
      await custPage
        .locator("#incident-desc-input")
        .fill("Urgent E2E SOS incident");
      await custPage
        .getByRole("button", { name: "Confirm Incident Report" })
        .click();
      await expect(
        custPage.getByText(
          "Safety incident logged with Operations for priority review."
        )
      ).toBeVisible();

      await custPage
        .getByRole("button", { name: "File Warranty Claim" })
        .click();
      await custPage
        .locator("#claim-reason-input")
        .fill("Cabinet door hinge came loose again");
      await custPage.locator("#claim-photo-input").setInputFiles({
        name: "hinge.jpg",
        mimeType: "image/jpeg",
        buffer: TINY_VALID_JPEG,
      });
      await custPage
        .getByRole("button", { name: "Submit Warranty Claim" })
        .click();
      await expect(
        custPage.getByTestId("job-warranty-claim-summary")
      ).toBeVisible();

      // 2. Customer opens Job 2 (in_progress) -> opens dispute with R2 evidence photo
      await custPage.goto(`/jobs/${E2E_OP.jobDispute}`);
      await custPage.getByRole("button", { name: "Open Dispute" }).click();
      await custPage
        .locator("#dispute-reason-input")
        .fill("Worker left cabinetry disassembled");
      await custPage.locator("#dispute-photo-input").setInputFiles({
        name: "dispute.jpg",
        mimeType: "image/jpeg",
        buffer: TINY_VALID_JPEG,
      });
      await custPage.getByRole("button", { name: "Submit Dispute" }).click();
      await expect(custPage.getByTestId("job-dispute-summary")).toBeVisible();

      // 3. Ops opens /ops at 320px/360px (cards + axe), then 1280px (table + axe)
      await opsPage.setViewportSize({ width: 320, height: 568 });
      await opsPage.goto("/ops");
      await expect(
        opsPage.getByRole("heading", { name: "Operations Console" })
      ).toBeVisible();
      const overflow320 = await opsPage.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth
      );
      expect(overflow320).toBe(false);

      await opsPage.setViewportSize({ width: 360, height: 640 });
      const axe360 = await new AxeBuilder({ page: opsPage })
        .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
        .analyze();
      expect(
        axe360.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        )
      ).toEqual([]);

      // Switch to desktop 1280px for full ops table + actions + axe check
      await opsPage.setViewportSize({ width: 1280, height: 800 });
      const axe1280 = await new AxeBuilder({ page: opsPage })
        .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
        .analyze();
      expect(
        axe1280.violations.filter(
          (v) => v.impact === "serious" || v.impact === "critical"
        )
      ).toEqual([]);

      // Preview R2 claim evidence via /api/files/sign-read
      const previewClaimBtn = opsPage
        .locator("table")
        .getByRole("button", { name: "Preview Photo Evidence" })
        .first();
      await previewClaimBtn.click();
      const claimImg = opsPage
        .locator("table")
        .locator('img[alt="Claim evidence for E2EOP01"]');
      await expect(claimImg).toBeVisible();
      await expect
        .poll(() =>
          claimImg.evaluate((el) => (el as HTMLImageElement).naturalWidth)
        )
        .toBeGreaterThan(0);

      // Approve claim -> select E2E Rework Pro -> Assign Rework -> Complete Rework (₹90)
      await opsPage
        .locator("table")
        .getByRole("button", { name: "Approve Claim" })
        .first()
        .click();
      await expect(
        opsPage.getByText(
          "Claim approved. Select a verified worker below to assign rework."
        )
      ).toBeVisible();

      const workerSelect = opsPage.locator("table select").first();
      await workerSelect.selectOption(E2E_OP.reworkWorker);
      await opsPage
        .locator("table")
        .getByRole("button", { name: "Assign Rework" })
        .first()
        .click();
      await expect(
        opsPage.getByText(
          "Rework worker assigned and hold forfeited for rework."
        )
      ).toBeVisible();

      await opsPage.locator("table input[type='number']").first().fill("90");
      await opsPage
        .locator("table")
        .getByRole("button", { name: "Confirm Rework Complete" })
        .first()
        .click();
      await expect(opsPage.getByText(/Rework closed/i)).toBeVisible();

      // Switch to Disputes tab, preview evidence & resolve
      await opsPage
        .getByRole("tab", { name: /Disputes \(/i })
        .click();
      await opsPage
        .locator("table")
        .getByRole("button", { name: "Preview Photo Evidence" })
        .first()
        .click();
      const dispImg = opsPage
        .locator("table")
        .locator('img[alt="Dispute evidence for E2EOP02"]');
      await expect(dispImg).toBeVisible();

      await opsPage
        .locator("table input[type='text']")
        .first()
        .fill("Closed with inspection settlement");
      await opsPage
        .locator("table")
        .getByRole("button", { name: "Resolve Dispute" })
        .first()
        .click();
      await expect(opsPage.getByText("Dispute resolved and job closed.")).toBeVisible();

      // Switch to Incidents / SOS tab and resolve SOS incident
      await opsPage
        .getByRole("tab", { name: /Incidents \/ SOS \(/i })
        .click();
      await expect(
        opsPage.locator("table").getByText("Urgent E2E SOS incident")
      ).toBeVisible();
      await opsPage
        .locator("table")
        .getByRole("button", { name: "Resolve Incident" })
        .first()
        .click();
      await expect(opsPage.getByText("Incident marked as resolved.")).toBeVisible();
    } finally {
      await custContext.close();
      await opsContext.close();
    }
  });
});
