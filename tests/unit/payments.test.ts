import { describe, expect, it, vi } from "vitest";
import { mapApiError } from "@/lib/api/errors";
import { createWebhookHandler } from "@/lib/api/handlers/payments";
import type { DbClient } from "@/lib/db";
import { getPaymentEnv, getRazorpayWebhookSecret } from "@/lib/env";
import {
  computeRazorpayWebhookSignature,
  RAZORPAY_EVENT_ID_HEADER,
  RAZORPAY_SIGNATURE_HEADER,
  RazorpayPaymentGateway,
} from "@/lib/payments/razorpay";
import { POST as prodPayPOST } from "@/app/api/jobs/[id]/pay/route";
import { POST as prodWebhookPOST } from "@/app/api/webhooks/[provider]/route";

const PAYMENT_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const WEBHOOK_SECRET = "test-razorpay-webhook-secret-32chars!";

function buildSampleCaptureBody(amount = 50000): string {
  return JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_test_12345",
          order_id: "order_test_12345",
          amount,
          currency: "INR",
          notes: {
            payment_id: PAYMENT_ID,
            job_id: JOB_ID,
          },
        },
      },
    },
  });
}

function makeUnusedDbSpy() {
  const txExecute = vi.fn(async () => {
    throw new Error("DB must not be touched when webhook verification fails");
  });
  const dbClient = {
    db: {
      transaction: () => ({ execute: txExecute }),
    },
  } as unknown as DbClient;
  return { dbClient, txExecute };
}

describe("T12 Payments & Razorpay Gateway Unit Tests", () => {
  const gateway = new RazorpayPaymentGateway();

  describe("Gateway Order Creation (Offline vs Misconfigured)", () => {
    it("creates deterministic Razorpay-shaped offline orders when live keys are unset", async () => {
      const order1 = await gateway.createOrder({
        paymentId: PAYMENT_ID,
        jobId: JOB_ID,
        attemptNumber: 1,
        amountPaise: 50000,
        currency: "INR",
        envSource: {},
      });
      const order2 = await gateway.createOrder({
        paymentId: PAYMENT_ID,
        jobId: JOB_ID,
        attemptNumber: 1,
        amountPaise: 50000,
        currency: "INR",
        envSource: {},
      });

      expect(order1).toEqual(order2);
      expect(order1.id).toMatch(/^order_[0-9a-f]{14}$/);
      expect(order1.provider).toBe("razorpay");
      expect(order1.amount).toBe(50000);
      expect(order1.currency).toBe("INR");
      expect(order1.receipt).toBe(PAYMENT_ID);
      expect(order1.mode).toBe("offline");
      expect(order1.notes).toEqual({
        payment_id: PAYMENT_ID,
        job_id: JOB_ID,
        attempt_number: "1",
      });
    });

    it("rejects partial live credentials and non-positive paise amounts", async () => {
      await expect(
        gateway.createOrder({
          paymentId: PAYMENT_ID,
          jobId: JOB_ID,
          attemptNumber: 1,
          amountPaise: 0,
          currency: "INR",
          envSource: {},
        })
      ).rejects.toThrow();

      await expect(
        gateway.createOrder({
          paymentId: PAYMENT_ID,
          jobId: JOB_ID,
          attemptNumber: 1,
          amountPaise: 50000,
          currency: "INR",
          envSource: { RAZORPAY_KEY_ID: "rzp_test_only_id" },
        })
      ).rejects.toThrow(/Incomplete Razorpay API credentials/);
    });
  });

  describe("Guardrail 1: Raw-Body HMAC-SHA256 Webhook Verification", () => {
    it("accepts exact raw-body signature and rejects 1-byte tamper, altered JSON formatting, missing header, or unset secret", () => {
      const rawBody = buildSampleCaptureBody(50000);
      const validSig = computeRazorpayWebhookSignature(rawBody, WEBHOOK_SECRET);
      const envSource = { RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };

      expect(
        gateway.verifyWebhookSignature({
          rawBody,
          headers: new Headers({
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          }),
          envSource,
        })
      ).toBe(true);

      // 1-byte body tamper
      const tamperedBody = rawBody.replace("50000", "50001");
      expect(
        gateway.verifyWebhookSignature({
          rawBody: tamperedBody,
          headers: new Headers({
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          }),
          envSource,
        })
      ).toBe(false);

      // Re-formatted whitespace (must fail if checked over exact raw bytes)
      const reformatted = JSON.stringify(JSON.parse(rawBody), null, 2);
      expect(
        gateway.verifyWebhookSignature({
          rawBody: reformatted,
          headers: new Headers({
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          }),
          envSource,
        })
      ).toBe(false);

      // 1-hex-char flip in signature
      const flippedChar = validSig[0] === "a" ? "b" : "a";
      const badSig = flippedChar + validSig.slice(1);
      expect(
        gateway.verifyWebhookSignature({
          rawBody,
          headers: new Headers({
            [RAZORPAY_SIGNATURE_HEADER]: badSig,
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          }),
          envSource,
        })
      ).toBe(false);

      // Missing signature header
      expect(
        gateway.verifyWebhookSignature({
          rawBody,
          headers: new Headers({
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          }),
          envSource,
        })
      ).toBe(false);

      // Unset / empty secret fails closed
      expect(
        gateway.verifyWebhookSignature({
          rawBody,
          headers: new Headers({
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
          }),
          envSource: {},
        })
      ).toBe(false);
    });
  });

  describe("Webhook Handler Fail-Closed Before DB", () => {
    it("returns 404 for unknown provider and 400 bad signature without touching DB", async () => {
      const rawBody = buildSampleCaptureBody(50000);
      const validSig = computeRazorpayWebhookSignature(rawBody, WEBHOOK_SECRET);
      const { dbClient, txExecute } = makeUnusedDbSpy();

      const handler = createWebhookHandler({
        dbClient,
        envSource: { RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET },
      });

      const unknownProviderRes = await handler(
        new Request("http://localhost/api/webhooks/stripe", {
          method: "POST",
          body: rawBody,
        }),
        { params: Promise.resolve({ provider: "stripe" }) }
      );
      expect(unknownProviderRes.status).toBe(404);

      const missingSigRes = await handler(
        new Request("http://localhost/api/webhooks/razorpay", {
          method: "POST",
          headers: { [RAZORPAY_EVENT_ID_HEADER]: "evt_1" },
          body: rawBody,
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      );
      expect(missingSigRes.status).toBe(400);
      await expect(missingSigRes.json()).resolves.toMatchObject({
        error: { code: "validation_failed", message: "bad signature" },
      });

      const tamperedRes = await handler(
        new Request("http://localhost/api/webhooks/razorpay", {
          method: "POST",
          headers: {
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          },
          body: rawBody.replace("50000", "50001"),
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      );
      expect(tamperedRes.status).toBe(400);

      const missingEventIdRes = await handler(
        new Request("http://localhost/api/webhooks/razorpay", {
          method: "POST",
          headers: {
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
          },
          body: rawBody,
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      );
      expect(missingEventIdRes.status).toBe(400);

      const unsetSecretHandler = createWebhookHandler({
        dbClient,
        envSource: {},
      });
      const unsetSecretRes = await unsetSecretHandler(
        new Request("http://localhost/api/webhooks/razorpay", {
          method: "POST",
          headers: {
            [RAZORPAY_SIGNATURE_HEADER]: validSig,
            [RAZORPAY_EVENT_ID_HEADER]: "evt_1",
          },
          body: rawBody,
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      );
      expect(unsetSecretRes.status).toBe(400);

      expect(txExecute).not.toHaveBeenCalled();
    });
  });

  describe("Payment Env & Error Mappings & Route Fail-Closed Defaults", () => {
    it("sanitizes payment env validation and maps already_paid / payment not found cleanly", () => {
      expect(getRazorpayWebhookSecret({})).toBeNull();
      expect(getRazorpayWebhookSecret({ RAZORPAY_WEBHOOK_SECRET: "   " })).toBeNull();
      expect(getRazorpayWebhookSecret({ RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET })).toBe(
        WEBHOOK_SECRET
      );
      expect(() => getPaymentEnv({})).toThrow(/Invalid environment variables/);

      expect(
        mapApiError({ code: "P0001", message: `already_paid: job ${JOB_ID} has already been paid` })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError({ code: "P0001", message: `payment not found: ${PAYMENT_ID}` })
      ).toMatchObject({ status: 404, code: "not_found" });
    });

    it("fails closed on default Next.js route exports when cookie or secret is unset", async () => {
      const payRes = await prodPayPOST(
        new Request(`http://localhost/api/jobs/${JOB_ID}/pay`, { method: "POST" }),
        { params: Promise.resolve({ id: JOB_ID }) }
      );
      expect(payRes.status).toBe(401);

      const savedSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
      try {
        const whRes = await prodWebhookPOST(
          new Request("http://localhost/api/webhooks/razorpay", {
            method: "POST",
            headers: {
              [RAZORPAY_SIGNATURE_HEADER]: "a".repeat(64),
              [RAZORPAY_EVENT_ID_HEADER]: "evt_prod_failclosed",
            },
            body: buildSampleCaptureBody(50000),
          }),
          { params: Promise.resolve({ provider: "razorpay" }) }
        );
        expect(whRes.status).toBe(400);
      } finally {
        if (savedSecret !== undefined) {
          process.env.RAZORPAY_WEBHOOK_SECRET = savedSecret;
        }
      }
    });
  });
});
