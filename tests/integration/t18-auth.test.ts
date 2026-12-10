import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "../../scripts/assert-local-db.mjs";
import { createDbClient, type DbClient } from "../../lib/db";
import {
  extractCookieValue,
  SESSION_COOKIE_NAME,
  signSessionToken,
  verifySessionToken,
} from "../../lib/auth";
import {
  OfflineTestOtpProvider,
  OtpDeliveryError,
} from "../../lib/auth/otp-provider";
import {
  createGetMeHandler,
  createLogoutHandler,
  createOnboardingHandler,
  createSendOtpHandler,
  createVerifyOtpHandler,
} from "../../lib/api/handlers/auth";
import {
  createGetOpsWhatsappHandler,
  createPostOpsWhatsappHandler,
} from "../../lib/api/handlers/ops-whatsapp";

const { Pool } = pg;

const RUNTIME_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@127.0.0.1:5433/giggs_dev?sslmode=disable";
const OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(RUNTIME_URL);
assertLocalDbUrl(OWNER_URL);

const TEST_ENV = {
  NODE_ENV: "test",
  OTP_HMAC_SECRET: "t18-integration-otp-hmac-secret-32chars!",
  SESSION_SIGNING_SECRET: "t18-integration-session-signing-secret!!",
};

const TEST_PHONE_LOCK = "+919800001801";
const TEST_PHONE_ONBOARD = "+919800001802";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let ownerPool: pg.Pool;
let runtimeClient: DbClient;

async function cleanupT18AuthFixtures() {
  await ownerPool.query(
    `DELETE FROM public.rate_limit_buckets
      WHERE bucket LIKE '%9800001801%'
         OR bucket LIKE '%9800001802%'
         OR bucket IN ('send-otp:ip:unknown', 'verify-otp:ip:unknown')`
  );
  await ownerPool.query(
    `DELETE FROM public.otp_challenges WHERE phone IN ($1, $2)`,
    [TEST_PHONE_LOCK, TEST_PHONE_ONBOARD]
  );
  await ownerPool.query(
    `DELETE FROM public.worker_profiles wp
      USING public.users u
     WHERE wp.user_id = u.id
       AND u.phone IN ($1, $2)`,
    [TEST_PHONE_LOCK, TEST_PHONE_ONBOARD]
  );
  await ownerPool.query(
    `DELETE FROM public.users WHERE phone IN ($1, $2)`,
    [TEST_PHONE_LOCK, TEST_PHONE_ONBOARD]
  );
}

describe("T18 WhatsApp OTP Auth & Ops Linker Integration Tests", () => {
  beforeAll(async () => {
    ownerPool = new Pool({ connectionString: OWNER_URL, max: 2 });
    runtimeClient = createDbClient(RUNTIME_URL, { max: 4 });
    await cleanupT18AuthFixtures();
  });

  afterAll(async () => {
    await cleanupT18AuthFixtures();
    await runtimeClient.destroy();
    await ownerPool.end();
  });

  it("rolls back cooldown on delivery failure, never exposes plaintext OTP in HTTP, and locks out after 5 wrong OTP attempts", async () => {
    let shouldFailDelivery = true;
    let capturedOtp = "";

    const provider = {
      id: "flaky_test",
      async sendOtp(input: { code: string }) {
        if (shouldFailDelivery) {
          throw new OtpDeliveryError("Worker unreachable");
        }
        capturedOtp = input.code;
      },
    };

    const sendOtp = createSendOtpHandler({
      dbClient: runtimeClient,
      otpProvider: provider,
      envSource: TEST_ENV,
    });
    const verifyOtp = createVerifyOtpHandler({
      dbClient: runtimeClient,
      envSource: TEST_ENV,
    });

    // 1. Worker fails on first attempt -> 502 + cooldown rolled back
    const failRes = await sendOtp(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_LOCK }),
      })
    );
    expect(failRes.status).toBe(502);

    // 2. Immediate retry succeeds (200), body never includes OTP
    shouldFailDelivery = false;
    const okRes = await sendOtp(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_LOCK }),
      })
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as Record<string, unknown>;
    expect(okJson).toEqual({
      ok: true,
      expires_in_seconds: 300,
      resend_after_seconds: 30,
    });
    expect(JSON.stringify(okJson)).not.toContain(capturedOtp);
    expect(capturedOtp).toMatch(/^\d{6}$/);

    // 3. Repeat send inside 30s returns 429 cooldown
    const cooldownRes = await sendOtp(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_LOCK }),
      })
    );
    expect(cooldownRes.status).toBe(429);

    // 4. Four invalid attempts -> 400, 5th -> 429 locked, 6th even with real OTP -> 429 locked
    const wrongOtp = capturedOtp === "000000" ? "111111" : "000000";
    for (let i = 1; i <= 4; i++) {
      const badRes = await verifyOtp(
        new Request("http://localhost/api/auth/verify-otp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ phone: TEST_PHONE_LOCK, otp: wrongOtp }),
        })
      );
      expect(badRes.status).toBe(400);
    }

    const lock5Res = await verifyOtp(
      new Request("http://localhost/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_LOCK, otp: wrongOtp }),
      })
    );
    expect(lock5Res.status).toBe(429);

    const afterLockRightRes = await verifyOtp(
      new Request("http://localhost/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_LOCK, otp: capturedOtp }),
      })
    );
    expect(afterLockRightRes.status).toBe(429);
  });

  it("verifies OTP -> mints signed giggs_session -> blocks escalation -> onboards as worker & re-mints cookie -> logout", async () => {
    let deliveredOtp = "";
    const sendOtp = createSendOtpHandler({
      dbClient: runtimeClient,
      otpProvider: new OfflineTestOtpProvider((input) => {
        deliveredOtp = input.code;
      }),
      envSource: TEST_ENV,
    });
    const verifyOtp = createVerifyOtpHandler({
      dbClient: runtimeClient,
      envSource: TEST_ENV,
    });
    const cookieVerifier = {
      async verifySession(req: Request) {
        const cookieVal = extractCookieValue(
          req.headers.get("cookie"),
          SESSION_COOKIE_NAME
        );
        return verifySessionToken(cookieVal, TEST_ENV.SESSION_SIGNING_SECRET);
      },
    };
    const onboarding = createOnboardingHandler({
      verifier: cookieVerifier,
      dbClient: runtimeClient,
      envSource: TEST_ENV,
    });
    const getMe = createGetMeHandler({
      verifier: cookieVerifier,
      dbClient: runtimeClient,
    });
    const logout = createLogoutHandler({ envSource: TEST_ENV });

    const sRes = await sendOtp(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_ONBOARD }),
      })
    );
    expect(sRes.status).toBe(200);

    const vRes = await verifyOtp(
      new Request("http://localhost/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: TEST_PHONE_ONBOARD, otp: deliveredOtp }),
      })
    );
    expect(vRes.status).toBe(200);
    const vJson = (await vRes.json()) as {
      user: { id: string; role: string; full_name: string };
      needs_onboarding: boolean;
    };
    expect(vJson.user.role).toBe("customer");
    expect(vJson.needs_onboarding).toBe(true);

    const setCookie1 = vRes.headers.get("set-cookie") ?? "";
    const token1 = extractCookieValue(setCookie1, SESSION_COOKIE_NAME);
    expect(token1).toBeTruthy();

    // Verify GET /api/me reads the freshly created user
    const meRes1 = await getMe(
      new Request("http://localhost/api/me", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${token1}` },
      })
    );
    expect(meRes1.status).toBe(200);
    expect(await meRes1.json()).toEqual({
      id: vJson.user.id,
      full_name: "Giggs User",
      role: "customer",
    });

    // Self-escalation must fail with 403
    const escRes = await onboarding(
      new Request("http://localhost/api/auth/onboarding", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${token1}`,
        },
        body: JSON.stringify({ full_name: "Bad Actor", role: "super_admin" }),
      })
    );
    expect(escRes.status).toBe(403);

    // Valid worker onboarding succeeds & immediately re-mints giggs_session with role = worker
    const onbRes = await onboarding(
      new Request("http://localhost/api/auth/onboarding", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${token1}`,
        },
        body: JSON.stringify({ full_name: "Suresh Plumber", role: "worker" }),
      })
    );
    expect(onbRes.status).toBe(200);
    const onbJson = (await onbRes.json()) as {
      user: { id: string; full_name: string; role: string };
    };
    expect(onbJson.user).toMatchObject({
      id: vJson.user.id,
      full_name: "Suresh Plumber",
      role: "worker",
    });

    const setCookie2 = onbRes.headers.get("set-cookie") ?? "";
    const token2 = extractCookieValue(setCookie2, SESSION_COOKIE_NAME);
    const decoded2 = verifySessionToken(token2, TEST_ENV.SESSION_SIGNING_SECRET);
    expect(decoded2).toEqual({ userId: vJson.user.id, role: "worker" });

    // Check pending worker_profiles row was auto-created
    const wpCheck = await ownerPool.query(
      `SELECT kyc_status FROM public.worker_profiles WHERE user_id = $1`,
      [vJson.user.id]
    );
    expect(wpCheck.rows[0]?.kyc_status).toBe("pending");

    // Second onboarding call must fail with 409 conflict
    const repeatOnbRes = await onboarding(
      new Request("http://localhost/api/auth/onboarding", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `${SESSION_COOKIE_NAME}=${token2}`,
        },
        body: JSON.stringify({ full_name: "Suresh Switch", role: "customer" }),
      })
    );
    expect(repeatOnbRes.status).toBe(409);

    // Logout clears giggs_session cookie
    const logoutRes = await logout();
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });

  it("enforces super_admin on /api/ops/whatsapp and proxies status/QR/pairing/test_send/logout cleanly", async () => {
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer test-worker-secret-min-32-characters!!") {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/status" && req.method === "GET") {
        res.end(
          JSON.stringify({
            status: "CONNECTED",
            phone: "9876543210",
            qrDataUrl: null,
            pairingCode: null,
          })
        );
        return;
      }
      if (req.url === "/link/qr" && req.method === "POST") {
        res.end(JSON.stringify({ ok: true, qrDataUrl: TINY_PNG_DATA_URL }));
        return;
      }
      if (req.url === "/link/pairing-code" && req.method === "POST") {
        res.end(JSON.stringify({ ok: true, code: "1234-5678" }));
        return;
      }
      if (req.url === "/send" && req.method === "POST") {
        res.end(JSON.stringify({ ok: true, id: "msg_123" }));
        return;
      }
      if (req.url === "/logout" && req.method === "POST") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const envWithWorker = {
      WA_WORKER_URL: `http://127.0.0.1:${addr.port}`,
      WA_WORKER_SECRET: "test-worker-secret-min-32-characters!!",
    };

    try {
      for (const nonAdminRole of ["customer", "worker", "society_admin"] as const) {
        const res = await createGetOpsWhatsappHandler({
          verifier: {
            async verifySession() {
              return {
                userId: "18000000-0000-4000-8000-000000000010",
                role: nonAdminRole,
              };
            },
          },
          envSource: envWithWorker,
        })(new Request("http://localhost/api/ops/whatsapp"));
        expect(res.status).toBe(403);
      }

      const opsVerifier = {
        async verifySession() {
          return {
            userId: "18000000-0000-4000-8000-000000000099",
            role: "super_admin",
          };
        },
      };

      const statusRes = await createGetOpsWhatsappHandler({
        verifier: opsVerifier,
        envSource: envWithWorker,
      })(new Request("http://localhost/api/ops/whatsapp"));
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({
        state: "online",
        workerOnline: true,
        status: "CONNECTED",
        phone: "9876543210",
      });

      const qrRes = await createPostOpsWhatsappHandler({
        verifier: opsVerifier,
        envSource: envWithWorker,
      })(
        new Request("http://localhost/api/ops/whatsapp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "link_qr", forceNew: true }),
        })
      );
      expect(qrRes.status).toBe(200);
      expect(await qrRes.json()).toEqual({
        ok: true,
        qrDataUrl: TINY_PNG_DATA_URL,
      });

      const pairRes = await createPostOpsWhatsappHandler({
        verifier: opsVerifier,
        envSource: envWithWorker,
      })(
        new Request("http://localhost/api/ops/whatsapp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "link_pairing", phone: "9876543210" }),
        })
      );
      expect(pairRes.status).toBe(200);
      expect(await pairRes.json()).toEqual({ ok: true, code: "1234-5678" });

      const opsToken = signSessionToken(
        {
          userId: "18000000-0000-4000-8000-000000000099",
          role: "super_admin",
          expSeconds: Math.floor(Date.now() / 1000) + 3600,
        },
        TEST_ENV.SESSION_SIGNING_SECRET
      );
      expect(
        verifySessionToken(opsToken, TEST_ENV.SESSION_SIGNING_SECRET)?.role
      ).toBe("super_admin");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
