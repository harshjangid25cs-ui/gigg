import { Readable } from "node:stream";
import type http from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import { createUpdatePlatformSettingsHandler } from "@/lib/api/handlers/admin";
import { createGetOpsWhatsappHandler } from "@/lib/api/handlers/ops-whatsapp";
import { getArrivalOtpSecret, getRazorpayCheckoutKeyId } from "@/lib/env";
import {
  buildDocumentCsp,
  isRazorpayCheckoutConfigured,
  resolveR2CspOrigins,
} from "@/lib/security-headers";
import {
  handleWorkerRequest,
  resetWorkerRateLimits,
} from "../../wa-worker/src/server.js";

const SECRET_A = "arrival-otp-secret-unit-test-32chars!!";
const SECRET_B = "session-signing-secret-unit-test-32ch!";
const WORKER_SECRET = "wa-worker-pass-b-secret-32-chars!";

describe("Hardening Pass B Unit Guards", () => {
  beforeEach(() => {
    resetWorkerRateLimits();
  });

  it("decouples ARRIVAL_OTP_SECRET from SESSION_SIGNING_SECRET and fails closed outside test mode", () => {
    expect(
      getArrivalOtpSecret({
        NODE_ENV: "production",
        ARRIVAL_OTP_SECRET: SECRET_A,
        SESSION_SIGNING_SECRET: SECRET_B,
      })
    ).toBe(SECRET_A);

    expect(
      getArrivalOtpSecret({
        NODE_ENV: "production",
        SESSION_SIGNING_SECRET: SECRET_B,
      })
    ).toBeNull();

    expect(
      getArrivalOtpSecret({
        NODE_ENV: "development",
        SESSION_SIGNING_SECRET: SECRET_B,
      })
    ).toBeNull();

    expect(
      getArrivalOtpSecret({
        NODE_ENV: "test",
        ARRIVAL_OTP_SECRET: "too-short",
        SESSION_SIGNING_SECRET: SECRET_B,
      })
    ).toBeNull();

    expect(
      getArrivalOtpSecret({
        NODE_ENV: "test",
        SESSION_SIGNING_SECRET: SECRET_B,
      })
    ).toBe(SECRET_B);
  });

  it("builds strict per-request nonce CSP allowing R2 loopback, data: QRs, and optional Razorpay", () => {
    const origins = resolveR2CspOrigins({
      R2_ENDPOINT_OVERRIDE: "http://127.0.0.1:3006/bucket",
      R2_ACCOUNT_ID: "acct123",
    });
    expect(origins).not.toContain("https://*.r2.cloudflarestorage.com");
    expect(origins).toContain("http://127.0.0.1:3006");
    expect(origins).toContain("https://acct123.r2.cloudflarestorage.com");

    const fallbackOrigins = resolveR2CspOrigins({});
    expect(fallbackOrigins).toContain("https://*.r2.cloudflarestorage.com");

    const b2Origins = resolveR2CspOrigins({
      R2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com/bucket",
    });
    expect(b2Origins).toEqual(["https://s3.us-west-004.backblazeb2.com"]);

    const cspB2 = buildDocumentCsp({
      nonce: "abc123nonce",
      isDev: false,
      isHttps: true,
      envSource: { R2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com" },
    });
    expect(cspB2).toContain("img-src 'self' data: blob: https://s3.us-west-004.backblazeb2.com");
    expect(cspB2).toContain("connect-src 'self' https://s3.us-west-004.backblazeb2.com");

    const cspNoRazorpay = buildDocumentCsp({
      nonce: "abc123nonce",
      isDev: false,
      isHttps: false,
      envSource: { R2_ENDPOINT_OVERRIDE: "http://127.0.0.1:3006" },
    });
    expect(cspNoRazorpay).toContain("script-src 'self' 'nonce-abc123nonce' 'strict-dynamic'");
    expect(cspNoRazorpay).not.toContain("'unsafe-eval'");
    expect(cspNoRazorpay).not.toContain("checkout.razorpay.com");
    expect(cspNoRazorpay).not.toContain("upgrade-insecure-requests");
    expect(cspNoRazorpay).toContain("img-src 'self' data: blob:");
    expect(cspNoRazorpay).toContain("http://127.0.0.1:3006");

    expect(
      isRazorpayCheckoutConfigured({
        NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_123",
        RAZORPAY_KEY_ID: "rzp_test_123",
        RAZORPAY_KEY_SECRET: "sec_123",
      })
    ).toBe(true);

    const cspWithRazorpay = buildDocumentCsp({
      nonce: "abc123nonce",
      isDev: false,
      isHttps: true,
      envSource: {
        NEXT_PUBLIC_RAZORPAY_KEY_ID: "rzp_test_123",
        RAZORPAY_KEY_ID: "rzp_test_123",
        RAZORPAY_KEY_SECRET: "sec_123",
      },
    });
    expect(cspWithRazorpay).toContain("https://checkout.razorpay.com");
    expect(cspWithRazorpay).toContain("upgrade-insecure-requests");
  });

  it("formats 429 rate_limited errors with Retry-After header", async () => {
    const res = apiErrorResponse(
      new HttpApiError(
        429,
        "rate_limited",
        "Too many requests",
        { retry_after_seconds: 42 },
        { "Retry-After": "42" }
      )
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("rate_limited");
  });

  it("omits workerUrl from GET /api/ops/whatsapp across online and offline states", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ status: "CONNECTED", phone: "919829000111" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:4100"));

    try {
      const verifier = {
        async verifySession() {
          return {
            userId: "11111111-1111-4111-8111-111111111111",
            role: "super_admin",
          };
        },
      };

      const handler = createGetOpsWhatsappHandler({
        verifier,
        envSource: {
          WA_WORKER_URL: "http://10.0.0.55:4100",
          WA_WORKER_SECRET: WORKER_SECRET,
        },
      });

      const onlineRes = await handler(new Request("http://localhost/api/ops/whatsapp"));
      expect(onlineRes.status).toBe(200);
      const onlineJson = (await onlineRes.json()) as Record<string, unknown>;
      expect(onlineJson.workerUrl).toBeUndefined();
      expect(JSON.stringify(onlineJson)).not.toContain("10.0.0.55:4100");

      const offlineRes = await handler(new Request("http://localhost/api/ops/whatsapp"));
      expect(offlineRes.status).toBe(200);
      const offlineJson = (await offlineRes.json()) as Record<string, unknown>;
      expect(offlineJson.state).toBe("offline");
      expect(offlineJson.workerUrl).toBeUndefined();
      expect(JSON.stringify(offlineJson)).not.toContain("10.0.0.55:4100");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("blocks setting active_payment_gateway='razorpay' when live checkout credentials are absent", async () => {
    expect(getRazorpayCheckoutKeyId({})).toBeNull();

    const handler = createUpdatePlatformSettingsHandler({
      verifier: {
        async verifySession() {
          return {
            userId: "11111111-1111-4111-8111-111111111111",
            role: "super_admin",
          };
        },
      },
      envSource: {},
    });

    const res = await handler(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active_payment_gateway: "razorpay" }),
      })
    );
    expect(res.status).toBe(422);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe("rule_violation");
  });

  it("sanitizes wa-worker error responses and enforces in-process rate limits", async () => {
    async function invoke(method: string, url: string, rawBody?: string) {
      const req = Readable.from(
        rawBody !== undefined ? [Buffer.from(rawBody, "utf8")] : []
      ) as unknown as http.IncomingMessage;
      req.method = method;
      req.url = url;
      req.headers = { authorization: `Bearer ${WORKER_SECRET}` };

      let statusCode = 0;
      let headers: Record<string, string> = {};
      let rawOut = "";
      const res = {
        writeHead(code: number, hdrs?: Record<string, string>) {
          statusCode = code;
          headers = hdrs ?? {};
          return this;
        },
        end(chunk?: string | Buffer) {
          if (chunk) {
            rawOut += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          }
          return this;
        },
      } as unknown as http.ServerResponse;

      await handleWorkerRequest(req, res, {
        secret: WORKER_SECRET,
        wa: {
          state: () => ({ status: "DISCONNECTED", phone: null, qrDataUrl: null, pairingCode: null }),
          linkWithQr: async () => {
            throw new Error("internal stack: /secret/path/creds.json corrupted");
          },
          linkWithPairingCode: async () => "1234-5678",
          logout: async () => {},
          send: async () => ({ ok: true }),
        },
      });

      return {
        status: statusCode,
        headers,
        json: rawOut ? (JSON.parse(rawOut) as Record<string, unknown>) : {},
      };
    }

    const badJson = await invoke("POST", "/send", "{invalid-json");
    expect(badJson.status).toBe(400);
    expect(badJson.json.error).toBe("invalid_json");

    // 1..10 trigger linkWithQr error -> sanitized error without internal details; 11th hits 429 rate limit
    for (let i = 0; i < 10; i++) {
      const res = await invoke("POST", "/link/qr", "{}");
      expect(res.status).toBe(500);
      expect(res.json.error).toBe("worker_request_failed");
      expect(JSON.stringify(res.json)).not.toContain("/secret/path");
    }

    const limited = await invoke("POST", "/link/qr", "{}");
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe("rate_limited");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });
});
