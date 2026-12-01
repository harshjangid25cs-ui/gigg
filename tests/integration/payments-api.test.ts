import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { SESSION_COOKIE_NAME, signSessionToken } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import {
  computePaymentSplitPaise,
  societyAdminCommissionKey,
  workerInitialPayoutKey,
} from "@/lib/money";
import { paiseToDecimalString, rupeesToPaise } from "@/lib/format";
import {
  createPayJobHandler,
  createWebhookHandler,
} from "@/lib/api/handlers/payments";
import {
  computeRazorpayWebhookSignature,
  RAZORPAY_EVENT_ID_HEADER,
  RAZORPAY_SIGNATURE_HEADER,
} from "@/lib/payments/razorpay";
import { POST as prodPayPOST } from "@/app/api/jobs/[id]/pay/route";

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

const PAPI = {
  custA: "a1210000-0000-4000-8000-000000000001",
  custB: "a1210000-0000-4000-8000-000000000002",
  workerA: "b1210000-0000-4000-8000-000000000001",
  socAdmin: "c1210000-0000-4000-8000-000000000001",
  skill: "d1210000-0000-4000-8000-000000000001",
  svc: "d1220000-0000-4000-8000-000000000001",
  society: "e1210000-0000-4000-8000-000000000001",
  flat: "e1220000-0000-4000-8000-000000000001",
  drive: "e1230000-0000-4000-8000-000000000001",
  workerAcct: "f1210000-0000-4000-8000-000000000001",
} as const;

const WEBHOOK_SECRET = "t12-integration-razorpay-webhook-secret-key!";
const JOB_IDS: string[] = [];

function makeVerifier(
  session: { userId: string; role: string } | null
): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function makeSignedWebhookRequest(
  externalEventId: string,
  payload: Record<string, unknown>,
  tamperBody?: (raw: string) => string
): Request {
  const raw = JSON.stringify(payload);
  const sig = computeRazorpayWebhookSignature(raw, WEBHOOK_SECRET);
  const finalBody = tamperBody ? tamperBody(raw) : raw;
  return new Request("http://localhost/api/webhooks/razorpay", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [RAZORPAY_SIGNATURE_HEADER]: sig,
      [RAZORPAY_EVENT_ID_HEADER]: externalEventId,
    },
    body: finalBody,
  });
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.webhook_events WHERE provider = 'razorpay' AND external_event_id LIKE 'evt_t12_%'`
    );
    await client.query(
      `DELETE FROM public.payouts p USING public.jobs j WHERE p.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.warranty_holds wh USING public.jobs j WHERE wh.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.payments py USING public.jobs j WHERE py.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.price_revisions pr USING public.jobs j WHERE pr.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id IN ($1, $2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id IN ($1, $2)`, [
      PAPI.custA,
      PAPI.custB,
    ]);
    await client.query(`DELETE FROM public.drives WHERE id = $1`, [PAPI.drive]);
    await client.query(`DELETE FROM public.society_members WHERE user_id = $1`, [
      PAPI.custA,
    ]);
    await client.query(`DELETE FROM public.flats WHERE id = $1`, [PAPI.flat]);
    await client.query(`DELETE FROM public.societies WHERE id = $1`, [PAPI.society]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [PAPI.svc]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [
      PAPI.workerA,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [PAPI.skill]);
    await client.query(`DELETE FROM public.payout_accounts WHERE id = $1`, [
      PAPI.workerAcct,
    ]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      PAPI.workerA,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2, $3, $4)`, [
      PAPI.custA,
      PAPI.custB,
      PAPI.workerA,
      PAPI.socAdmin,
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
         ($1, 'T12 API Cust A', '+917210000001'),
         ($2, 'T12 API Cust B', '+917210000002'),
         ($3, 'T12 API Worker A', '+917210000003'),
         ($4, 'T12 API Soc Admin', '+917210000004')`,
      [PAPI.custA, PAPI.custB, PAPI.workerA, PAPI.socAdmin]
    );
    await client.query(
      `INSERT INTO public.worker_profiles
         (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
       VALUES
         ($1, 'verified', 'kyc_t12_api_wa', 4.85, 18, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
      [PAPI.workerA]
    );
    await client.query(
      `INSERT INTO public.payout_accounts (id, user_id, account_type, upi_vpa, is_default, is_verified)
       VALUES ($1, $2, 'upi', 'worker.t12@upi', true, true)`,
      [PAPI.workerAcct, PAPI.workerA]
    );
    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'plumbing_t12_api')`,
      [PAPI.skill]
    );
    await client.query(
      `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'heavy')`,
      [PAPI.workerA, PAPI.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Pipe Leak Fix T12', 'standard', 120.00, 380.00, true)`,
      [PAPI.svc, PAPI.skill]
    );
    await client.query(
      `INSERT INTO public.societies (id, name, address, location, admin_user_id, commission_bps)
       VALUES ($1, 'T12 Residency', '42 Society Lane', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, $2, 250)`,
      [PAPI.society, PAPI.socAdmin]
    );
    await client.query(
      `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES ($1, $2, 'C', '303')`,
      [PAPI.flat, PAPI.society]
    );
    await client.query(
      `INSERT INTO public.society_members (user_id, flat_id, status, approved_by, approved_at)
       VALUES ($1, $2, 'approved', $3, now())`,
      [PAPI.custA, PAPI.flat, PAPI.socAdmin]
    );
    await client.query(
      `INSERT INTO public.drives (id, society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
       VALUES ($1, $2, $3, CURRENT_DATE + 1, 'tok_t12_api_drive', 'collecting', now() + interval '2 days')`,
      [PAPI.drive, PAPI.society, PAPI.skill]
    );
  } finally {
    client.release();
  }
}

async function seedCompletedJob(options: {
  finalPrice?: string | null;
  driveId?: string | null;
  flatId?: string | null;
}): Promise<string> {
  const jobId = crypto.randomUUID();
  JOB_IDS.push(jobId);
  const client = await ownerPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO public.jobs (
         id, box_code, customer_id, worker_id, drive_id, flat_id, service_id,
         status, service_address, location, base_price, final_price,
         after_photo_path, claimed_at, completed_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         'work_completed', $8, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
         500.00, $9, $10, now() - interval '20 minutes', now() - interval '5 minutes'
       )`,
      [
        jobId,
        `T12-${jobId.slice(0, 8)}`,
        PAPI.custA,
        PAPI.workerA,
        options.driveId ?? null,
        options.flatId ?? null,
        PAPI.svc,
        options.flatId ? null : "22 Indiranagar T12",
        options.finalPrice ?? null,
        `jobs/${jobId}/after_photo/${crypto.randomUUID()}.jpg`,
      ]
    );
    await client.query("COMMIT");
    return jobId;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

describe("T12 Payments & Webhooks Live Postgres Integration Tests", () => {
  const webhookEnv = { RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };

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

  it("enforces auth, computes authoritative split on final_price, reuses active pending attempt, handles failure -> retry attempt 2, and survives concurrent duplicate capture webhooks", async () => {
    const directJobId = await seedCompletedJob({ finalPrice: "750.00" });

    const unauthPay = createPayJobHandler({
      verifier: makeVerifier(null),
      dbClient: appClient,
    });
    const rUnauth = await unauthPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(rUnauth.status).toBe(401);

    const workerPay = createPayJobHandler({
      verifier: makeVerifier({ userId: PAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const rWorker = await workerPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(rWorker.status).toBe(403);

    const otherCustPay = createPayJobHandler({
      verifier: makeVerifier({ userId: PAPI.custB, role: "customer" }),
      dbClient: appClient,
    });
    const rOtherCust = await otherCustPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(rOtherCust.status).toBe(403);

    const custPay = createPayJobHandler({
      verifier: makeVerifier({ userId: PAPI.custA, role: "customer" }),
      dbClient: appClient,
    });

    // Attempt 1 creation + pending double-tap reuse
    const payRes1 = await custPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(payRes1.status).toBe(201);
    const body1 = (await payRes1.json()) as {
      payment_id: string;
      gateway_order: { id: string; amount: number; currency: string };
    };
    expect(body1.gateway_order.amount).toBe(75000);
    expect(body1.gateway_order.currency).toBe("INR");
    expect(body1.gateway_order.id).toMatch(/^order_/);

    const payReuseRes = await custPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(payReuseRes.status).toBe(201);
    const bodyReuse = (await payReuseRes.json()) as {
      payment_id: string;
      gateway_order: { id: string };
    };
    expect(bodyReuse.payment_id).toBe(body1.payment_id);
    expect(bodyReuse.gateway_order.id).toBe(body1.gateway_order.id);

    const expectedSplit = computePaymentSplitPaise({ totalPaise: 75000 });
    const row1 = await ownerPool.query(
      `SELECT attempt_number, total_amount::text, worker_initial_payout::text, warranty_hold_amount::text, platform_gross_fee::text, status
       FROM public.payments WHERE id = $1`,
      [body1.payment_id]
    );
    expect(row1.rows[0]).toMatchObject({
      attempt_number: 1,
      total_amount: "750.00",
      worker_initial_payout: paiseToDecimalString(expectedSplit.workerInitialPayoutPaise),
      warranty_hold_amount: paiseToDecimalString(expectedSplit.warrantyHoldPaise),
      platform_gross_fee: paiseToDecimalString(expectedSplit.platformGrossFeePaise),
      status: "pending",
    });

    // Guardrail 1: Tampered signature returns 400 and writes nothing to DB
    const webhookHandler = createWebhookHandler({
      dbClient: appClient,
      envSource: webhookEnv,
    });

    const badSigRes = await webhookHandler(
      makeSignedWebhookRequest(
        "evt_t12_tampered_1",
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_t12_bad",
                order_id: body1.gateway_order.id,
                notes: { payment_id: body1.payment_id },
              },
            },
          },
        },
        (raw) => raw.replace("pay_t12_bad", "pay_t12_mod")
      ),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(badSigRes.status).toBe(400);

    const badWhCount = await ownerPool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.webhook_events WHERE external_event_id = 'evt_t12_tampered_1'`
    );
    expect(badWhCount.rows[0].cnt).toBe(0);

    // Failed webhook -> transitions to payment_failed
    const failRes = await webhookHandler(
      makeSignedWebhookRequest("evt_t12_fail_1", {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_t12_fail_1",
              order_id: body1.gateway_order.id,
              notes: { payment_id: body1.payment_id },
            },
          },
        },
      }),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(failRes.status).toBe(200);

    const jobAfterFail = await ownerPool.query(
      `SELECT status FROM public.jobs WHERE id = $1`,
      [directJobId]
    );
    expect(jobAfterFail.rows[0].status).toBe("payment_failed");

    // Retry creates attempt_number = 2 via Transition 24
    const payRes2 = await custPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(payRes2.status).toBe(201);
    const body2 = (await payRes2.json()) as {
      payment_id: string;
      gateway_order: { id: string; amount: number };
    };
    expect(body2.payment_id).not.toBe(body1.payment_id);
    expect(body2.gateway_order.id).not.toBe(body1.gateway_order.id);
    expect(body2.gateway_order.amount).toBe(75000);

    // Guardrail 2: Concurrent Promise.all duplicate webhook deliveries (same external_event_id AND distinct external_event_id)
    const capturePayload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_t12_succ_2",
            order_id: body2.gateway_order.id,
            notes: { payment_id: body2.payment_id },
          },
        },
      },
    };
    const orderPaidPayload = {
      event: "order.paid",
      payload: {
        payment: {
          entity: {
            id: "pay_t12_succ_2",
            order_id: body2.gateway_order.id,
          },
        },
        order: {
          entity: {
            id: body2.gateway_order.id,
            notes: { payment_id: body2.payment_id },
          },
        },
      },
    };

    const [capResA, capResB, capResDistinct] = await Promise.all([
      webhookHandler(makeSignedWebhookRequest("evt_t12_cap_same", capturePayload), {
        params: Promise.resolve({ provider: "razorpay" }),
      }),
      webhookHandler(makeSignedWebhookRequest("evt_t12_cap_same", capturePayload), {
        params: Promise.resolve({ provider: "razorpay" }),
      }),
      webhookHandler(makeSignedWebhookRequest("evt_t12_order_paid", orderPaidPayload), {
        params: Promise.resolve({ provider: "razorpay" }),
      }),
    ]);

    expect(capResA.status).toBe(200);
    expect(capResB.status).toBe(200);
    expect(capResDistinct.status).toBe(200);

    const jobPaidCheck = await ownerPool.query(
      `SELECT status, completed_at, warranty_expires_at FROM public.jobs WHERE id = $1`,
      [directJobId]
    );
    expect(jobPaidCheck.rows[0].status).toBe("paid_initial");
    const completedMs = new Date(jobPaidCheck.rows[0].completed_at).getTime();
    const expiresMs = new Date(jobPaidCheck.rows[0].warranty_expires_at).getTime();
    expect(expiresMs - completedMs).toBe(48 * 3600 * 1000);

    const holdsRes = await ownerPool.query(
      `SELECT payment_id, amount::text, status, release_at FROM public.warranty_holds WHERE job_id = $1`,
      [directJobId]
    );
    expect(holdsRes.rows).toHaveLength(1);
    expect(holdsRes.rows[0].payment_id).toBe(body2.payment_id);
    expect(holdsRes.rows[0].amount).toBe(paiseToDecimalString(expectedSplit.warrantyHoldPaise));
    expect(new Date(holdsRes.rows[0].release_at).getTime()).toBe(expiresMs);

    const payoutsRes = await ownerPool.query(
      `SELECT payout_type, amount::text, idempotency_key, payout_account_id, status
       FROM public.payouts WHERE job_id = $1`,
      [directJobId]
    );
    expect(payoutsRes.rows).toHaveLength(1);
    expect(payoutsRes.rows[0]).toMatchObject({
      payout_type: "worker_initial",
      amount: paiseToDecimalString(expectedSplit.workerInitialPayoutPaise),
      idempotency_key: workerInitialPayoutKey(body2.payment_id),
      payout_account_id: PAPI.workerAcct,
      status: "queued",
    });

    const paidEventsRes = await ownerPool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.job_events WHERE job_id = $1 AND to_status = 'paid_initial'`,
      [directJobId]
    );
    expect(paidEventsRes.rows[0].cnt).toBe(1);

    // Subsequent pay call returns 409 already paid
    const alreadyPaidRes = await custPay(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(alreadyPaidRes.status).toBe(409);

    // Production route fail-closed check with signed cookie vs unauthenticated
    const prodUnauth = await prodPayPOST(
      new Request(`http://localhost/api/jobs/${directJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: directJobId }) }
    );
    expect(prodUnauth.status).toBe(401);

    const savedSessionSecret = process.env.SESSION_SIGNING_SECRET;
    process.env.SESSION_SIGNING_SECRET = "t12-session-signing-secret-32-chars!";
    try {
      const token = signSessionToken(
        {
          userId: PAPI.custA,
          role: "customer",
          expSeconds: Math.floor(Date.now() / 1000) + 300,
        },
        process.env.SESSION_SIGNING_SECRET
      );
      const prodPaidConflict = await prodPayPOST(
        new Request(`http://localhost/api/jobs/${directJobId}/pay`, {
          method: "POST",
          headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` },
        }),
        { params: Promise.resolve({ id: directJobId }) }
      );
      expect(prodPaidConflict.status).toBe(409);
    } finally {
      if (savedSessionSecret === undefined) {
        delete process.env.SESSION_SIGNING_SECRET;
      } else {
        process.env.SESSION_SIGNING_SECRET = savedSessionSecret;
      }
    }
  });

  it("queues worker_initial and society_admin_commission on society drive jobs and resolves capture by gateway_order_id alone", async () => {
    const driveJobId = await seedCompletedJob({
      finalPrice: "333.33",
      driveId: PAPI.drive,
      flatId: PAPI.flat,
    });

    const custPay = createPayJobHandler({
      verifier: makeVerifier({ userId: PAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const webhookHandler = createWebhookHandler({
      dbClient: appClient,
      envSource: webhookEnv,
    });

    const payRes = await custPay(
      new Request(`http://localhost/api/jobs/${driveJobId}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: driveJobId }) }
    );
    expect(payRes.status).toBe(201);
    const { payment_id: paymentId, gateway_order: gatewayOrder } = (await payRes.json()) as {
      payment_id: string;
      gateway_order: { id: string; amount: number };
    };
    expect(gatewayOrder.amount).toBe(rupeesToPaise("333.33"));

    // Omit notes.payment_id to exercise gateway_order_id resolution path
    const capRes = await webhookHandler(
      makeSignedWebhookRequest("evt_t12_drive_cap_1", {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_t12_drive_1",
              order_id: gatewayOrder.id,
            },
          },
        },
      }),
      { params: Promise.resolve({ provider: "razorpay" }) }
    );
    expect(capRes.status).toBe(200);

    const expectedSplit = computePaymentSplitPaise({
      totalPaise: 33333,
      isDriveJob: true,
      societyCommissionBps: 250,
    });

    const payouts = await ownerPool.query(
      `SELECT payout_type, recipient_user_id, payout_account_id, amount::text, idempotency_key
       FROM public.payouts WHERE payment_id = $1 ORDER BY payout_type ASC`,
      [paymentId]
    );
    expect(payouts.rows).toHaveLength(2);
    expect(payouts.rows).toEqual([
      {
        payout_type: "worker_initial",
        recipient_user_id: PAPI.workerA,
        payout_account_id: PAPI.workerAcct,
        amount: paiseToDecimalString(expectedSplit.workerInitialPayoutPaise),
        idempotency_key: workerInitialPayoutKey(paymentId),
      },
      {
        payout_type: "society_admin_commission",
        recipient_user_id: PAPI.socAdmin,
        payout_account_id: null,
        amount: paiseToDecimalString(expectedSplit.societyAdminCommissionPaise),
        idempotency_key: societyAdminCommissionKey(paymentId),
      },
    ]);
  });
});
