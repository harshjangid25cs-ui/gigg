import * as z from "zod";
import { MONEY_CONFIG } from "@/lib/config";
import { rupeesToPaise } from "@/lib/format";

const uuidSchema = z.uuid();

export type PaymentSplitInput = {
  totalPaise: number;
  workerShareBps?: number;
  warrantyHoldBps?: number;
  platformFeeBps?: number;
  isDriveJob?: boolean;
  societyCommissionBps?: number;
};

export type PaymentSplitResult = {
  totalPaise: number;
  workerInitialPayoutPaise: number;
  warrantyHoldPaise: number;
  platformGrossFeePaise: number;
  societyAdminCommissionPaise: number;
  bpsSnapshot: {
    workerShareBps: number;
    warrantyHoldBps: number;
    platformFeeBps: number;
    societyCommissionBps: number;
  };
};

/**
 * Computes `round_half_up(totalPaise * bps / 10000)` using exact BigInt integer arithmetic
 * with zero floating-point inaccuracy (guardrail 1).
 */
export function roundHalfUpBpsPaise(totalPaise: number, bps: number): number {
  if (!Number.isInteger(totalPaise) || totalPaise < 0) {
    throw new Error("totalPaise must be a non-negative integer");
  }
  if (!Number.isInteger(bps) || bps < 0 || bps > MONEY_CONFIG.bpsDenominator) {
    throw new Error("bps must be an integer between 0 and 10000");
  }

  const scaled = BigInt(totalPaise) * BigInt(bps);
  const rounded = (scaled + 5000n) / 10000n;
  return Number(rounded);
}

/**
 * Resolves a job's agreed total amount in integer paise per docs/MONEY_FLOW.md:
 * `jobs.final_price` if set, otherwise `jobs.base_price`.
 */
export function resolveAgreedJobTotalPaise(job: {
  base_price: string | number;
  final_price?: string | number | null;
}): number {
  const authoritative =
    job.final_price !== null && job.final_price !== undefined
      ? job.final_price
      : job.base_price;
  const paise = rupeesToPaise(authoritative);
  if (!Number.isInteger(paise) || paise <= 0 || paise > MONEY_CONFIG.maxTotalPaise) {
    throw new Error("Agreed job total must be a positive numeric(10,2) amount");
  }
  return paise;
}

/**
 * Computes the payment split strictly server-side in integer paise per docs/MONEY_FLOW.md:
 * - `warranty_hold = round_half_up(total * warranty_hold_bps / 10000)`
 * - `platform_gross_fee = round_half_up(total * platform_fee_bps / 10000)`
 * - `worker_initial_payout = total - warranty_hold - platform_gross_fee` (remainder rule)
 * - Direct jobs always yield `society_admin_commission = 0`.
 * - Society drive jobs compute `round_half_up(total * society_commission_bps / 10000)` out of platform fee.
 */
export function computePaymentSplitPaise(
  input: PaymentSplitInput
): PaymentSplitResult {
  const { totalPaise } = input;
  const workerShareBps = input.workerShareBps ?? MONEY_CONFIG.workerShareBps;
  const warrantyHoldBps = input.warrantyHoldBps ?? MONEY_CONFIG.warrantyHoldBps;
  const platformFeeBps = input.platformFeeBps ?? MONEY_CONFIG.platformFeeBps;
  const effectiveSocietyCommissionBps = input.isDriveJob
    ? (input.societyCommissionBps ?? MONEY_CONFIG.defaultSocietyCommissionBps)
    : 0;

  if (
    !Number.isInteger(totalPaise) ||
    totalPaise <= 0 ||
    totalPaise > MONEY_CONFIG.maxTotalPaise
  ) {
    throw new Error(
      `totalPaise must be a positive integer between 1 and ${MONEY_CONFIG.maxTotalPaise}`
    );
  }

  for (const [name, bps] of [
    ["workerShareBps", workerShareBps],
    ["warrantyHoldBps", warrantyHoldBps],
    ["platformFeeBps", platformFeeBps],
    ["societyCommissionBps", effectiveSocietyCommissionBps],
  ] as const) {
    if (!Number.isInteger(bps) || bps < 0 || bps > MONEY_CONFIG.bpsDenominator) {
      throw new Error(`${name} must be an integer between 0 and 10000`);
    }
  }

  if (
    workerShareBps + warrantyHoldBps + platformFeeBps !==
    MONEY_CONFIG.bpsDenominator
  ) {
    throw new Error(
      "workerShareBps + warrantyHoldBps + platformFeeBps must equal 10000"
    );
  }

  if (effectiveSocietyCommissionBps > platformFeeBps) {
    throw new Error(
      "societyCommissionBps cannot exceed platformFeeBps"
    );
  }

  const warrantyHoldPaise = roundHalfUpBpsPaise(totalPaise, warrantyHoldBps);
  const platformGrossFeePaise = roundHalfUpBpsPaise(totalPaise, platformFeeBps);
  const workerInitialPayoutPaise =
    totalPaise - warrantyHoldPaise - platformGrossFeePaise;

  if (workerInitialPayoutPaise < 0) {
    throw new Error(
      "Rounded fees exceed totalPaise; worker payout cannot be negative"
    );
  }

  const societyAdminCommissionPaise = input.isDriveJob
    ? roundHalfUpBpsPaise(totalPaise, effectiveSocietyCommissionBps)
    : 0;

  if (societyAdminCommissionPaise > platformGrossFeePaise) {
    throw new Error(
      "societyAdminCommissionPaise cannot exceed platformGrossFeePaise"
    );
  }

  return {
    totalPaise,
    workerInitialPayoutPaise,
    warrantyHoldPaise,
    platformGrossFeePaise,
    societyAdminCommissionPaise,
    bpsSnapshot: {
      workerShareBps,
      warrantyHoldBps,
      platformFeeBps,
      societyCommissionBps: effectiveSocietyCommissionBps,
    },
  };
}

function parseStrictUuid(value: string, fieldName: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  const parsed = uuidSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new Error(`${fieldName} must be a valid UUID`);
  }
  return parsed.data;
}

export function workerInitialPayoutKey(paymentId: string): string {
  return `${parseStrictUuid(paymentId, "paymentId")}:worker_initial`;
}

export function warrantyHoldReleaseKey(paymentId: string): string {
  return `${parseStrictUuid(paymentId, "paymentId")}:warranty_hold_release`;
}

export function societyAdminCommissionKey(paymentId: string): string {
  return `${parseStrictUuid(paymentId, "paymentId")}:society_admin_commission`;
}

export function reworkWorkerPayoutKey(claimId: string): string {
  return `${parseStrictUuid(claimId, "claimId")}:rework_worker`;
}

export function refundIdempotencyKey(paymentId: string): string {
  return `${parseStrictUuid(paymentId, "paymentId")}:refund`;
}
