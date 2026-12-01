import { describe, expect, it } from "vitest";
import { mapApiError } from "@/lib/api/errors";
import {
  paiseToFixedRupeesString,
  proposeRevisionBodySchema,
  respondRevisionBodySchema,
  validateProposedAmountPaise,
} from "@/lib/api/handlers/revisions";

const JOB_ID = "11111111-1111-4111-8111-111111111111";

describe("T10 Price Revisions Unit Tests", () => {
  describe("Strict Zod 4 Schemas", () => {
    it("accepts valid propose & respond payloads and rejects unknown fields", () => {
      const validKey = `jobs/${JOB_ID}/revision_photo/22222222-2222-4222-8222-222222222222.jpg`;
      expect(
        proposeRevisionBodySchema.parse({
          proposed_amount: 850.5,
          reason: "Extra valve replacement needed",
          photo_path: validKey,
        })
      ).toEqual({
        proposed_amount: 850.5,
        reason: "Extra valve replacement needed",
        photo_path: validKey,
      });

      expect(() =>
        proposeRevisionBodySchema.parse({
          proposed_amount: 850,
          reason: "   ",
        })
      ).toThrow();

      expect(() =>
        proposeRevisionBodySchema.parse({
          proposed_amount: 850,
          reason: "Extra valve",
          final_price: 850,
        })
      ).toThrow();

      expect(respondRevisionBodySchema.parse({ decision: "approve" })).toEqual({
        decision: "approve",
      });
      expect(respondRevisionBodySchema.parse({ decision: "reject" })).toEqual({
        decision: "reject",
      });
      expect(() =>
        respondRevisionBodySchema.parse({ decision: "pending" })
      ).toThrow();
      expect(() =>
        respondRevisionBodySchema.parse({
          decision: "approve",
          final_price: 500,
        })
      ).toThrow();
    });
  });

  describe("Rupee / Paise Amount Validation", () => {
    it("validates positive amounts with at most 2 decimal places and rejects > 2 decimals or out-of-range", () => {
      expect(validateProposedAmountPaise(850)).toBe(85000);
      expect(validateProposedAmountPaise(525.55)).toBe(52555);
      expect(validateProposedAmountPaise(0.01)).toBe(1);
      expect(paiseToFixedRupeesString(52555)).toBe("525.55");
      expect(paiseToFixedRupeesString(50005)).toBe("500.05");

      expect(() => validateProposedAmountPaise(0)).toThrow(/greater than 0/);
      expect(() => validateProposedAmountPaise(-50)).toThrow(/greater than 0/);
      expect(() => validateProposedAmountPaise(500.123)).toThrow(
        /2 decimal places/
      );
      expect(() => validateProposedAmountPaise(100_000_000)).toThrow(
        /at most/
      );
    });
  });

  describe("T10 Error Mappings", () => {
    it("maps already_responded & 23505 unique constraint violations to 409 conflict", () => {
      expect(
        mapApiError({
          code: "P0001",
          message: "already_responded: price revision has already been responded to",
        })
      ).toMatchObject({ status: 409, code: "conflict" });

      expect(
        mapApiError({
          code: "23505",
          message: "duplicate key value violates unique constraint",
        })
      ).toMatchObject({ status: 409, code: "conflict" });
    });
  });
});
