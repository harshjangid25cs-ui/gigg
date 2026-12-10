import { sql } from "kysely";
import { withSystem, type DbClient } from "@/lib/db";
import { rupeesToPaise } from "@/lib/format";
import type { PaymentGateway, PayoutKind } from "@/lib/payments/gateway";
import {
  defaultPaymentGateway,
  isOfflinePaymentsAllowed,
  isRazorpayPayoutConfigured,
} from "@/lib/payments/razorpay";

type ClaimedPayoutItem = {
  payout_id: string;
  job_id: string;
  payout_type: PayoutKind;
  amount: string;
  idempotency_key: string;
  account_type: "upi" | "bank_account";
  provider_fund_account_id: string | null;
};

type ClaimBatchRow = {
  claimed: ClaimedPayoutItem[] | string;
  skipped_unverified: number;
};

export type PayoutDispatchSummary = {
  claimed: number;
  dispatched: number;
  skipped_unverified: number;
  failed: number;
};

export type DispatchPayoutsDeps = {
  dbClient?: DbClient;
  gateway?: PaymentGateway;
  envSource?: Record<string, string | undefined>;
  limit?: number;
};

function parseClaimedItems(raw: ClaimedPayoutItem[] | string | undefined): ClaimedPayoutItem[] {
  if (!raw) {
    return [];
  }
  if (typeof raw === "string") {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ClaimedPayoutItem[]) : [];
  }
  return Array.isArray(raw) ? raw : [];
}

/**
 * Claims eligible queued payouts and dispatches them through the PaymentGateway adapter.
 *
 * Concurrency & DB invariants (T13 Guardrails 1 & 2):
 * 1. Transaction 1 calls `claim_queued_payouts()` (`FOR UPDATE SKIP LOCKED`, `queued -> processing`) and commits immediately.
 * 2. External `gateway.createPayout({ idempotencyKey, ... })` calls execute strictly outside any Postgres transaction.
 * 3. Transaction 2 persists `provider_ref` / `'failed'` per payout via `mark_payout_dispatch_result()` without failing sibling items.
 * 4. Never returns or logs `provider_fund_account_id`.
 */
export async function dispatchQueuedPayouts(
  deps: DispatchPayoutsDeps = {}
): Promise<PayoutDispatchSummary> {
  const gateway = deps.gateway ?? defaultPaymentGateway;
  const limit = deps.limit ?? 20;
  const envSource = deps.envSource ?? process.env;

  // Fail closed in production when RazorpayX credentials are absent: leave payouts cleanly queued
  if (
    !deps.gateway &&
    gateway.provider === "razorpay" &&
    !isRazorpayPayoutConfigured(envSource) &&
    !isOfflinePaymentsAllowed(envSource)
  ) {
    return {
      claimed: 0,
      dispatched: 0,
      skipped_unverified: 0,
      failed: 0,
    };
  }

  // Transaction 1: Claim batch with FOR UPDATE SKIP LOCKED and release locks before gateway I/O
  const batch = await withSystem(async (trx) => {
    const res = await sql<ClaimBatchRow>`
      SELECT claimed, skipped_unverified
      FROM public.claim_queued_payouts(${limit}::int)
    `.execute(trx);

    const row = res.rows[0];
    return {
      items: parseClaimedItems(row?.claimed),
      skippedUnverified: Number(row?.skipped_unverified ?? 0),
    };
  }, deps.dbClient);

  let dispatched = 0;
  let failed = 0;

  // Dispatch outside DB transactions; persist each outcome in a short Transaction 2
  for (const item of batch.items) {
    let targetStatus: "processing" | "paid" | "failed" = "failed";
    let providerRef: string | null = null;

    try {
      const gatewayResult = await gateway.createPayout({
        payoutId: item.payout_id,
        jobId: item.job_id,
        payoutType: item.payout_type,
        idempotencyKey: item.idempotency_key,
        fundAccountId: item.provider_fund_account_id,
        accountType: item.account_type === "bank_account" ? "bank_account" : "upi",
        amountPaise: rupeesToPaise(item.amount),
        currency: "INR",
        envSource: deps.envSource,
      });

      targetStatus = gatewayResult.status;
      providerRef = gatewayResult.id;
      if (targetStatus === "failed") {
        failed += 1;
      } else {
        dispatched += 1;
      }
    } catch {
      targetStatus = "failed";
      providerRef = null;
      failed += 1;
    }

    await withSystem(async (trx) => {
      await sql`
        SELECT outcome
        FROM public.mark_payout_dispatch_result(
          ${item.payout_id}::uuid,
          ${targetStatus}::public.payout_status,
          ${providerRef}::text
        )
      `.execute(trx);
    }, deps.dbClient);
  }

  return {
    claimed: batch.items.length,
    dispatched,
    skipped_unverified: batch.skippedUnverified,
    failed,
  };
}
