import { describe, expect, it } from "vitest";
import { mapApiError, HttpApiError } from "@/lib/api/errors";
import { arriveJobBodySchema, completeJobBodySchema } from "@/lib/api/handlers/jobs";
import { setAvailabilityBodySchema } from "@/lib/api/handlers/workers";
import {
  deriveArrivalOtp,
  hashArrivalOtpSha256,
  verifyArrivalOtpHash,
} from "@/lib/otp";
import { assertLoopbackR2Endpoint, createR2Client } from "@/lib/storage";

const TEST_SECRET = "t09-unit-test-hmac-secret-at-least-32-chars";
const JOB_ID = "11111111-1111-4111-8111-111111111111";

describe("T09 Worker Flows Unit Tests", () => {
  describe("Strict Zod 4 Schemas", () => {
    it("validates setAvailabilityBodySchema and rejects unknown fields or invalid coords", () => {
      expect(
        setAvailabilityBodySchema.parse({
          is_available: true,
          location: { lat: 12.9716, lng: 77.6408 },
        })
      ).toEqual({
        is_available: true,
        location: { lat: 12.9716, lng: 77.6408 },
      });

      expect(
        setAvailabilityBodySchema.parse({ is_available: false })
      ).toEqual({ is_available: false });

      expect(() =>
        setAvailabilityBodySchema.parse({
          is_available: true,
          kyc_status: "verified",
        })
      ).toThrow();

      expect(() =>
        setAvailabilityBodySchema.parse({
          is_available: true,
          location: { lat: 95, lng: 77.6 },
        })
      ).toThrow();
    });

    it("validates arriveJobBodySchema (4-digit OTP only) and completeJobBodySchema", () => {
      expect(arriveJobBodySchema.parse({ otp: "0429" })).toEqual({ otp: "0429" });
      expect(() => arriveJobBodySchema.parse({ otp: "123" })).toThrow();
      expect(() => arriveJobBodySchema.parse({ otp: "12ab" })).toThrow();
      expect(() =>
        arriveJobBodySchema.parse({ otp: "1234", worker_id: JOB_ID })
      ).toThrow();

      const validKey = `jobs/${JOB_ID}/after_photo/22222222-2222-4222-8222-222222222222.jpg`;
      expect(
        completeJobBodySchema.parse({ after_photo_path: validKey })
      ).toEqual({ after_photo_path: validKey });
      expect(() =>
        completeJobBodySchema.parse({ after_photo_path: "" })
      ).toThrow();
      expect(() =>
        completeJobBodySchema.parse({
          after_photo_path: validKey,
          final_price: 9999,
        })
      ).toThrow();
    });
  });

  describe("Domain-separated HMAC Arrival OTP & timingSafeEqual Verification", () => {
    it("derives 4-digit OTP per (jobId, claimSeq), rotates across claims, and verifies strictly in constant time", () => {
      const otp1 = deriveArrivalOtp({ jobId: JOB_ID, claimSeq: 1, secret: TEST_SECRET });
      const otp1Repeat = deriveArrivalOtp({ jobId: JOB_ID, claimSeq: 1, secret: TEST_SECRET });
      const otp2 = deriveArrivalOtp({ jobId: JOB_ID, claimSeq: 2, secret: TEST_SECRET });

      expect(otp1).toMatch(/^\d{4}$/);
      expect(otp1Repeat).toBe(otp1);
      expect(otp2).toMatch(/^\d{4}$/);

      const hash1 = hashArrivalOtpSha256(otp1);
      expect(hash1).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyArrivalOtpHash(otp1, hash1)).toBe(true);

      const wrongOtp = otp1 === "0000" ? "0001" : "0000";
      expect(verifyArrivalOtpHash(wrongOtp, hash1)).toBe(false);
      expect(verifyArrivalOtpHash("12", hash1)).toBe(false);
      expect(verifyArrivalOtpHash(otp1, null)).toBe(false);
      expect(verifyArrivalOtpHash(otp1, "short-hex")).toBe(false);

      // Rotating claimSeq should yield an independent domain-separated digest input
      expect(otp1).not.toBe(otp2);
    });
  });

  describe("Guardrail 2: Loopback-only R2_ENDPOINT_OVERRIDE", () => {
    it("allows only http://127.0.0.1:<port> or http://localhost:<port> and rejects remote/https URLs", () => {
      expect(assertLoopbackR2Endpoint("http://127.0.0.1:3006")).toBe(
        "http://127.0.0.1:3006"
      );
      expect(assertLoopbackR2Endpoint("http://localhost:3999/")).toBe(
        "http://localhost:3999"
      );

      expect(() =>
        assertLoopbackR2Endpoint("https://127.0.0.1:3006")
      ).toThrow(/non-http/);
      expect(() =>
        assertLoopbackR2Endpoint("http://example.com:3006")
      ).toThrow(/non-loopback/);
      expect(() =>
        assertLoopbackR2Endpoint("http://127.0.0.1")
      ).toThrow(/port/);

      const loopbackClient = createR2Client({
        R2_ACCOUNT_ID: "e2e-acct",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sk",
        R2_BUCKET_NAME: "giggs-e2e",
        R2_ENDPOINT_OVERRIDE: "http://127.0.0.1:3006",
      });
      expect(loopbackClient.config.forcePathStyle).toBe(true);

      const prodClient = createR2Client({
        R2_ACCOUNT_ID: "prodacct",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sk",
        R2_BUCKET_NAME: "giggs-prod",
      });
      expect(prodClient.config.forcePathStyle).toBeFalsy();
    });
  });

  describe("T09 Error Mappings & Lockout Details", () => {
    it("maps kyc_not_verified -> 422 rule_violation, otp_locked -> 409 conflict, and forwards details", () => {
      expect(
        mapApiError({ code: "P0001", message: "kyc_not_verified: pending" })
      ).toMatchObject({ status: 422, code: "rule_violation" });

      expect(
        mapApiError({ code: "P0001", message: "otp_locked: locked" })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError(
          new HttpApiError(409, "conflict", "Locked", {
            locked_until: "2026-12-01T10:15:00.000Z",
            retry_after_seconds: 900,
          })
        )
      ).toEqual({
        status: 409,
        code: "conflict",
        message: "Locked",
        details: {
          locked_until: "2026-12-01T10:15:00.000Z",
          retry_after_seconds: 900,
        },
      });
    });
  });
});
