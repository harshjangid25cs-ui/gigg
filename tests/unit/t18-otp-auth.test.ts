import { describe, expect, it } from "vitest";
import {
  getOtpHmacSecret,
  getRuntimeEnv,
  getWhatsappWorkerEnv,
} from "@/lib/env";
import {
  generateLoginOtp,
  hashLoginOtp,
  maskIndianPhone,
  normalizeIndianPhone,
} from "@/lib/auth/otp";
import {
  createDefaultOtpProvider,
  OfflineTestOtpProvider,
  OtpTransportUnavailableError,
  WhatsAppWorkerOtpProvider,
} from "@/lib/auth/otp-provider";
import {
  createOnboardingHandler,
  createSendOtpHandler,
  createVerifyOtpHandler,
} from "@/lib/api/handlers/auth";
import {
  createGetOpsWhatsappHandler,
  createPostOpsWhatsappHandler,
  sanitizeQrDataUrl,
} from "@/lib/api/handlers/ops-whatsapp";

const VALID_SECRET = "0123456789abcdef0123456789abcdef";

describe("T18 OTP Auth Env, Crypto & Phone Validation", () => {
  it("fails closed when OTP_HMAC_SECRET or WA_WORKER_SECRET are missing or short while getRuntimeEnv only requires DATABASE_URL", () => {
    expect(getOtpHmacSecret({})).toBeNull();
    expect(getOtpHmacSecret({ OTP_HMAC_SECRET: "too-short" })).toBeNull();
    expect(getOtpHmacSecret({ OTP_HMAC_SECRET: VALID_SECRET })).toBe(
      VALID_SECRET
    );

    expect(getWhatsappWorkerEnv({})).toBeNull();
    expect(() =>
      getWhatsappWorkerEnv({
        WA_WORKER_URL: "https://wa.example.com",
        WA_WORKER_SECRET: "short",
      })
    ).toThrow(/Invalid environment variables/);
    expect(
      getWhatsappWorkerEnv({
        WA_WORKER_URL: "https://wa.example.com/",
        WA_WORKER_SECRET: VALID_SECRET,
      })
    ).toEqual({
      url: "https://wa.example.com",
      secret: VALID_SECRET,
    });

    expect(
      getRuntimeEnv({ DATABASE_URL: "postgres://user:pass@localhost:5433/db" })
    ).toEqual({
      DATABASE_URL: "postgres://user:pass@localhost:5433/db",
    });

    expect(createDefaultOtpProvider({ NODE_ENV: "test" })).toBeInstanceOf(
      OfflineTestOtpProvider
    );
    expect(() =>
      createDefaultOtpProvider({ NODE_ENV: "production" })
    ).toThrow(OtpTransportUnavailableError);
    expect(() =>
      createDefaultOtpProvider({
        NODE_ENV: "production",
        ALLOW_OFFLINE_OTP_DEV: "true",
      })
    ).toThrow(OtpTransportUnavailableError);
    expect(() =>
      createDefaultOtpProvider({ NODE_ENV: "development" })
    ).toThrow(OtpTransportUnavailableError);
    expect(
      createDefaultOtpProvider({
        NODE_ENV: "development",
        ALLOW_OFFLINE_OTP_DEV: "true",
      })
    ).toBeInstanceOf(OfflineTestOtpProvider);
    expect(
      createDefaultOtpProvider({
        WA_WORKER_URL: "http://127.0.0.1:4100",
        WA_WORKER_SECRET: VALID_SECRET,
      })
    ).toBeInstanceOf(WhatsAppWorkerOtpProvider);
  });

  it("normalizes Indian mobile numbers strictly without truncation and masks phones for UI", () => {
    expect(normalizeIndianPhone("9876543210")).toEqual({
      phoneDigits10: "9876543210",
      phoneE164: "+919876543210",
    });
    expect(normalizeIndianPhone("919876543210")).toEqual({
      phoneDigits10: "9876543210",
      phoneE164: "+919876543210",
    });
    expect(normalizeIndianPhone("+91 98765-43210")).toEqual({
      phoneDigits10: "9876543210",
      phoneE164: "+919876543210",
    });

    expect(normalizeIndianPhone("5876543210")).toBeNull();
    expect(normalizeIndianPhone("123456789012345")).toBeNull();
    expect(normalizeIndianPhone("98765")).toBeNull();
    expect(maskIndianPhone("+919876543210")).toBe("+91 ••••• ••210");
  });

  it("generates 6-digit OTPs and fails closed if HMAC secret is short", () => {
    const code = generateLoginOtp();
    expect(code).toMatch(/^\d{6}$/);

    expect(() =>
      hashLoginOtp({
        phoneE164: "+919876543210",
        code,
        secret: "short-secret",
      })
    ).toThrow(/at least 32/);

    const h1 = hashLoginOtp({
      phoneE164: "+919876543210",
      code: "123456",
      secret: VALID_SECRET,
    });
    const h2 = hashLoginOtp({
      phoneE164: "+919876543211",
      code: "123456",
      secret: VALID_SECRET,
    });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(h2);
  });
});

describe("T18 Handler Security Guards (Unit)", () => {
  it("POST /api/auth/send-otp rejects invalid phone and fails closed when OTP_HMAC_SECRET is missing", async () => {
    const handler = createSendOtpHandler({ envSource: {} });

    const badPhoneRes = await handler(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "12345" }),
      })
    );
    expect(badPhoneRes.status).toBe(400);

    const noSecretRes = await handler(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "9876543210" }),
      })
    );
    expect(noSecretRes.status).toBe(500);

    const prodNoWorkerHandler = createSendOtpHandler({
      envSource: { OTP_HMAC_SECRET: VALID_SECRET, NODE_ENV: "production" },
    });
    const prodNoWorkerRes = await prodNoWorkerHandler(
      new Request("http://localhost/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "9876543210" }),
      })
    );
    expect(prodNoWorkerRes.status).toBe(503);
  });

  it("POST /api/auth/verify-otp fails closed when secrets are unset", async () => {
    const handler = createVerifyOtpHandler({ envSource: {} });
    const res = await handler(
      new Request("http://localhost/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "9876543210", otp: "123456" }),
      })
    );
    expect(res.status).toBe(500);
  });

  it("POST /api/auth/onboarding blocks super_admin / society_admin self-assignment with 403", async () => {
    const handler = createOnboardingHandler({
      verifier: {
        async verifySession() {
          return {
            userId: "18000000-0000-4000-8000-000000000001",
            role: "customer",
          };
        },
      },
      envSource: { SESSION_SIGNING_SECRET: VALID_SECRET },
    });

    for (const badRole of ["super_admin", "society_admin"]) {
      const res = await handler(
        new Request("http://localhost/api/auth/onboarding", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            full_name: "Escalation User",
            role: badRole,
          }),
        })
      );
      expect(res.status).toBe(403);
    }
  });

  it("/api/ops/whatsapp rejects non-super_admin with 403, returns graceful unconfigured when WA_WORKER_URL unset, and sanitizes QR URLs", async () => {
    const nonOpsVerifier = {
      async verifySession() {
        return {
          userId: "18000000-0000-4000-8000-000000000002",
          role: "customer",
        };
      },
    };
    const opsVerifier = {
      async verifySession() {
        return {
          userId: "18000000-0000-4000-8000-000000000003",
          role: "super_admin",
        };
      },
    };

    const getDenied = await createGetOpsWhatsappHandler({
      verifier: nonOpsVerifier,
      envSource: {},
    })(new Request("http://localhost/api/ops/whatsapp"));
    expect(getDenied.status).toBe(403);

    const postDenied = await createPostOpsWhatsappHandler({
      verifier: nonOpsVerifier,
      envSource: {},
    })(
      new Request("http://localhost/api/ops/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "link_qr" }),
      })
    );
    expect(postDenied.status).toBe(403);

    const unconfiguredGet = await createGetOpsWhatsappHandler({
      verifier: opsVerifier,
      envSource: {},
    })(new Request("http://localhost/api/ops/whatsapp"));
    expect(unconfiguredGet.status).toBe(200);
    expect(await unconfiguredGet.json()).toMatchObject({
      state: "unconfigured",
      workerOnline: false,
      qrDataUrl: null,
    });

    const unconfiguredPost = await createPostOpsWhatsappHandler({
      verifier: opsVerifier,
      envSource: {},
    })(
      new Request("http://localhost/api/ops/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "link_qr" }),
      })
    );
    expect(unconfiguredPost.status).toBe(503);
    expect(await unconfiguredPost.json()).toMatchObject({
      state: "unconfigured",
    });

    expect(sanitizeQrDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo="
    );
    expect(sanitizeQrDataUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeQrDataUrl("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
  });
});
