import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { closePool, createDbClient, withActor, withSystem } from "@/lib/db";
import {
  reworkWorkerPayoutKey,
  societyAdminCommissionKey,
  warrantyHoldReleaseKey,
  workerInitialPayoutKey,
} from "@/lib/money";
import { createTickHandler } from "@/lib/api/handlers/tick";
import { createWebhookHandler } from "@/lib/api/handlers/payments";
import type { CreateGatewayPayoutInput, PaymentGateway } from "@/lib/payments/gateway";
import {
  computeRazorpayWebhookSignature,
  RAZORPAY_EVENT_ID_HEADER,
  RAZORPAY_SIGNATURE_HEADER,
  RazorpayPaymentGateway,
} from "@/lib/payments/razorpay";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 6 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 12 });

const POUT = {
  custA: "a1310000-0000-4000-8000-000000000001",
  workerA: "b1310000-0000-4000-8000-000000000001",
  reworkW: "b1310000-0000-4000-8000-000000000002",
  socAdmin: "c1310000-0000-4000-8000-000000000001",
  skill: "d1310000-0000-4000-8000-000000000001",
  svc: "d1320000-0000-4000-8000-000000000001",
  society: "e1310000-0000-4000-8000-000000000001",
  flat: "e1320000-0000-4000-8000-000000000001",
  drive: "e1330000-0000-4000-8000-000000000001",
  workerAcct: "f1310000-0000-4000-8000-000000000001",
  socAdminAcct: "f1310000-0000-4000-8000-000000000002",
} as const;

const CRON_SECRET = "t13-integration-cron-secret-value!";
const WEBHOOK_SECRET = "t13-integration-razorpay-webhook-secret!";

function makeSignedWebhookRequest(
  externalEventId: string,
  payload: Record<string, unknown>
): Request {
  const raw = JSON.stringify(payload);
  const sig = computeRazorpayWebhookSignature(raw, WEBHOOK_SECRET);
  return new Request("http://localhost/api/webhooks/razorpay", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [RAZORPAY_SIGNATURE_HEADER]: sig,
      [RAZORPAY_EVENT_ID_HEADER]: externalEventId,
    },
    body: raw,
  });
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.webhook_events WHERE provider = 'razorpay' AND external_event_id LIKE 'evt_t13_%'`
    );
    await client.query(
      `DELETE FROM public.payouts p USING public.jobs j WHERE p.job_id = j.id AND j.customer_id = $1`,
      [POUT.custA]
    );
    await client.query(
      `DELETE FROM public.warranty_claims wc USING public.jobs j WHERE wc.job_id = j.id AND j.customer_id = $1`,
      [POUT.custA]
    );
    await client.query(
      `DELETE FROM public.warranty_holds wh USING public.jobs j WHERE wh.job_id = j.id AND j.customer_id = $1`,
      [POUT.custA]
    );
    await client.query(
      `DELETE FROM public.payments py USING public.jobs j WHERE py.job_id = j.id AND j.customer_id = $1`,
      [POUT.custA]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [POUT.custA]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      POUT.custA,
    ]);
    await client.query(`DELETE FROM public.drives WHERE id = $1`, [POUT.drive]);
    await client.query(`DELETE FROM public.flats WHERE id = $1`, [POUT.flat]);
    await client.query(`DELETE FROM public.societies WHERE id = $1`, [POUT.society]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [POUT.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [POUT.skill]);
    await client.query(`DELETE FROM public.payout_accounts WHERE id IN ($1, $2)`, [
      POUT.workerAcct,
      POUT.socAdminAcct,
    ]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id IN ($1, $2)`, [
      POUT.workerA,
      POUT.reworkW,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2, $3, $4)`, [
      POUT.custA,
      POUT.workerA,
      POUT.reworkW,
      POUT.socAdmin,
    ]);
  } finally {
    client.release();
  }
}

async function seedFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `INSERT INTO public.users (id, full_name, phone) VALUES
         ($1, 'T13 Int Cust A', '+917310000001'),
         ($2, 'T13 Int Worker A', '+917310000002'),
         ($3, 'T13 Int Rework W', '+917310000003'),
         ($4, 'T13 Int Soc Admin', '+917310000004')`,
      [POUT.custA, POUT.workerA, POUT.reworkW, POUT.socAdmin]
    );
    await client.query(
      `INSERT INTO public.worker_profiles
         (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
       VALUES
         ($1, 'verified', 'kyc_t13_int_wa', 4.90, 20, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
         ($2, 'verified', 'kyc_t13_int_rw', 4.80,  8, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
      [POUT.workerA, POUT.reworkW]
    );
    await client.query(
      `INSERT INTO public.payout_accounts
         (id, user_id, account_type, upi_vpa, provider_fund_account_id, is_default, is_verified)
       VALUES
         ($1, $2, 'upi', 'worker.t13.int@upi', 'fa_t13_int_worker', true, true)`,
      [POUT.workerAcct, POUT.workerA]
    );
    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'plumbing_t13_int')`,
      [POUT.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Motor Installation T13', 'standard', 120.00, 380.00, true)`,
      [POUT.svc, POUT.skill]
    );
    await client.query(
      `INSERT INTO public.societies (id, name, address, location, admin_user_id, commission_bps)
       VALUES ($1, 'T13 Parkview', '13 Park Ave', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, $2, 200)`,
      [POUT.society, POUT.socAdmin]
    );
    await client.query(
      `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES ($1, $2, 'A', '501')`,
      [POUT.flat, POUT.society]
    );
    await client.query(
      `INSERT INTO public.drives (id, society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
       VALUES ($1, $2, $3, CURRENT_DATE + 1, 'tok_t13_int_drive', 'assigned', now() + interval '2 days')`,
      [POUT.drive, POUT.society, POUT.skill]
    );
  } finally {
    client.release();
  }
}

describe("T13 Payout Queue, Double-Tick Concurrency & Webhook Settlement Integration Tests", () => {
  const realGateway = new RazorpayPaymentGateway();

  beforeAll(async () => {
    await cleanupFixtures();
    await seedFixtures();
  });

  afterAll(async () => {
    await cleanupFixtures();
    await closePool();
    await appClient.destroy();
    await ownerPool.end();
  });

  it("enforces idempotent enqueue_payout across all 4 keys, concurrent Promise.all double-tick SKIP LOCKED safety, unverified skipping, and terminal paid monotonicity", async () => {
    const jobId = crypto.randomUUID();
    const paymentId = crypto.randomUUID();
    const claimId = crypto.randomUUID();

    // Seed job in paid_initial and payment paid, plus warranty_claims row for rework_worker idempotency check
    await ownerPool.query(
      `INSERT INTO public.jobs (
         id, box_code, customer_id, worker_id, drive_id, flat_id, service_id,
         status, location, base_price, after_photo_path, claimed_at, completed_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         'work_completed', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
         500.00, $8, now() - interval '25 minutes', now() - interval '5 minutes'
       )`,
      [
        jobId,
        `T13-${jobId.slice(0, 8)}`,
        POUT.custA,
        POUT.workerA,
        POUT.drive,
        POUT.flat,
        POUT.svc,
        `jobs/${jobId}/after_photo/${crypto.randomUUID()}.jpg`,
      ]
    );

    await ownerPool.query(
      `INSERT INTO public.payments (
         id, job_id, attempt_number, total_amount,
         worker_initial_payout, warranty_hold_amount, platform_gross_fee, society_admin_commission,
         status
       ) VALUES ($1, $2, 1, 500.00, 400.00, 40.00, 60.00, 10.00, 'pending')`,
      [paymentId, jobId]
    );

    await ownerPool.query(
      `INSERT INTO public.warranty_claims (id, job_id, rework_worker_id, reason, status, rework_cost)
       VALUES ($1, $2, $3, 'Tap alignment follow-up', 'approved', 40.00)`,
      [claimId, jobId, POUT.reworkW]
    );

    // 1. Payment settlement enqueues worker_initial + society_admin_commission via enqueue_payout()
    const webhookHandler = createWebhookHandler({
      dbClient: appClient,
      envSource: { RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET },
    });

    const capRes = await webhookHandler(
      makeSignedWebhookRequest("evt_t13_pay_cap_1", {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_t13_int_1",
              notes: { payment_id: paymentId, job_id: jobId },
            },
          },
        },
      }),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(capRes.status).toBe(200);

    // Repeating enqueue_payout never creates duplicate rows
    await withSystem(async (trx) => {
      const r1 = await sql<{ payout_id: string; created: boolean }>`
        SELECT * FROM public.enqueue_payout(${jobId}::uuid, 'worker_initial', ${POUT.workerA}::uuid, 400.00, ${paymentId}::uuid, NULL)
      `.execute(trx);
      expect(r1.rows[0].created).toBe(false);

      const r2 = await sql<{ created: boolean; idempotency_key: string }>`
        SELECT * FROM public.enqueue_payout(${jobId}::uuid, 'warranty_hold_release', ${POUT.workerA}::uuid, 40.00, ${paymentId}::uuid, NULL)
      `.execute(trx);
      expect(r2.rows[0].created).toBe(true);
      expect(r2.rows[0].idempotency_key).toBe(warrantyHoldReleaseKey(paymentId));

      const r2Dup = await sql<{ created: boolean }>`
        SELECT * FROM public.enqueue_payout(${jobId}::uuid, 'warranty_hold_release', ${POUT.workerA}::uuid, 40.00, ${paymentId}::uuid, NULL)
      `.execute(trx);
      expect(r2Dup.rows[0].created).toBe(false);

      const r3 = await sql<{ created: boolean; idempotency_key: string }>`
        SELECT * FROM public.enqueue_payout(${jobId}::uuid, 'rework_worker', ${POUT.reworkW}::uuid, 40.00, NULL, ${claimId}::uuid)
      `.execute(trx);
      expect(r3.rows[0].created).toBe(true);
      expect(r3.rows[0].idempotency_key).toBe(reworkWorkerPayoutKey(claimId));
    }, appClient);

    // Cancel rework_worker + hold_release check by deleting them so we cleanly test worker_initial (verified) + socAdmin (unverified) tick dispatch!
    // Wait: keep warranty_hold_release queued too — worker_initial + warranty_hold_release (verified, total 2) vs society_admin_commission + rework_worker (unverified, total 2)!
    const dispatchCalls: CreateGatewayPayoutInput[] = [];
    const spyGateway: PaymentGateway = {
      provider: "razorpay",
      createOrder: realGateway.createOrder.bind(realGateway),
      buildOrderFromExisting: realGateway.buildOrderFromExisting.bind(realGateway),
      verifyWebhookSignature: realGateway.verifyWebhookSignature.bind(realGateway),
      parseVerifiedWebhook: realGateway.parseVerifiedWebhook.bind(realGateway),
      async createPayout(input) {
        dispatchCalls.push(input);
        // Simulate brief async HTTP latency to widen overlap window during Promise.all
        await new Promise((resolve) => setTimeout(resolve, 25));
        return realGateway.createPayout(input);
      },
    };

    const tickHandler = createTickHandler({
      dbClient: appClient,
      gateway: spyGateway,
      envSource: { CRON_SECRET },
    });

    // 2. Concurrent Promise.all overlapping ticks -> each eligible queued payout dispatched STRICTLY ONCE
    const makeTickReq = () =>
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${CRON_SECRET}` },
      });

    const [tRes1, tRes2, tRes3] = await Promise.all([
      tickHandler(makeTickReq()),
      tickHandler(makeTickReq()),
      tickHandler(makeTickReq()),
    ]);

    expect(tRes1.status).toBe(200);
    expect(tRes2.status).toBe(200);
    expect(tRes3.status).toBe(200);

    const tBodyText1 = await tRes1.text();
    const tBodyText2 = await tRes2.text();
    const tBodyText3 = await tRes3.text();
    expect(tBodyText1).not.toContain("fa_t13_int_worker");
    expect(tBodyText2).not.toContain("fa_t13_int_worker");
    expect(tBodyText3).not.toContain("fa_t13_int_worker");

    const tBodies = [JSON.parse(tBodyText1), JSON.parse(tBodyText2), JSON.parse(tBodyText3)] as Array<{
      steps: { payouts: { claimed: number; dispatched: number; skipped_unverified: number; failed: number } };
    }>;

    const totalClaimed = tBodies.reduce((acc, b) => acc + b.steps.payouts.claimed, 0);
    const totalDispatched = tBodies.reduce((acc, b) => acc + b.steps.payouts.dispatched, 0);
    expect(totalClaimed).toBe(2); // strictly worker_initial + warranty_hold_release
    expect(totalDispatched).toBe(2);
    expect(dispatchCalls.map((c) => c.idempotencyKey).sort()).toEqual([
      warrantyHoldReleaseKey(paymentId),
      workerInitialPayoutKey(paymentId),
    ]);

    // Verify society_admin_commission & rework_worker stayed queued without crashing the batch
    const socRowBefore = await ownerPool.query(
      `SELECT id, status, payout_account_id, provider_ref FROM public.payouts WHERE idempotency_key = $1`,
      [societyAdminCommissionKey(paymentId)]
    );
    expect(socRowBefore.rows[0]).toMatchObject({
      status: "queued",
      payout_account_id: null,
      provider_ref: null,
    });

    // Verify giggs_app CANNOT read provider_fund_account_id directly
    await expect(
      withActor(
        { userId: POUT.workerA, role: "worker" },
        async (trx) => sql`SELECT provider_fund_account_id FROM public.payout_accounts`.execute(trx),
        appClient
      )
    ).rejects.toThrow();

    // 3. Later socAdmin gets verified payout account -> next tick binds & dispatches it strictly once
    await ownerPool.query(
      `INSERT INTO public.payout_accounts
         (id, user_id, account_type, upi_vpa, provider_fund_account_id, is_default, is_verified)
       VALUES ($1, $2, 'upi', 'soc.t13.int@upi', 'fa_t13_int_soc', true, true)`,
      [POUT.socAdminAcct, POUT.socAdmin]
    );

    const tickSoc1 = await tickHandler(makeTickReq());
    expect(tickSoc1.status).toBe(200);
    const socJson1 = (await tickSoc1.json()) as {
      steps: { payouts: { claimed: number; dispatched: number; skipped_unverified: number } };
    };
    expect(socJson1.steps.payouts).toMatchObject({
      claimed: 1,
      dispatched: 1,
      skipped_unverified: 1, // rework_worker still lacks account
    });

    // Immediate repeat tick creates/dispatches 0
    const tickSocRepeat = await tickHandler(makeTickReq());
    expect(tickSocRepeat.status).toBe(200);
    const socJsonRepeat = (await tickSocRepeat.json()) as {
      steps: { payouts: { claimed: number; dispatched: number } };
    };
    expect(socJsonRepeat.steps.payouts.claimed).toBe(0);
    expect(socJsonRepeat.steps.payouts.dispatched).toBe(0);

    // 4. Payout webhook settlement & Guardrail 3 terminal 'paid' monotonicity
    const workerPayoutRow = await ownerPool.query(
      `SELECT id, provider_ref FROM public.payouts WHERE idempotency_key = $1`,
      [workerInitialPayoutKey(paymentId)]
    );
    const workerPayoutId = workerPayoutRow.rows[0].id as string;
    const workerProviderRef = workerPayoutRow.rows[0].provider_ref as string;
    expect(workerProviderRef).toMatch(/^pout_/);

    const whPaid1 = await webhookHandler(
      makeSignedWebhookRequest("evt_t13_pout_paid_1", {
        event: "payout.processed",
        payload: {
          payout: {
            entity: {
              id: workerProviderRef,
              reference_id: workerPayoutId,
            },
          },
        },
      }),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(whPaid1.status).toBe(200);

    // Late duplicate + late payout.failed / payout.reversed webhooks NEVER downgrade 'paid'
    const [whReplay, whLateFail, whLateReverse] = await Promise.all([
      webhookHandler(
        makeSignedWebhookRequest("evt_t13_pout_paid_1", {
          event: "payout.processed",
          payload: { payout: { entity: { id: workerProviderRef } } },
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      ),
      webhookHandler(
        makeSignedWebhookRequest("evt_t13_pout_late_fail", {
          event: "payout.failed",
          payload: { payout: { entity: { id: workerProviderRef, reference_id: workerPayoutId } } },
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      ),
      webhookHandler(
        makeSignedWebhookRequest("evt_t13_pout_late_rev", {
          event: "payout.reversed",
          payload: { payout: { entity: { id: workerProviderRef } } },
        }),
        { params: Promise.resolve({ provider: "razorpay" }) }
      ),
    ]);
    expect(whReplay.status).toBe(200);
    expect(whLateFail.status).toBe(200);
    expect(whLateReverse.status).toBe(200);

    const workerFinal = await ownerPool.query(
      `SELECT status, processed_at FROM public.payouts WHERE id = $1`,
      [workerPayoutId]
    );
    expect(workerFinal.rows[0].status).toBe("paid");
    expect(workerFinal.rows[0].processed_at).not.toBeNull();

    // Verify society_admin_commission failure settles to 'failed' and stays 'failed' on subsequent ticks (no retry loop)
    const socRowAfterDispatch = await ownerPool.query(
      `SELECT id, provider_ref FROM public.payouts WHERE idempotency_key = $1`,
      [societyAdminCommissionKey(paymentId)]
    );
    const socFailRes = await webhookHandler(
      makeSignedWebhookRequest("evt_t13_soc_fail", {
        event: "payout.failed",
        payload: {
          payout: {
            entity: {
              id: socRowAfterDispatch.rows[0].provider_ref,
              reference_id: socRowAfterDispatch.rows[0].id,
            },
          },
        },
      }),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(socFailRes.status).toBe(200);

    const tickAfterFail = await tickHandler(makeTickReq());
    expect(tickAfterFail.status).toBe(200);
    const socAfterTick = await ownerPool.query(
      `SELECT status FROM public.payouts WHERE id = $1`,
      [socRowAfterDispatch.rows[0].id]
    );
    expect(socAfterTick.rows[0].status).toBe("failed");
  });
});
