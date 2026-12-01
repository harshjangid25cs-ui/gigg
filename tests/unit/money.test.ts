import { describe, expect, it } from "vitest";
import { MONEY_CONFIG } from "@/lib/config";
import { paiseToDecimalString } from "@/lib/format";
import {
  computePaymentSplitPaise,
  refundIdempotencyKey,
  resolveAgreedJobTotalPaise,
  reworkWorkerPayoutKey,
  roundHalfUpBpsPaise,
  societyAdminCommissionKey,
  warrantyHoldReleaseKey,
  workerInitialPayoutKey,
} from "@/lib/money";

const PAYMENT_UUID = "11111111-1111-4111-8111-111111111111";
const CLAIM_UUID = "22222222-2222-4222-8222-222222222222";

describe("T11 Money Split Function & Idempotency Keys Unit Tests", () => {
  describe("Worked examples from docs/MONEY_FLOW.md", () => {
    it("splits 500.00 direct job exactly (400.00 worker / 40.00 hold / 60.00 platform)", () => {
      const split = computePaymentSplitPaise({ totalPaise: 50_000 });
      expect(split).toEqual({
        totalPaise: 50_000,
        workerInitialPayoutPaise: 40_000,
        warrantyHoldPaise: 4_000,
        platformGrossFeePaise: 6_000,
        societyAdminCommissionPaise: 0,
        bpsSnapshot: {
          workerShareBps: MONEY_CONFIG.workerShareBps,
          warrantyHoldBps: MONEY_CONFIG.warrantyHoldBps,
          platformFeeBps: MONEY_CONFIG.platformFeeBps,
          societyCommissionBps: 0,
        },
      });
    });

    it("splits 500.00 society drive job with 200 bps commission (10.00 out of platform fee, worker stays 400.00)", () => {
      const split = computePaymentSplitPaise({
        totalPaise: 50_000,
        isDriveJob: true,
        societyCommissionBps: 200,
      });
      expect(split).toEqual({
        totalPaise: 50_000,
        workerInitialPayoutPaise: 40_000,
        warrantyHoldPaise: 4_000,
        platformGrossFeePaise: 6_000,
        societyAdminCommissionPaise: 1_000,
        bpsSnapshot: {
          workerShareBps: 8000,
          warrantyHoldBps: 800,
          platformFeeBps: 1200,
          societyCommissionBps: 200,
        },
      });

      // Direct job forces society commission to 0 even if bps is passed
      const directIgnored = computePaymentSplitPaise({
        totalPaise: 50_000,
        isDriveJob: false,
        societyCommissionBps: 200,
      });
      expect(directIgnored.societyAdminCommissionPaise).toBe(0);
    });

    it("splits 333.33 fractional worked example (26.67 hold / 40.00 platform / 266.66 worker)", () => {
      const split = computePaymentSplitPaise({ totalPaise: 33_333 });
      expect(split.warrantyHoldPaise).toBe(2_667);
      expect(split.platformGrossFeePaise).toBe(4_000);
      expect(split.workerInitialPayoutPaise).toBe(26_666);
      expect(
        split.workerInitialPayoutPaise +
          split.warrantyHoldPaise +
          split.platformGrossFeePaise
      ).toBe(33_333);
    });

    it("splits 499.99 fractional worked example (40.00 hold / 60.00 platform / 399.99 worker)", () => {
      const split = computePaymentSplitPaise({ totalPaise: 49_999 });
      expect(split.warrantyHoldPaise).toBe(4_000);
      expect(split.platformGrossFeePaise).toBe(6_000);
      expect(split.workerInitialPayoutPaise).toBe(39_999);
    });

    it("applies default split cleanly to 120.00 visit_fee (rejected revision)", () => {
      const totalPaise = resolveAgreedJobTotalPaise({
        base_price: "600.00",
        final_price: "120.00",
      });
      expect(totalPaise).toBe(12_000);
      const split = computePaymentSplitPaise({ totalPaise });
      expect(split.warrantyHoldPaise).toBe(960);
      expect(split.platformGrossFeePaise).toBe(1_440);
      expect(split.workerInitialPayoutPaise).toBe(9_600);
    });
  });

  describe("Rounding edge cases & algebraic invariants (Guardrail 1 & 3)", () => {
    it("handles 1, 2, 3 paise and max numeric(10,2) 9999999999 paise cleanly without float drift", () => {
      for (const p of [1, 2, 3, 9_999_999_999]) {
        const s = computePaymentSplitPaise({
          totalPaise: p,
          isDriveJob: true,
          societyCommissionBps: 200,
        });
        expect(s.workerInitialPayoutPaise).toBeGreaterThanOrEqual(0);
        expect(
          s.workerInitialPayoutPaise +
            s.warrantyHoldPaise +
            s.platformGrossFeePaise
        ).toBe(p);
        expect(s.societyAdminCommissionPaise).toBeLessThanOrEqual(
          s.platformGrossFeePaise
        );
      }

      expect(computePaymentSplitPaise({ totalPaise: 1 })).toMatchObject({
        workerInitialPayoutPaise: 1,
        warrantyHoldPaise: 0,
        platformGrossFeePaise: 0,
      });
      expect(paiseToDecimalString(9_999_999_999)).toBe("99999999.99");
    });

    it("rounds exact 0.5-paisa ties strictly HALF UP (never banker's round-half-even)", () => {
      // 25 * 200 / 10000 = 0.5 -> must round UP to 1
      expect(roundHalfUpBpsPaise(25, 200)).toBe(1);
      // 75 * 200 / 10000 = 1.5 -> must round UP to 2 (banker's gives 2, 0.5 gives 0 under even!)
      expect(roundHalfUpBpsPaise(75, 200)).toBe(2);
      // 10 * 500 / 10000 = 0.5 -> 1
      expect(roundHalfUpBpsPaise(10, 500)).toBe(1);
      // 625 * 800 / 10000 = 50 exact; verify custom half-up tie at 500 bps -> 50 -> 0.5
      expect(roundHalfUpBpsPaise(625, 800)).toBe(50);
      expect(roundHalfUpBpsPaise(1, 5000)).toBe(1);
      // Verify 4999 / 10000 < 0.5 stays 0
      expect(roundHalfUpBpsPaise(1, 4999)).toBe(0);
    });

    it("maintains exact sum invariant across all 1..1000 paise values", () => {
      for (let p = 1; p <= 1000; p++) {
        const s = computePaymentSplitPaise({
          totalPaise: p,
          isDriveJob: true,
          societyCommissionBps: 200,
        });
        expect(
          s.workerInitialPayoutPaise +
            s.warrantyHoldPaise +
            s.platformGrossFeePaise
        ).toBe(p);
        expect(s.societyAdminCommissionPaise).toBeLessThanOrEqual(
          s.platformGrossFeePaise
        );
      }
    });

    it("rejects non-positive, floating-point, overflow, invalid BPS sums, and excessive commission", () => {
      expect(() => computePaymentSplitPaise({ totalPaise: 0 })).toThrow();
      expect(() => computePaymentSplitPaise({ totalPaise: -100 })).toThrow();
      expect(() => computePaymentSplitPaise({ totalPaise: 12.5 })).toThrow();
      expect(() =>
        computePaymentSplitPaise({ totalPaise: 10_000_000_000 })
      ).toThrow();
      expect(() =>
        computePaymentSplitPaise({
          totalPaise: 50_000,
          workerShareBps: 8000,
          warrantyHoldBps: 800,
          platformFeeBps: 1000,
        })
      ).toThrow(/10000/);
      expect(() =>
        computePaymentSplitPaise({
          totalPaise: 50_000,
          isDriveJob: true,
          societyCommissionBps: 1500,
        })
      ).toThrow(/exceed platformFeeBps/);
    });
  });

  describe("Deterministic Idempotency Key Builders (Q4)", () => {
    it("formats all 5 keys per docs/MONEY_FLOW.md and rejects malformed/empty UUIDs", () => {
      expect(workerInitialPayoutKey(PAYMENT_UUID)).toBe(
        `${PAYMENT_UUID}:worker_initial`
      );
      expect(warrantyHoldReleaseKey(PAYMENT_UUID)).toBe(
        `${PAYMENT_UUID}:warranty_hold_release`
      );
      expect(societyAdminCommissionKey(PAYMENT_UUID)).toBe(
        `${PAYMENT_UUID}:society_admin_commission`
      );
      expect(reworkWorkerPayoutKey(CLAIM_UUID)).toBe(
        `${CLAIM_UUID}:rework_worker`
      );
      expect(refundIdempotencyKey(PAYMENT_UUID)).toBe(`${PAYMENT_UUID}:refund`);

      for (const bad of ["", "   ", "not-a-uuid", `${PAYMENT_UUID}:extra`]) {
        expect(() => workerInitialPayoutKey(bad)).toThrow(/UUID/);
        expect(() => warrantyHoldReleaseKey(bad)).toThrow(/UUID/);
        expect(() => societyAdminCommissionKey(bad)).toThrow(/UUID/);
        expect(() => reworkWorkerPayoutKey(bad)).toThrow(/UUID/);
        expect(() => refundIdempotencyKey(bad)).toThrow(/UUID/);
      }
    });
  });
});
