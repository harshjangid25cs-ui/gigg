import { describe, expect, it } from "vitest";
import { formatRupees, formatRupeesFromPaise, rupeesToPaise } from "@/lib/format";
import {
  createSignedCookieAuthVerifier,
  SESSION_COOKIE_NAME,
  signSessionToken,
  verifySessionToken,
} from "@/lib/auth";
import { mapApiError } from "@/lib/api/errors";
import {
  cancelJobBodySchema,
  createJobBodySchema,
  jobStatusSchema,
} from "@/lib/api/handlers/jobs";

const TEST_SECRET = "t08-unit-test-hmac-signing-secret-32-chars";
const SVC_ID = "11111111-1111-4111-8111-111111111111";
const CUST_ID = "22222222-2222-4222-8222-222222222222";

describe("T08 Booking Unit Tests", () => {
  describe("createJobBodySchema & cancelJobBodySchema", () => {
    it("accepts valid direct booking and rejects price/status tampering", () => {
      const valid = createJobBodySchema.safeParse({
        service_id: SVC_ID,
        location: { lat: 12.9716, lng: 77.6408 },
        service_address: "Flat 402, Indiranagar, Bengaluru",
      });
      expect(valid.success).toBe(true);

      // Unknown fields (base_price, final_price, customer_id) rejected strictly
      const tampered = createJobBodySchema.safeParse({
        service_id: SVC_ID,
        location: { lat: 12.9716, lng: 77.6408 },
        service_address: "Flat 402",
        base_price: 1,
      });
      expect(tampered.success).toBe(false);

      // Out-of-bounds coordinates rejected
      expect(
        createJobBodySchema.safeParse({
          service_id: SVC_ID,
          location: { lat: 95, lng: 77.64 },
          service_address: "Bad lat",
        }).success
      ).toBe(false);
      expect(
        createJobBodySchema.safeParse({
          service_id: SVC_ID,
          location: { lat: 12.97, lng: -181 },
          service_address: "Bad lng",
        }).success
      ).toBe(false);
    });

    it("validates cancelJobBodySchema and jobStatusSchema strictly", () => {
      expect(cancelJobBodySchema.safeParse({ reason: "Plans changed" }).success).toBe(true);
      expect(cancelJobBodySchema.safeParse({ reason: "   " }).success).toBe(false);
      expect(cancelJobBodySchema.safeParse({ reason: "ok", status: "closed" }).success).toBe(false);

      expect(jobStatusSchema.safeParse("open").success).toBe(true);
      expect(jobStatusSchema.safeParse("claimed").success).toBe(false);
    });
  });

  describe("Rupee / Paise Formatting", () => {
    it("formats integer paise into en-IN rupee currency cleanly", () => {
      expect(rupeesToPaise("500.00")).toBe(50000);
      expect(rupeesToPaise("525.5")).toBe(52550);
      expect(formatRupeesFromPaise(50000)).toBe("₹500");
      expect(formatRupeesFromPaise(52550)).toBe("₹525.50");
      expect(formatRupeesFromPaise(12500000)).toBe("₹1,25,000");
      expect(formatRupees("1499.00")).toBe("₹1,499");
    });
  });

  describe("HMAC-SHA256 Signed Cookie Session Verifier", () => {
    it("signs and verifies valid cookie tokens and fails closed on missing secret, bad signature, or expiry", async () => {
      const now = Math.floor(Date.now() / 1000);
      const token = signSessionToken(
        { userId: CUST_ID, role: "customer", expSeconds: now + 3600 },
        TEST_SECRET
      );

      expect(verifySessionToken(token, TEST_SECRET, now)).toEqual({
        userId: CUST_ID,
        role: "customer",
      });

      // Unset / short secret -> fail-closed null
      expect(verifySessionToken(token, undefined, now)).toBeNull();
      expect(verifySessionToken(token, "too-short", now)).toBeNull();

      // Expired token -> null
      expect(verifySessionToken(token, TEST_SECRET, now + 3600)).toBeNull();

      // Tampered signature or payload -> null
      const [payloadB64, sigB64] = token.split(".");
      const tamperedSig = `${payloadB64}.${sigB64!.slice(0, -1)}${sigB64!.endsWith("a") ? "b" : "a"}`;
      expect(verifySessionToken(tamperedSig, TEST_SECRET, now)).toBeNull();

      const adminPayload = Buffer.from(
        JSON.stringify({ sub: CUST_ID, role: "super_admin", exp: now + 3600 }),
        "utf8"
      ).toString("base64url");
      expect(verifySessionToken(`${adminPayload}.${sigB64}`, TEST_SECRET, now)).toBeNull();

      // Verifier from Request ignores spoofed client headers and requires valid cookie + secret
      const unsetVerifier = createSignedCookieAuthVerifier({});
      const reqWithCookie = new Request("http://localhost/api/jobs", {
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${token}`,
          "x-user-id": CUST_ID,
          "x-role": "super_admin",
        },
      });
      expect(await unsetVerifier.verifySession(reqWithCookie)).toBeNull();

      const activeVerifier = createSignedCookieAuthVerifier({
        SESSION_SIGNING_SECRET: TEST_SECRET,
      });
      expect(await activeVerifier.verifySession(reqWithCookie)).toEqual({
        userId: CUST_ID,
        role: "customer",
      });
    });
  });

  describe("T08 Error Mappings", () => {
    it("maps booking Postgres codes to 422/409/403 cleanly", () => {
      expect(
        mapApiError({ code: "P0001", message: "service_inactive: inactive" })
      ).toMatchObject({ status: 422, code: "rule_violation" });

      expect(
        mapApiError({ code: "P0001", message: "drive_skill_mismatch: wrong skill" })
      ).toMatchObject({ status: 422, code: "rule_violation" });

      expect(
        mapApiError({ code: "P0001", message: "invalid_location: out of bounds" })
      ).toMatchObject({ status: 422, code: "rule_violation" });

      expect(
        mapApiError({ code: "P0001", message: "drive_not_collecting: open" })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError({ code: "42501", message: "not_approved_member: pending" })
      ).toMatchObject({ status: 403, code: "forbidden" });
    });
  });
});
