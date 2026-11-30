import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { closePool, createDbClient, withActor, withSystem } from "@/lib/db";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL });
const appClient = createDbClient(LOCAL_APP_URL, { max: 2 });

const IDS = {
  custA: "10000000-0000-4000-8000-000000000001",
  custB: "10000000-0000-4000-8000-000000000002",
  workerA: "20000000-0000-4000-8000-000000000001",
  workerB: "20000000-0000-4000-8000-000000000002",
  reworkW: "20000000-0000-4000-8000-000000000003",
  adminA: "30000000-0000-4000-8000-000000000001",
  adminB: "30000000-0000-4000-8000-000000000002",
  ops: "40000000-0000-4000-8000-000000000001",
  skill: "50000000-0000-4000-8000-000000000001",
  svc: "51000000-0000-4000-8000-000000000001",
  socA: "60000000-0000-4000-8000-000000000001",
  socB: "60000000-0000-4000-8000-000000000002",
  flatA: "61000000-0000-4000-8000-000000000001",
  flatB: "61000000-0000-4000-8000-000000000002",
  driveA: "62000000-0000-4000-8000-000000000001",
  driveB: "62000000-0000-4000-8000-000000000002",
  jobOpen: "70000000-0000-4000-8000-000000000001",
  jobAssignedA: "70000000-0000-4000-8000-000000000002",
  jobClosedA: "70000000-0000-4000-8000-000000000003",
  jobB: "70000000-0000-4000-8000-000000000004",
  jobDriveA: "70000000-0000-4000-8000-000000000005",
  jobDriveB: "70000000-0000-4000-8000-000000000006",
  payA: "80000000-0000-4000-8000-000000000001",
  payB: "80000000-0000-4000-8000-000000000002",
  claimA: "81000000-0000-4000-8000-000000000001",
} as const;

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(`
      TRUNCATE TABLE
        public.ratings,
        public.incidents,
        public.disputes,
        public.refunds,
        public.payouts,
        public.warranty_claims,
        public.warranty_holds,
        public.payments,
        public.job_events,
        public.price_revisions,
        public.job_messages,
        public.job_offers,
        public.jobs,
        public.drives,
        public.society_members,
        public.flats,
        public.societies,
        public.services,
        public.worker_skills,
        public.skills,
        public.worker_profiles,
        public.payout_accounts,
        public.device_tokens,
        public.users
      CASCADE;
    `);
  } finally {
    client.release();
  }
}

describe("RLS Matrix Integration via withActor (giggs_app_local, NOBYPASSRLS)", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
          ($1, 'Cust Alpha', '+919700000001'),
          ($2, 'Cust Beta', '+919700000002'),
          ($3, 'Worker Alpha', '+919700000003'),
          ($4, 'Worker Beta', '+919700000004'),
          ($5, 'Rework Worker', '+919700000005'),
          ($6, 'Admin Alpha', '+919700000006'),
          ($7, 'Admin Beta', '+919700000007'),
          ($8, 'Ops User', '+919700000008')`,
        [IDS.custA, IDS.custB, IDS.workerA, IDS.workerB, IDS.reworkW, IDS.adminA, IDS.adminB, IDS.ops]
      );
      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, is_available) VALUES
          ($1, 'verified', 'kyc_ref_a', true),
          ($2, 'verified', 'kyc_ref_b', true),
          ($3, 'verified', 'kyc_ref_rw', true)`,
        [IDS.workerA, IDS.workerB, IDS.reworkW]
      );
      await client.query(
        `INSERT INTO public.payout_accounts (user_id, account_type, upi_vpa, account_last4, provider_fund_account_id) VALUES
          ($1, 'upi', 'wa@upi', '1111', 'fa_int_a'),
          ($2, 'upi', 'wb@upi', '2222', 'fa_int_b')`,
        [IDS.workerA, IDS.workerB]
      );
      await client.query(`INSERT INTO public.skills (id, name) VALUES ($1, 'carpenter')`, [IDS.skill]);
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, visit_fee, base_rate) VALUES ($1, $2, 'Door Hinge Fix', 99.00, 450.00)`,
        [IDS.svc, IDS.skill]
      );
      await client.query(
        `INSERT INTO public.societies (id, name, address, location, admin_user_id, commission_bps) VALUES
          ($1, 'Soc Alpha', 'Addr Alpha', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, $3, 200),
          ($2, 'Soc Beta', 'Addr Beta', ST_SetSRID(ST_MakePoint(77.74, 12.97), 4326)::geography, $4, 250)`,
        [IDS.socA, IDS.socB, IDS.adminA, IDS.adminB]
      );
      await client.query(
        `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES ($1, $3, 'A', '101'), ($2, $4, 'B', '202')`,
        [IDS.flatA, IDS.flatB, IDS.socA, IDS.socB]
      );
      await client.query(
        `INSERT INTO public.society_members (user_id, flat_id, status, approved_by, approved_at) VALUES
          ($1, $3, 'approved', $5, now()),
          ($2, $4, 'approved', $6, now())`,
        [IDS.custA, IDS.custB, IDS.flatA, IDS.flatB, IDS.adminA, IDS.adminB]
      );
      await client.query(
        `INSERT INTO public.drives (id, society_id, skill_id, scheduled_date, share_link_token, status, expires_at) VALUES
          ($1, $3, $5, current_date + 1, 'tok_drv_a', 'open', now() + interval '2 days'),
          ($2, $4, $5, current_date + 1, 'tok_drv_b', 'open', now() + interval '2 days')`,
        [IDS.driveA, IDS.driveB, IDS.socA, IDS.socB, IDS.skill]
      );
      await client.query(
        `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, drive_id, flat_id, service_id, status, service_address, location, base_price, channel_closed_at, arrival_otp_hash) VALUES
          ($1, 'INT_OPEN_1', $7, NULL, NULL, NULL, $9, 'open', 'Secret Open Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 450.00, NULL, NULL),
          ($2, 'INT_ASSN_A', $7, $10, NULL, NULL, $9, 'assigned', 'Secret Addr A', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 450.00, NULL, 'otp_a'),
          ($3, 'INT_CLSD_A', $7, $10, NULL, NULL, $9, 'closed', 'Secret Closed Addr A', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 450.00, now(), NULL),
          ($4, 'INT_JOB_B1', $8, $11, NULL, NULL, $9, 'assigned', 'Secret Addr B', ST_SetSRID(ST_MakePoint(77.74, 12.97), 4326)::geography, 450.00, NULL, 'otp_b'),
          ($5, 'INT_DRVA_1', $7, NULL, $12, $14, $9, 'queued_for_drive', NULL, ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 450.00, NULL, 'secret_drive_otp'),
          ($6, 'INT_DRVB_1', $8, NULL, $13, $15, $9, 'queued_for_drive', NULL, ST_SetSRID(ST_MakePoint(77.74, 12.97), 4326)::geography, 450.00, NULL, NULL)`,
        [
          IDS.jobOpen,
          IDS.jobAssignedA,
          IDS.jobClosedA,
          IDS.jobB,
          IDS.jobDriveA,
          IDS.jobDriveB,
          IDS.custA,
          IDS.custB,
          IDS.svc,
          IDS.workerA,
          IDS.workerB,
          IDS.driveA,
          IDS.driveB,
          IDS.flatA,
          IDS.flatB,
        ]
      );
      await client.query(
        `INSERT INTO public.job_offers (job_id, worker_id, approx_distance_km, offered_price, expires_at) VALUES
          ($1, $2, 1.00, 450.00, now() + interval '5 minutes'),
          ($1, $3, 2.00, 450.00, now() + interval '5 minutes')`,
        [IDS.jobOpen, IDS.workerA, IDS.workerB]
      );
      await client.query(
        `INSERT INTO public.job_messages (job_id, sender_id, body) VALUES
          ($1, $4, 'Open chat A'),
          ($2, $4, 'Closed chat A'),
          ($3, $5, 'Chat B')`,
        [IDS.jobAssignedA, IDS.jobClosedA, IDS.jobB, IDS.custA, IDS.custB]
      );
      await client.query(
        `INSERT INTO public.payments (id, job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status) VALUES
          ($1, $3, 450.00, 360.00, 36.00, 54.00, 'paid'),
          ($2, $4, 450.00, 360.00, 36.00, 54.00, 'paid')`,
        [IDS.payA, IDS.payB, IDS.jobAssignedA, IDS.jobB]
      );
      await client.query(
        `INSERT INTO public.warranty_claims (id, job_id, rework_worker_id, reason) VALUES ($1, $2, $3, 'Hinge loose')`,
        [IDS.claimA, IDS.jobClosedA, IDS.reworkW]
      );
      await client.query(
        `INSERT INTO public.payouts (job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key) VALUES
          ($1, $3, $5, 'worker_initial', 360.00, $7),
          ($2, $4, $6, 'worker_initial', 360.00, $8)`,
        [
          IDS.jobAssignedA,
          IDS.jobB,
          IDS.payA,
          IDS.payB,
          IDS.workerA,
          IDS.workerB,
          `${IDS.payA}:worker_initial`,
          `${IDS.payB}:worker_initial`,
        ]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await cleanupFixtures();
    await appClient.destroy();
    await closePool();
    await ownerPool.end();
  });

  it("unset actor via withSystem reads 0 rows across protected tables and views", async () => {
    const counts = await withSystem(async (trx) => {
      const [jobs, users, skills, profiles, driveJobs] = await Promise.all([
        trx.selectFrom("jobs").select("id").execute(),
        trx.selectFrom("users").select("id").execute(),
        trx.selectFrom("skills").select("id").execute(),
        trx.selectFrom("public_profiles").select(["id", "full_name"]).execute(),
        trx.selectFrom("society_drive_jobs").select("id").execute(),
      ]);
      return {
        jobs: jobs.length,
        users: users.length,
        skills: skills.length,
        profiles: profiles.length,
        driveJobs: driveJobs.length,
      };
    }, appClient);

    expect(counts).toEqual({
      jobs: 0,
      users: 0,
      skills: 0,
      profiles: 0,
      driveJobs: 0,
    });
  });

  it("(a) unassigned worker reads 0 rows from open jobs directly", async () => {
    const jobs = await withActor(
      { userId: IDS.workerA, role: "worker" },
      async (trx) => trx.selectFrom("jobs").select(["id", "status"]).execute(),
      appClient
    );

    expect(jobs.some((j) => j.id === IDS.jobOpen || j.status === "open")).toBe(false);
    expect(jobs.map((j) => j.id).sort()).toEqual([IDS.jobAssignedA, IDS.jobClosedA].sort());
  });

  it("(b) Customer A cannot read Customer B jobs, payments, job_messages, or users row", async () => {
    const res = await withActor(
      { userId: IDS.custA, role: "customer" },
      async (trx) => ({
        jobs: await trx.selectFrom("jobs").select("id").execute(),
        payments: await trx.selectFrom("payments").select(["id", "job_id"]).execute(),
        messages: await trx.selectFrom("job_messages").select(["job_id", "body"]).execute(),
        users: await trx.selectFrom("users").select(["id", "phone"]).execute(),
      }),
      appClient
    );

    expect(res.jobs.some((j) => j.id === IDS.jobB)).toBe(false);
    expect(res.payments.map((p) => p.id)).toEqual([IDS.payA]);
    expect(res.messages.some((m) => m.job_id === IDS.jobB)).toBe(false);
    expect(res.users.map((u) => u.id)).toEqual([IDS.custA]);
  });

  it("(c) Worker A cannot read Worker B job_offers, payout_accounts, or payouts", async () => {
    const res = await withActor(
      { userId: IDS.workerA, role: "worker" },
      async (trx) => ({
        offers: await trx.selectFrom("job_offers").select(["worker_id"]).execute(),
        accounts: await trx
          .selectFrom("payout_accounts")
          .select(["id", "user_id", "account_last4"])
          .execute(),
        payouts: await trx.selectFrom("payouts").select(["recipient_user_id", "amount"]).execute(),
      }),
      appClient
    );

    expect(res.offers).toHaveLength(1);
    expect(res.offers[0]?.worker_id).toBe(IDS.workerA);
    expect(res.accounts).toHaveLength(1);
    expect(res.accounts[0]?.user_id).toBe(IDS.workerA);
    expect(res.payouts).toHaveLength(1);
    expect(res.payouts[0]?.recipient_user_id).toBe(IDS.workerA);
  });

  it("(d) Society Admin A isolates drives/flats/members, uses society_drive_jobs, cannot read jobs directly, and cannot edit commission_bps", async () => {
    const res = await withActor(
      { userId: IDS.adminA, role: "society_admin" },
      async (trx) => ({
        drives: await trx.selectFrom("drives").select(["id", "society_id"]).execute(),
        flats: await trx.selectFrom("flats").select(["id", "society_id"]).execute(),
        members: await trx.selectFrom("society_members").select(["user_id", "flat_id"]).execute(),
        directJobs: await trx.selectFrom("jobs").select("id").execute(),
        driveJobsView: await trx
          .selectFrom("society_drive_jobs")
          .select(["id", "drive_id", "flat_id", "service_id", "status"])
          .execute(),
      }),
      appClient
    );

    expect(res.drives.map((d) => d.id)).toEqual([IDS.driveA]);
    expect(res.flats.map((f) => f.id)).toEqual([IDS.flatA]);
    expect(res.members.map((m) => m.flat_id)).toEqual([IDS.flatA]);
    expect(res.directJobs).toHaveLength(0);
    expect(res.driveJobsView.map((j) => j.id)).toEqual([IDS.jobDriveA]);

    // Allowed: update name and address
    await withActor(
      { userId: IDS.adminA, role: "society_admin" },
      async (trx) => {
        await trx
          .updateTable("societies")
          .set({ name: "Soc Alpha Updated" })
          .where("id", "=", IDS.socA)
          .execute();
      },
      appClient
    );

    // Denied: update commission_bps
    await expect(
      withActor(
        { userId: IDS.adminA, role: "society_admin" },
        async (trx) => {
          await trx
            .updateTable("societies")
            .set({ commission_bps: 500 })
            .where("id", "=", IDS.socA)
            .execute();
        },
        appClient
      )
    ).rejects.toThrow(/society_admin may only update society name and address/);
  });

  it("(e) Counterparty reads full_name via public_profiles while users.phone stays inaccessible", async () => {
    const res = await withActor(
      { userId: IDS.custA, role: "customer" },
      async (trx) => ({
        profiles: await trx.selectFrom("public_profiles").select(["id", "full_name"]).execute(),
        directUsers: await trx.selectFrom("users").select(["id", "phone"]).execute(),
      }),
      appClient
    );

    const visibleIds = res.profiles.map((p) => p.id).sort();
    expect(visibleIds).toEqual([IDS.custA, IDS.workerA, IDS.reworkW].sort());
    expect(res.profiles.some((p) => p.id === IDS.custB || p.id === IDS.workerB)).toBe(false);
    expect(res.directUsers.map((u) => u.id)).toEqual([IDS.custA]);
  });

  it("job_messages allows SELECT after channel_closed_at but denies INSERT once closed", async () => {
    const closedMessages = await withActor(
      { userId: IDS.custA, role: "customer" },
      async (trx) =>
        trx
          .selectFrom("job_messages")
          .select(["job_id", "body"])
          .where("job_id", "=", IDS.jobClosedA)
          .execute(),
      appClient
    );
    expect(closedMessages).toHaveLength(1);
    expect(closedMessages[0]?.body).toBe("Closed chat A");

    await expect(
      withActor(
        { userId: IDS.custA, role: "customer" },
        async (trx) => {
          await trx
            .insertInto("job_messages")
            .values({
              job_id: IDS.jobClosedA,
              sender_id: IDS.custA,
              body: "Blocked closed reply",
            })
            .execute();
        },
        appClient
      )
    ).rejects.toThrow(/row-level security policy/);
  });

  it("super_admin reads across tenants via withActor while webhook_events remains inaccessible", async () => {
    const count = await withActor(
      { userId: IDS.ops, role: "super_admin" },
      async (trx) => {
        const jobs = await trx.selectFrom("jobs").select("id").execute();
        return jobs.length;
      },
      appClient
    );
    expect(count).toBe(6);

    await expect(
      withActor(
        { userId: IDS.ops, role: "super_admin" },
        async (trx) => {
          await sql`SELECT 1 FROM public.webhook_events`.execute(trx);
        },
        appClient
      )
    ).rejects.toThrow(/permission denied/);
  });
});
