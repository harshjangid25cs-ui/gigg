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

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const E2E_AUTH = {
  custPhoneDigits: "7900000181",
  custPhoneE164: "+917900000181",
  workerPhoneDigits: "7900000182",
  workerPhoneE164: "+917900000182",
  opsUserId: "18e20000-0000-4000-8000-000000000001",
  opsPhoneE164: "+917900000189",
} as const;

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });

function startLoopbackWhatsappWorker(port: number): Promise<{
  getLastOtp: (phoneDigits10: string) => string | undefined;
  close: () => Promise<void>;
}> {
  const otpsByPhone = new Map<string, string>();
  let workerStatus = "DISCONNECTED";
  let linkedPhone: string | null = null;
  let lastQr: string | null = null;
  let lastPairing: string | null = null;

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${E2E_WA_SECRET}`) {
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw
        ? (JSON.parse(raw) as Record<string, unknown>)
        : {};

      res.setHeader("Content-Type", "application/json");

      if (req.url === "/status" && req.method === "GET") {
        res.end(
          JSON.stringify({
            status: workerStatus,
            phone: linkedPhone,
            qrDataUrl: lastQr,
            pairingCode: lastPairing,
          })
        );
        return;
      }

      if (req.url === "/send" && req.method === "POST") {
        const to = String(body.to ?? "").trim();
        const text = String(body.text ?? "");
        const otpMatch = text.match(/\b(\d{6})\b/);
        if (otpMatch?.[1]) {
          otpsByPhone.set(to, otpMatch[1]);
        }
        res.end(JSON.stringify({ ok: true, id: `e2e_${Date.now()}` }));
        return;
      }

      if (req.url === "/link/qr" && req.method === "POST") {
        workerStatus = "QR_READY";
        lastQr = TINY_PNG_DATA_URL;
        res.end(JSON.stringify({ ok: true, qrDataUrl: TINY_PNG_DATA_URL }));
        return;
      }

      if (req.url === "/link/pairing-code" && req.method === "POST") {
        workerStatus = "PAIRING_CODE_READY";
        lastPairing = "8888-9999";
        linkedPhone = String(body.phone ?? "7900000189");
        res.end(JSON.stringify({ ok: true, code: "8888-9999" }));
        return;
      }

      if (req.url === "/logout" && req.method === "POST") {
        workerStatus = "DISCONNECTED";
        linkedPhone = null;
        lastQr = null;
        lastPairing = null;
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        getLastOtp: (phoneDigits10: string) => otpsByPhone.get(phoneDigits10),
        close: () =>
          new Promise<void>((resClose, rejClose) =>
            server.close((err) => (err ? rejClose(err) : resClose()))
          ),
      });
    });
  });
}

async function cleanupT18E2EFixtures() {
  const phones = [
    E2E_AUTH.custPhoneE164,
    E2E_AUTH.workerPhoneE164,
    E2E_AUTH.opsPhoneE164,
  ];
  await ownerPool.query(`DELETE FROM public.rate_limit_buckets`);
  await ownerPool.query(
    `DELETE FROM public.otp_challenges WHERE phone = ANY($1::varchar[])`,
    [phones]
  );
  await ownerPool.query(
    `DELETE FROM public.worker_profiles wp
      USING public.users u
     WHERE wp.user_id = u.id
       AND (u.phone = ANY($1::varchar[]) OR u.id = $2)`,
    [phones, E2E_AUTH.opsUserId]
  );
  await ownerPool.query(
    `DELETE FROM public.users WHERE phone = ANY($1::varchar[]) OR id = $2`,
    [phones, E2E_AUTH.opsUserId]
  );
}

test.describe("T18 WhatsApp OTP Login, Onboarding, /profile & Ops Linker E2E", () => {
  let waServer: Awaited<ReturnType<typeof startLoopbackWhatsappWorker>>;

  test.beforeAll(async () => {
    await cleanupT18E2EFixtures();
    waServer = await startLoopbackWhatsappWorker(E2E_WA_PORT);
    await ownerPool.query(
      `INSERT INTO public.users (id, full_name, phone, role, onboarded_at)
       VALUES ($1, 'E2E Ops Admin', $2, 'super_admin'::public.app_role, now())`,
      [E2E_AUTH.opsUserId, E2E_AUTH.opsPhoneE164]
    );
  });

  test.afterAll(async () => {
    await cleanupT18E2EFixtures();
    if (waServer) {
      await waServer.close();
    }
    await ownerPool.end();
  });

  test("customer OTP login -> onboarding -> /profile (masked phone, zero 404, axe + responsive) -> logout", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const failedHttpUrls: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && !/\/(drives|messages)\?_rsc=/.test(res.url())) {
        failedHttpUrls.push(`${res.status()} ${res.url()}`);
      }
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.setViewportSize({ width: 360, height: 740 });

    // Unauthenticated /profile prompts sign in and links to /login
    await page.goto("/profile");
    await expect(
      page.getByRole("heading", { name: /Sign in required/i })
    ).toBeVisible();
    await page.getByRole("link", { name: /Sign in with WhatsApp OTP/i }).click();
    await expect(page).toHaveURL(/\/login$/);

    // Accessibility check on /login at 360px
    const loginAxe360 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
      .analyze();
    expect(loginAxe360.violations).toEqual([]);

    // Step 1: request OTP
    await page.getByLabel(/Indian mobile number/i).fill(E2E_AUTH.custPhoneDigits);
    await page.getByRole("button", { name: /Send WhatsApp OTP/i }).click();
    await expect(page.getByLabel(/6-digit verification code/i)).toBeVisible();

    const otp = waServer.getLastOtp(E2E_AUTH.custPhoneDigits);
    expect(otp).toMatch(/^\d{6}$/);

    // Step 2: verify OTP -> redirected to /onboarding
    await page.getByLabel(/6-digit verification code/i).fill(otp!);
    await page.getByRole("button", { name: /Verify & Continue/i }).click();
    await expect(page).toHaveURL(/\/onboarding$/, { timeout: 10000 });

    // Accessibility check on /onboarding at 360px
    const onboardingAxe360 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
      .analyze();
    expect(onboardingAxe360.violations).toEqual([]);

    // Step 3: complete onboarding as customer -> redirected to /profile
    await page.getByLabel(/Full name/i).fill("Aarav Customer");
    await page.getByRole("button", { name: /Complete Setup/i }).click();
    await expect(page).toHaveURL(/\/profile$/, { timeout: 10000 });

    await expect(
      page.getByRole("heading", { name: /Aarav Customer/i })
    ).toBeVisible();
    await expect(page.getByText(/\+91 ••••• ••181/)).toBeVisible();
    // Raw unmasked phone must NEVER be displayed
    await expect(page.locator("body")).not.toContainText(E2E_AUTH.custPhoneDigits);

    // Responsive + Axe checks on /profile at 360px and 1280px
    for (const width of [320, 360, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow, `No horizontal overflow at ${width}px`).toBe(false);
    }

    await page.setViewportSize({ width: 360, height: 740 });
    const profileAxe360 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
      .analyze();
    expect(profileAxe360.violations).toEqual([]);

    await page.setViewportSize({ width: 1280, height: 800 });
    const profileAxe1280 = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
      .analyze();
    expect(profileAxe1280.violations).toEqual([]);

    // Sign out -> redirected to /login & session cleared
    await page.getByRole("button", { name: /Sign Out/i }).click();
    await expect(page).toHaveURL(/\/login$/, { timeout: 10000 });
    await page.goto("/profile");
    await expect(
      page.getByRole("heading", { name: /Sign in required/i })
    ).toBeVisible();

    expect(consoleErrors).toEqual([]);
    expect(failedHttpUrls).toEqual([]);
  });

  test("worker onboarding re-mints giggs_session cookie so /worker and /profile work without re-login", async ({
    page,
  }) => {
    await page.goto("/login");
    await page.getByLabel(/Indian mobile number/i).fill(E2E_AUTH.workerPhoneDigits);
    await page.getByRole("button", { name: /Send WhatsApp OTP/i }).click();
    await expect(page.getByLabel(/6-digit verification code/i)).toBeVisible();

    const otp = waServer.getLastOtp(E2E_AUTH.workerPhoneDigits);
    expect(otp).toMatch(/^\d{6}$/);

    await page.getByLabel(/6-digit verification code/i).fill(otp!);
    await page.getByRole("button", { name: /Verify & Continue/i }).click();
    await expect(page).toHaveURL(/\/onboarding$/, { timeout: 10000 });

    await page.getByLabel(/Full name/i).fill("Vikram Electrician");
    await page.getByRole("radio", { name: /Worker — Provide Services/i }).click();
    await page.getByRole("button", { name: /Complete Setup/i }).click();

    await expect(page).toHaveURL(/\/worker$/, { timeout: 10000 });
    await expect(page.getByText(/KYC verification pending|Worker Dashboard/i).first()).toBeVisible();

    await page.goto("/profile");
    await expect(
      page.getByRole("heading", { name: /Vikram Electrician/i })
    ).toBeVisible();
    await expect(page.getByText(/KYC: pending/i)).toBeVisible();
  });

  test("super_admin uses /ops WhatsApp OTP Linker to generate QR & pairing code", async ({
    context,
    page,
  }) => {
    const opsToken = signSessionToken(
      {
        userId: E2E_AUTH.opsUserId,
        role: "super_admin",
        expSeconds: Math.floor(Date.now() / 1000) + 3600,
      },
      E2E_SECRET
    );

    await context.addCookies([
      {
        name: SESSION_COOKIE_NAME,
        value: opsToken,
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/ops");
    await page.getByRole("tab", { name: /WhatsApp OTP Linker/i }).click();

    await expect(
      page.getByRole("heading", { name: /WhatsApp OTP Sender Linker/i })
    ).toBeVisible();

    await page.getByRole("button", { name: /Generate QR Code/i }).click();
    const qrImg = page.getByRole("img", { name: /WhatsApp Link QR Code/i });
    await expect(qrImg).toBeVisible();
    const qrSrc = await qrImg.getAttribute("src");
    expect(qrSrc).toMatch(/^data:image\/png;base64,/);

    await page.getByLabel(/Sender phone number/i).fill("9876543210");
    await page.getByRole("button", { name: /Generate Pairing Code/i }).click();
    await expect(page.getByText("8888-9999")).toBeVisible();

    const opsWaAxe = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
      .analyze();
    expect(opsWaAxe.violations).toEqual([]);
  });
});
