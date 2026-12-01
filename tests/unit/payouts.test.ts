import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from "kysely";
import { createWebhookHandler } from "@/lib/api/handlers/payments";
import type { DbClient } from "@/lib/db";
import type { DB } from "@/types/database";
import { getPaymentEnv } from "@/lib/env";
import { workerInitialPayoutKey } from "@/lib/money";
import { dispatchQueuedPayouts } from "@/lib/payments/payout-dispatcher";
import {
  computeRazorpayWebhookSignature,
  RAZORPAY_EVENT_ID_HEADER,
  RAZORPAY_SIGNATURE_HEADER,
  RazorpayPaymentGateway,
} from "@/lib/payments/razorpay";

const PAYOUT_ID = "11111111-1111-4111-8111-111111111111";
const PAYMENT_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const WEBHOOK_SECRET = "t13-payout-webhook-secret-32-chars!";

describe("T13 Payouts, Dispatcher & Webhook Unit Tests", () => {
  const gateway = new RazorpayPaymentGateway();

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates deterministic offline payouts and forwards X-Payout-Idempotency in live mode", async () => {
    const idempotencyKey = workerInitialPayoutKey(PAYMENT_ID);

    const p1 = await gateway.createPayout({
      payoutId: PAYOUT_ID,
      jobId: JOB_ID,
      payoutType: "worker_initial",
      idempotencyKey,
      fundAccountId: null,
      accountType: "upi",
      amountPaise: 40000,
      currency: "INR",
      envSource: {},
    });
    const p2 = await gateway.createPayout({
      payoutId: PAYOUT_ID,
      jobId: JOB_ID,
      payoutType: "worker_initial",
      idempotencyKey,
      fundAccountId: null,
      accountType: "upi",
      amountPaise: 40000,
      currency: "INR",
      envSource: {},
    });

    expect(p1).toEqual(p2);
    expect(p1.id).toMatch(/^pout_[0-9a-f]{14}$/);
    expect(p1.status).toBe("processing");
    expect(p1.mode).toBe("offline");
    expect(p1.idempotencyKey).toBe(idempotencyKey);

    // Partial RazorpayX config fails closed
    await expect(
      gateway.createPayout({
        payoutId: PAYOUT_ID,
        jobId: JOB_ID,
        payoutType: "worker_initial",
        idempotencyKey,
        fundAccountId: "fa_123",
        accountType: "upi",
        amountPaise: 40000,
        currency: "INR",
        envSource: {
          RAZORPAY_KEY_ID: "rzp_test",
          RAZORPAY_KEY_SECRET: "rzp_secret",
        },
      })
    ).rejects.toThrow(/Incomplete RazorpayX API credentials/);

    // Live mode calls RazorpayX with X-Payout-Idempotency
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "pout_live_999", status: "queued" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const liveRes = await gateway.createPayout({
      payoutId: PAYOUT_ID,
      jobId: JOB_ID,
      payoutType: "worker_initial",
      idempotencyKey,
      fundAccountId: "fa_secret_fund_acct",
      accountType: "upi",
      amountPaise: 40000,
      currency: "INR",
      envSource: {
        RAZORPAY_KEY_ID: "rzp_live_id",
        RAZORPAY_KEY_SECRET: "rzp_live_secret",
        RAZORPAYX_ACCOUNT_NUMBER: "232323000111",
      },
    });

    expect(liveRes).toEqual({
      id: "pout_live_999",
      provider: "razorpay",
      status: "processing",
      idempotencyKey,
      mode: "live",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const callInit = (fetchMock.mock.calls[0] as unknown[] | undefined)?.[1] as RequestInit;
    expect(callInit.headers).toMatchObject({
      "X-Payout-Idempotency": idempotencyKey,
    });

    // Optional RAZORPAYX_ACCOUNT_NUMBER passes payment env schema cleanly
    expect(
      getPaymentEnv({
        RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
        RAZORPAYX_ACCOUNT_NUMBER: "232323000111",
      }).RAZORPAYX_ACCOUNT_NUMBER
    ).toBe("232323000111");
  });

  it("parses payout.processed, payout.failed, and payout.reversed webhooks and rejects tampered signatures before DB", async () => {
    const idemKey = workerInitialPayoutKey(PAYMENT_ID);
    const processedBody = JSON.stringify({
      event: "payout.processed",
      payload: {
        payout: {
          entity: {
            id: "pout_1",
            reference_id: PAYOUT_ID,
            idempotency_key: idemKey,
          },
        },
      },
    });

    const parsedProcessed = gateway.parseVerifiedWebhook({
      rawBody: processedBody,
      headers: new Headers({ [RAZORPAY_EVENT_ID_HEADER]: "evt_pout_1" }),
    });
    expect(parsedProcessed).toMatchObject({
      kind: "payout_processed",
      payoutId: PAYOUT_ID,
      providerRef: "pout_1",
      idempotencyKey: idemKey,
    });

    const reversedBody = JSON.stringify({
      event: "payout.reversed",
      payload: {
        payout: {
          entity: {
            id: "pout_1",
            notes: { payout_id: PAYOUT_ID },
          },
        },
      },
    });
    const parsedReversed = gateway.parseVerifiedWebhook({
      rawBody: reversedBody,
      headers: new Headers({ [RAZORPAY_EVENT_ID_HEADER]: "evt_pout_2" }),
    });
    expect(parsedReversed).toMatchObject({
      kind: "payout_failed",
      payoutId: PAYOUT_ID,
      providerRef: "pout_1",
    });

    // Tampered payout webhook fails closed 400 before touching DB
    const txSpy = vi.fn(async () => {
      throw new Error("DB must not be touched");
    });
    const fakeDb = { db: { transaction: () => ({ execute: txSpy }) } } as unknown as DbClient;
    const whHandler = createWebhookHandler({
      dbClient: fakeDb,
      envSource: { RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET },
    });

    const sig = computeRazorpayWebhookSignature(processedBody, WEBHOOK_SECRET);
    const badRes = await whHandler(
      new Request("http://localhost/api/webhooks/razorpay", {
        method: "POST",
        headers: {
          [RAZORPAY_SIGNATURE_HEADER]: sig,
          [RAZORPAY_EVENT_ID_HEADER]: "evt_tampered_pout",
        },
        body: processedBody.replace("pout_1", "pout_2"),
      }),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(badRes.status).toBe(400);
    expect(txSpy).not.toHaveBeenCalled();
  });

  it("executes gateway.createPayout strictly outside Postgres transactions and isolates item failures in a batch", async () => {
    let activeTransactions = 0;
    const seenGatewayActiveTxCount: number[] = [];

    const mockGateway = {
      provider: gateway.provider,
      createOrder: gateway.createOrder.bind(gateway),
      buildOrderFromExisting: gateway.buildOrderFromExisting.bind(gateway),
      verifyWebhookSignature: gateway.verifyWebhookSignature.bind(gateway),
      parseVerifiedWebhook: gateway.parseVerifiedWebhook.bind(gateway),
      async createPayout(input: Parameters<typeof gateway.createPayout>[0]) {
        seenGatewayActiveTxCount.push(activeTransactions);
        if (input.payoutId === PAYOUT_ID) {
          throw new Error("Simulated transient RazorpayX error for first item");
        }
        return {
          id: "pout_ok_second",
          provider: "razorpay" as const,
          status: "processing" as const,
          idempotencyKey: input.idempotencyKey,
          mode: "offline" as const,
        };
      },
    };

    const secondPayoutId = "44444444-4444-4444-8444-444444444444";
    const recordedMarkCalls: Array<readonly unknown[]> = [];

    class PayoutMockDriver extends DummyDriver {
      override async beginTransaction(): Promise<void> {
        activeTransactions += 1;
      }

      override async commitTransaction(): Promise<void> {
        activeTransactions -= 1;
      }

      override async rollbackTransaction(): Promise<void> {
        activeTransactions -= 1;
      }

      override async acquireConnection(): Promise<DatabaseConnection> {
        return {
          async executeQuery<R>(compiled: CompiledQuery<unknown>): Promise<QueryResult<R>> {
            if (compiled.sql.includes("claim_queued_payouts")) {
              return {
                rows: [
                  {
                    claimed: [
                      {
                        payout_id: PAYOUT_ID,
                        job_id: JOB_ID,
                        payout_type: "worker_initial",
                        amount: "400.00",
                        idempotency_key: workerInitialPayoutKey(PAYMENT_ID),
                        account_type: "upi",
                        provider_fund_account_id: "fa_secret_never_leak",
                      },
                      {
                        payout_id: secondPayoutId,
                        job_id: JOB_ID,
                        payout_type: "society_admin_commission",
                        amount: "10.00",
                        idempotency_key: `${PAYMENT_ID}:society_admin_commission`,
                        account_type: "bank_account",
                        provider_fund_account_id: "fa_secret_2",
                      },
                    ],
                    skipped_unverified: 1,
                  } as R,
                ],
              };
            }
            if (compiled.sql.includes("mark_payout_dispatch_result")) {
              recordedMarkCalls.push(compiled.parameters);
              return { rows: [{ outcome: "updated" } as R] };
            }
            return { rows: [] as R[] };
          },
          async *streamQuery(): AsyncIterableIterator<never> {
            throw new Error("streamQuery not implemented");
          },
        };
      }
    }

    const fakeKysely = new Kysely<DB>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new PayoutMockDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const mockDb: DbClient = {
      db: fakeKysely,
      pool: {} as DbClient["pool"],
      destroy: async () => {
        await fakeKysely.destroy();
      },
    };

    const summary = await dispatchQueuedPayouts({
      dbClient: mockDb,
      gateway: mockGateway,
    });
    await mockDb.destroy();

    // Guardrail 2: activeTransactions was 0 during EVERY gateway.createPayout call!
    expect(seenGatewayActiveTxCount).toEqual([0, 0]);
    expect(recordedMarkCalls).toEqual([
      [PAYOUT_ID, "failed", null],
      [secondPayoutId, "processing", "pout_ok_second"],
    ]);
    expect(summary).toEqual({
      claimed: 2,
      dispatched: 1,
      skipped_unverified: 1,
      failed: 1,
    });
    expect(JSON.stringify(summary)).not.toContain("fa_secret_never_leak");
  });
});
