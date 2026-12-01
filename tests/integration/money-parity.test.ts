import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { sql } from "kysely";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { closePool, createDbClient, withSystem } from "@/lib/db";
import { paiseToDecimalString } from "@/lib/format";
import { computePaymentSplitPaise } from "@/lib/money";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 2 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 2 });

function build120ParityCases(): number[] {
  const cases = new Set<number>([
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    13,
    17,
    25, // exact .5 tie at 200 bps
    30,
    50,
    75, // .5 tie at 200 bps
    99,
    100,
    125,
    199,
    250,
    333,
    625,
    999,
    12000, // visit_fee 120.00
    33333, // MONEY_FLOW worked example
    49999, // MONEY_FLOW worked example
    50000, // MONEY_FLOW worked example
    99999,
    123456,
    999999,
    12500000,
    9999999999, // numeric(10,2) max
  ]);

  // Add deterministic sweep of 90+ distinct odd/fractional paise values
  for (let i = 1; i <= 95; i++) {
    cases.add(i * 137 + (i % 7));
  }

  return Array.from(cases);
}

describe("T11: Node (lib/money.ts) <-> Postgres (public.compute_payment_split) Exact Parity", () => {
  afterAll(async () => {
    await appClient.destroy();
    await closePool();
    await ownerPool.end();
  });

  it("matches public.compute_payment_split() bit-for-bit across 120+ varied amounts for both direct (0 bps) and society (200 bps)", async () => {
    const testAmounts = build120ParityCases();
    expect(testAmounts.length).toBeGreaterThanOrEqual(120);

    await withSystem(async (trx) => {
      for (const totalPaise of testAmounts) {
        for (const commissionBps of [0, 200]) {
          const isDriveJob = commissionBps > 0;
          const tsSplit = computePaymentSplitPaise({
            totalPaise,
            isDriveJob,
            societyCommissionBps: commissionBps,
          });

          const totalStr = paiseToDecimalString(totalPaise);
          const dbRes = await sql<{
            total_amount: string;
            worker_initial_payout: string;
            warranty_hold_amount: string;
            platform_gross_fee: string;
            society_admin_commission: string;
          }>`
            SELECT
              total_amount,
              worker_initial_payout,
              warranty_hold_amount,
              platform_gross_fee,
              society_admin_commission
            FROM public.compute_payment_split(
              ${totalStr}::numeric(10,2),
              8000,
              800,
              1200,
              ${commissionBps}::int
            )
          `.execute(trx);

          const row = dbRes.rows[0];
          expect(row).toBeDefined();
          expect(row!.total_amount).toBe(totalStr);
          expect(row!.worker_initial_payout).toBe(
            paiseToDecimalString(tsSplit.workerInitialPayoutPaise)
          );
          expect(row!.warranty_hold_amount).toBe(
            paiseToDecimalString(tsSplit.warrantyHoldPaise)
          );
          expect(row!.platform_gross_fee).toBe(
            paiseToDecimalString(tsSplit.platformGrossFeePaise)
          );
          expect(row!.society_admin_commission).toBe(
            paiseToDecimalString(tsSplit.societyAdminCommissionPaise)
          );
        }
      }
    }, appClient);
  });

  it("satisfies public.payments CHECK (worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount) on real row inserts", async () => {
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      const custId = "a1200000-0000-4000-8000-000000000001";
      const skillId = "d1210000-0000-4000-8000-000000000001";
      const svcId = "d1220000-0000-4000-8000-000000000001";
      const jobId = "e1230000-0000-4000-8000-000000000001";

      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES ($1, 'T11 Parity Cust', '+917120000001')`,
        [custId]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'carpenter_t11_parity')`,
        [skillId]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'T11 Split Service', 'standard', 120.00, 333.33, true)`,
        [svcId, skillId]
      );
      await client.query(
        `INSERT INTO public.jobs (id, box_code, customer_id, service_id, status, service_address, location, base_price)
         VALUES ($1, 'T11PARITY1', $2, $3, 'work_completed', '12 Parity Rd', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 333.33)`,
        [jobId, custId, svcId]
      );

      const split = computePaymentSplitPaise({
        totalPaise: 33_333,
        isDriveJob: true,
        societyCommissionBps: 200,
      });

      const insertRes = await client.query(
        `INSERT INTO public.payments (
           job_id,
           attempt_number,
           total_amount,
           worker_share_bps,
           warranty_hold_bps,
           platform_fee_bps,
           worker_initial_payout,
           warranty_hold_amount,
           platform_gross_fee,
           society_admin_commission
         ) VALUES ($1, 1, $2, 8000, 800, 1200, $3, $4, $5, $6)
         RETURNING platform_net_revenue`,
        [
          jobId,
          paiseToDecimalString(split.totalPaise),
          paiseToDecimalString(split.workerInitialPayoutPaise),
          paiseToDecimalString(split.warrantyHoldPaise),
          paiseToDecimalString(split.platformGrossFeePaise),
          paiseToDecimalString(split.societyAdminCommissionPaise),
        ]
      );

      // 333.33 -> platformGross = 40.00, societyCommission = round_half_up(33333 * 200 / 10000) = 667 (6.67), net = 33.33
      expect(insertRes.rows[0]?.platform_net_revenue).toBe("33.33");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
