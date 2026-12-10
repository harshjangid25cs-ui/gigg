import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { createDbClient } from "@/lib/db";
import {
  createPayJobHandler,
  createPayUpiHandler,
} from "@/lib/api/handlers/payments";
import {
  createAdminPaymentsHandler,
  createAdminSetJobPriceHandler,
  createAdminVerifyUpiHandler,
  createUpdatePlatformSettingsHandler,
} from "@/lib/api/handlers/admin";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 4 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 8 });

const IDS = {
  admin: "a7100000-0000-4000-8000-000000000001",
  cust: "a7100000-0000-4000-8000-000000000002",
  worker: "a7100000-0000-4000-8000-000000000003",
  skill: "a7100000-0000-4000-8000-000000000004",
  service: "a7100000-0000-4000-8000-000000000005",
  job1: "a7100000-0000-4000-8000-000000000006",
  job2: "a7100000-0000-4000-8000-000000000007",
} as const;

function makeVerifier(
  session: { userId: string; role: string } | null
): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.payouts WHERE job_id IN ($1, $2)`,
      [IDS.job1, IDS.job2]
    );
    await client.query(
      `DELETE FROM public.warranty_holds WHERE job_id IN ($1, $2)`,
      [IDS.job1, IDS.job2]
    );
    await client.query(
      `DELETE FROM public.payments WHERE job_id IN ($1, $2)`,
      [IDS.job1, IDS.job2]
    );
    await client.query(
      `DELETE FROM public.job_events WHERE job_id IN ($1, $2)`,
      [IDS.job1, IDS.job2]
    );
    await client.query(`DELETE FROM public.jobs WHERE id IN ($1, $2)`, [
      IDS.job1,
      IDS.job2,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [
      IDS.service,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [IDS.skill]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      IDS.worker,
    ]);
    await client.query(`DELETE FROM public.users WHERE id IN ($1, $2, $3)`, [
      IDS.admin,
      IDS.cust,
      IDS.worker,
    ]);
  } finally {
    client.release();
  }
}

describe("Direct UPI gateway & admin pricing integration", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query(
        `UPDATE public.platform_settings
         SET merchant_upi_vpa = 'giggs@okaxis',
             merchant_payee_name = 'Giggs Home Services',
             active_payment_gateway = 'auto',
             upi_auto_confirm = false,
             upi_adjustment_bps = 0
         WHERE id = 1`
      );
      await client.query(
        `INSERT INTO public.users (id, phone, full_name, role, onboarded_at)
         VALUES
           ($1, '+919829071001', 'UPI Integ Admin', 'super_admin', now()),
           ($2, '+919829071002', 'UPI Integ Cust', 'customer', now()),
           ($3, '+919829071003', 'UPI Integ Worker', 'worker', now())`,
        [IDS.admin, IDS.cust, IDS.worker]
      );
      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
         VALUES ($1, 'verified', true)`,
        [IDS.worker]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'upi_integ_skill')`,
        [IDS.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'UPI Pipe Check', 'standard', 120.00, 600.00, true)`,
        [IDS.service, IDS.skill]
      );
      await client.query(
        `INSERT INTO public.jobs (
           id, box_code, customer_id, worker_id, service_id, status,
           service_address, location, base_price, completed_at, after_photo_path
         ) VALUES
         ($1, 'UPIINT01', $3, $4, $5, 'work_completed', 'Jaipur 1',
          public.ST_SetSRID(public.ST_MakePoint(75.8, 26.9), 4326)::public.geography,
          600.00, now(), 'jobs/a7100000-0000-4000-8000-000000000006/after_photo/00000000-0000-0000-0000-000000000001.jpg'),
         ($2, 'UPIINT02', $3, $4, $5, 'work_completed', 'Jaipur 2',
          public.ST_SetSRID(public.ST_MakePoint(75.8, 26.9), 4326)::public.geography,
          500.00, now(), 'jobs/a7100000-0000-4000-8000-000000000007/after_photo/00000000-0000-0000-0000-000000000002.jpg')`,
        [IDS.job1, IDS.job2, IDS.cust, IDS.worker, IDS.service]
      );
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    const client = await ownerPool.connect();
    try {
      await client.query(
        `UPDATE public.platform_settings
         SET merchant_upi_vpa = 'giggs@okaxis',
             merchant_payee_name = 'Giggs Home Services',
             active_payment_gateway = 'auto',
             upi_auto_confirm = false,
             upi_adjustment_bps = 0
         WHERE id = 1`
      );
    } finally {
      client.release();
    }
    await cleanupFixtures();
    await ownerPool.end();
    await appClient.destroy();
  });

  it("supports admin UPI/QR price configuration, customer QR & UTR submission, rejection reversal, and manual approval", async () => {
    const adminVerifier = makeVerifier({ userId: IDS.admin, role: "super_admin" });
    const custVerifier = makeVerifier({ userId: IDS.cust, role: "customer" });

    const patchSettings = createUpdatePlatformSettingsHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    });
    const setJobPrice = createAdminSetJobPriceHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    });
    const payInit = createPayJobHandler({
      verifier: custVerifier,
      dbClient: appClient,
    });
    const payUpi = createPayUpiHandler({
      verifier: custVerifier,
      dbClient: appClient,
    });
    const listPayments = createAdminPaymentsHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    });
    const verifyUpi = createAdminVerifyUpiHandler({
      verifier: adminVerifier,
      dbClient: appClient,
    });

    // 1. Admin attempts to enable upi_auto_confirm: true -> must fail closed (422)
    const blockedAutoRes = await patchSettings(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ upi_auto_confirm: true }),
      })
    );
    expect(blockedAutoRes.status).toBe(422);

    // 1b. Admin configures live UPI ID, payee name, direct_upi_utr mode, and -500 bps discount
    const settingsRes = await patchSettings(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchant_upi_vpa: "company.giggs@okicici",
          merchant_payee_name: "Giggs Official",
          active_payment_gateway: "direct_upi_utr",
          upi_auto_confirm: false,
          upi_adjustment_bps: -500,
        }),
      })
    );
    expect(settingsRes.status).toBe(200);
    const settingsJson = (await settingsRes.json()) as {
      merchant_upi_vpa: string;
      upi_auto_confirm: boolean;
      upi_adjustment_bps: number;
    };
    expect(settingsJson.merchant_upi_vpa).toBe("company.giggs@okicici");
    expect(settingsJson.upi_auto_confirm).toBe(false);
    expect(settingsJson.upi_adjustment_bps).toBe(-500);

    // 2. Admin overrides job1 price to ₹1000
    const priceRes = await setJobPrice(
      new Request(`http://localhost/api/admin/jobs/${IDS.job1}/price`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ final_price: 1000, reason: "Heavy fixture swap" }),
      }),
      { params: Promise.resolve({ id: IDS.job1 }) }
    );
    expect(priceRes.status).toBe(200);
    const priceJson = (await priceRes.json()) as { final_price: number };
    expect(priceJson.final_price).toBe(1000);

    // 3. Customer calls POST /pay -> gets QR for ₹950 (-5% of ₹1000) to company.giggs@okicici
    const initRes = await payInit(
      new Request(`http://localhost/api/jobs/${IDS.job1}/pay`, { method: "POST" }),
      { params: Promise.resolve({ id: IDS.job1 }) }
    );
    expect(initRes.status).toBe(201);
    const initJson = (await initRes.json()) as {
      payment_id: string;
      gateway_mode: string;
      gateway_order: unknown;
      direct_upi: {
        merchant_vpa: string;
        payee_name: string;
        amount: number;
        upi_adjustment_amount: number;
        upi_uri: string;
        qr_data_url: string;
      };
    };
    expect(initJson.gateway_mode).toBe("direct_upi_utr");
    expect(initJson.gateway_order).toBeNull();
    expect(initJson.direct_upi.merchant_vpa).toBe("company.giggs@okicici");
    expect(initJson.direct_upi.amount).toBe(950);
    expect(initJson.direct_upi.upi_adjustment_amount).toBe(-50);
    expect(initJson.direct_upi.qr_data_url.startsWith("data:image/png;base64,")).toBe(true);

    // 4. Customer submits valid 12-digit UTR -> stays pending/work_completed with zero holds or payouts until admin verifies
    const utrRes = await payUpi(
      new Request(`http://localhost/api/jobs/${IDS.job1}/pay-upi`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          utr_number: "998877665544",
          payer_vpa: "raj@okaxis",
        }),
      }),
      { params: Promise.resolve({ id: IDS.job1 }) }
    );
    expect(utrRes.status).toBe(200);
    const utrJson = (await utrRes.json()) as {
      payment_id: string;
      status: string;
      job_status: string;
      upi_verification_status: string;
      total_amount: number;
      auto_confirmed: boolean;
    };
    expect(utrJson.status).toBe("pending");
    expect(utrJson.job_status).toBe("work_completed");
    expect(utrJson.upi_verification_status).toBe("pending_verification");
    expect(utrJson.total_amount).toBe(950);
    expect(utrJson.auto_confirmed).toBe(false);

    const checkClient = await ownerPool.connect();
    try {
      const holdRes = await checkClient.query(
        `SELECT count(*)::int AS cnt FROM public.warranty_holds WHERE job_id = $1`,
        [IDS.job1]
      );
      const payoutRes = await checkClient.query(
        `SELECT count(*)::int AS cnt FROM public.payouts WHERE job_id = $1`,
        [IDS.job1]
      );
      expect(holdRes.rows[0].cnt).toBe(0);
      expect(payoutRes.rows[0].cnt).toBe(0);
    } finally {
      checkClient.release();
    }

    // 5. Same UTR replayed on job2 is rejected with 409 conflict
    const replayRes = await payUpi(
      new Request(`http://localhost/api/jobs/${IDS.job2}/pay-upi`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ utr_number: "998877665544" }),
      }),
      { params: Promise.resolve({ id: IDS.job2 }) }
    );
    expect(replayRes.status).toBe(409);

    // 6. Admin lists pending queue & rejects UTR -> job1 reverts to payment_failed
    const listRes = await listPayments(
      new Request("http://localhost/api/admin/payments?status=pending_verification")
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      payments: Array<{ id: string; utr_number: string | null }>;
    };
    expect(listJson.payments.some((p) => p.id === utrJson.payment_id)).toBe(true);

    const rejectRes = await verifyUpi(
      new Request(
        `http://localhost/api/admin/payments/${utrJson.payment_id}/verify-upi`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            decision: "rejected",
            notes: "Bank statement did not receive UTR",
          }),
        }
      ),
      { params: Promise.resolve({ id: utrJson.payment_id }) }
    );
    expect(rejectRes.status).toBe(200);
    const rejectJson = (await rejectRes.json()) as {
      upi_verification_status: string;
      payment_status: string;
      job_status: string;
    };
    expect(rejectJson.upi_verification_status).toBe("rejected");
    expect(rejectJson.payment_status).toBe("failed");
    expect(rejectJson.job_status).toBe("payment_failed");

    // 7. Admin resets adjustment -> customer retries -> manual verify
    await patchSettings(
      new Request("http://localhost/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          upi_adjustment_bps: 0,
        }),
      })
    );

    const retryRes = await payUpi(
      new Request(`http://localhost/api/jobs/${IDS.job1}/pay-upi`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ utr_number: "112233445566" }),
      }),
      { params: Promise.resolve({ id: IDS.job1 }) }
    );
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as {
      payment_id: string;
      status: string;
      job_status: string;
      auto_confirmed: boolean;
    };
    expect(retryJson.status).toBe("pending");
    expect(retryJson.job_status).toBe("work_completed");
    expect(retryJson.auto_confirmed).toBe(false);

    const approveRes = await verifyUpi(
      new Request(
        `http://localhost/api/admin/payments/${retryJson.payment_id}/verify-upi`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            decision: "verified",
            notes: "Verified against bank SMS",
          }),
        }
      ),
      { params: Promise.resolve({ id: retryJson.payment_id }) }
    );
    expect(approveRes.status).toBe(200);
    const approveJson = (await approveRes.json()) as {
      upi_verification_status: string;
      payment_status: string;
      job_status: string;
    };
    expect(approveJson.upi_verification_status).toBe("verified");
    expect(approveJson.payment_status).toBe("paid");
    expect(approveJson.job_status).toBe("paid_initial");
  });
});
