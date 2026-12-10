import { describe, expect, it, vi } from "vitest";
import { HttpApiError } from "@/lib/api/errors";
import { extractClientIp } from "@/lib/api/rate-limit";
import { createFileIncidentHandler } from "@/lib/api/handlers/incidents";
import type { AuthSessionVerifier } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import {
  isOfflinePaymentsAllowed,
  PaymentGatewayUnavailableError,
  RazorpayPaymentGateway,
} from "@/lib/payments/razorpay";
import { dispatchQueuedPayouts } from "@/lib/payments/payout-dispatcher";
import {
  verifyImageMagicBytes,
  verifyUploadedObject,
  type StorageGateway,
} from "@/lib/storage";

const JOB_ID = "c3100000-0000-4000-8000-000000000001";
const FILE_ID = "c3100000-0000-4000-8000-000000000002";
const USER_ID = "c3100000-0000-4000-8000-000000000003";
const INCIDENT_ID = "c3100000-0000-4000-8000-000000000004";

describe("Hardening Pass C Unit Guards", () => {
  it("fails closed in RazorpayPaymentGateway under NODE_ENV=production when credentials are absent", async () => {
    const gateway = new RazorpayPaymentGateway();

    expect(
      isOfflinePaymentsAllowed({
        NODE_ENV: "production",
        ALLOW_OFFLINE_PAYMENTS_DEV: "true",
      })
    ).toBe(false);

    expect(
      isOfflinePaymentsAllowed({
        NODE_ENV: "development",
        ALLOW_OFFLINE_PAYMENTS_DEV: "true",
      })
    ).toBe(true);

    await expect(
      gateway.createOrder({
        paymentId: JOB_ID,
        jobId: JOB_ID,
        attemptNumber: 1,
        amountPaise: 50_000,
        currency: "INR",
        envSource: { NODE_ENV: "production" },
      })
    ).rejects.toBeInstanceOf(PaymentGatewayUnavailableError);

    await expect(
      gateway.createPayout({
        payoutId: JOB_ID,
        jobId: JOB_ID,
        fundAccountId: "fa_test_123",
        accountType: "upi",
        amountPaise: 40_000,
        currency: "INR",
        idempotencyKey: `payout-${JOB_ID}`,
        payoutType: "worker_initial",
        envSource: {
          NODE_ENV: "production",
          ALLOW_OFFLINE_PAYMENTS_DEV: "true",
        },
      })
    ).rejects.toBeInstanceOf(PaymentGatewayUnavailableError);
  });

  it("leaves queued payouts untouched in production when RazorpayX payout credentials are missing", async () => {
    const txSpy = vi.fn();
    const fakeDb = {
      db: {
        transaction: txSpy,
      },
    } as unknown as DbClient;

    const result = await dispatchQueuedPayouts({
      dbClient: fakeDb,
      envSource: { NODE_ENV: "production" },
    });

    expect(result).toEqual({
      claimed: 0,
      dispatched: 0,
      skipped_unverified: 0,
      failed: 0,
    });
    expect(txSpy).not.toHaveBeenCalled();
  });

  it("verifies JPEG/PNG/WebP magic bytes and deletes spoofed uploads with 422", () => {
    expect(
      verifyImageMagicBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), "image/jpeg")
    ).toBe(true);
    expect(
      verifyImageMagicBytes(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "image/png"
      )
    ).toBe(true);
    expect(
      verifyImageMagicBytes(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
        "image/webp"
      )
    ).toBe(true);

    // Spoofed ASCII text claiming JPEG
    const asciiBytes = new TextEncoder().encode("<script>alert(1)</script>");
    expect(verifyImageMagicBytes(asciiBytes, "image/jpeg")).toBe(false);
  });

  it("rejects and deletes an R2 object whose magic bytes do not match declared Content-Type", async () => {
    const deleteSpy = vi.fn(async () => {});
    const storage: StorageGateway = {
      presignPut: async () => "https://example.invalid/put",
      presignGet: async () => "https://example.invalid/get",
      headObject: async () => ({
        exists: true,
        contentType: "image/jpeg",
        contentLength: 128,
      }),
      getObjectPrefix: async () => new TextEncoder().encode("not a real jpeg"),
      deleteObject: deleteSpy,
    };

    const objectKey = `jobs/${JOB_ID}/after_photo/${FILE_ID}.jpg`;

    await expect(
      verifyUploadedObject({
        objectKey,
        expectedJobId: JOB_ID,
        expectedPurpose: "after_photo",
        storage,
      })
    ).rejects.toMatchObject({
      status: 422,
      code: "rule_violation",
    } satisfies Partial<HttpApiError>);

    expect(deleteSpy).toHaveBeenCalledWith(objectKey);
  });

  it("prefers platform proxy headers and ignores spoofable x-forwarded-for in production by default", () => {
    const prodSpoofReq = new Request("https://giggs.in/api/auth/send-otp", {
      headers: {
        "x-forwarded-for": "1.2.3.4",
      },
    });
    expect(extractClientIp(prodSpoofReq, { NODE_ENV: "production" })).toBe("unknown");

    const trustedXffReq = new Request("https://giggs.in/api/auth/send-otp", {
      headers: {
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      },
    });
    expect(
      extractClientIp(trustedXffReq, {
        NODE_ENV: "production",
        TRUSTED_PROXY_HEADER: "x-forwarded-for",
      })
    ).toBe("203.0.113.9");

    const vercelReq = new Request("https://giggs.in/api/auth/send-otp", {
      headers: {
        "x-forwarded-for": "9.9.9.9",
        "x-vercel-forwarded-for": "198.51.100.42",
        "cf-connecting-ip": "198.51.100.99",
      },
    });
    expect(extractClientIp(vercelReq, { NODE_ENV: "production" })).toBe(
      "198.51.100.42"
    );
  });

  it("persists SOS incident (201) even if WhatsApp SOS alert transport fails", async () => {
    const verifier: AuthSessionVerifier = {
      async verifySession() {
        return { userId: USER_ID, role: "customer" };
      },
    };

    const fakeDb = {
      db: {
        transaction() {
          return {
            async execute(cb: (trx: unknown) => Promise<unknown>) {
              const trx = {
                getExecutor() {
                  return {
                    transformQuery: (q: unknown) => q,
                    compileQuery: () => ({ sql: "", parameters: [], query: {} }),
                    executeQuery: async () => ({
                      rows: [{ incident_id: INCIDENT_ID }],
                    }),
                  };
                },
              };
              return cb(trx);
            },
          };
        },
      },
    } as unknown as DbClient;

    const alertMock = vi.fn(async (_message: string) => {
      throw new Error("WA worker down");
    });

    const handler = createFileIncidentHandler({
      verifier,
      dbClient: fakeDb,
      rateLimiter: async () => {},
      sendSosAlert: alertMock,
    });

    const res = await handler(
      new Request("http://localhost/api/incidents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          incident_type: "sos",
          description: "Emergency help needed",
        }),
      })
    );

    expect(res.status).toBe(201);
    const json = (await res.json()) as { incident_id: string };
    expect(json.incident_id).toBe(INCIDENT_ID);
    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(alertMock.mock.calls[0]?.[0]).toContain("GIGGS SOS ALERT");
  });
});
