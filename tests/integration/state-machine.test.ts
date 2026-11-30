import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { closePool, createDbClient, withActor, withSystem } from "@/lib/db";
import type { AppRole } from "@/lib/auth";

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

// ---------------------------------------------------------------------------
// Fixed UUIDs — keep disjoint from rls.test.ts (IDs start with 'e' prefix)
// ---------------------------------------------------------------------------
const SM = {
  custA:   "e1000000-0000-4000-8000-000000000001",
  custB:   "e1000000-0000-4000-8000-000000000002",
  workerA: "e2000000-0000-4000-8000-000000000001",
  workerB: "e2000000-0000-4000-8000-000000000002",
  reworkW: "e2000000-0000-4000-8000-000000000003",
  ops:     "e3000000-0000-4000-8000-000000000001",
  skill:   "e4000000-0000-4000-8000-000000000001",
  svc:     "e4100000-0000-4000-8000-000000000001",
  soc:     "e5000000-0000-4000-8000-000000000001",
  flat:    "e5100000-0000-4000-8000-000000000001",
  drive:   "e5200000-0000-4000-8000-000000000001",
} as const;

const GEO = "ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ownerQuery(text: string, values?: unknown[]) {
  const client = await ownerPool.connect();
  try {
    return await client.query(text, values);
  } finally {
    client.release();
  }
}

/** Insert a job in a given status (as owner, bypassing RLS) and return its id. */
async function seedJob(params: {
  boxCode: string;
  status: string;
  workerId?: string;
  driveId?: string;
  flatId?: string;
  afterPhotoPath?: string;
  claimedAt?: boolean;
  expiresInFuture?: boolean;
  isExpired?: boolean;
  completedAt?: boolean;
  channelClosedAt?: boolean;
}): Promise<string> {
  const { rows } = await ownerQuery(
    `INSERT INTO public.jobs (
       box_code, customer_id, worker_id, drive_id, flat_id,
       service_id, status, service_address, location,
       base_price, claimed_at, expires_at, completed_at, channel_closed_at,
       after_photo_path
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, 'SM test addr', ${GEO},
       500.00,
       ${params.claimedAt ? "now()" : "NULL"},
       ${params.expiresInFuture ? "now() + interval '2 hours'" : params.isExpired ? "now() - interval '1 minute'" : "NULL"},
       ${params.completedAt ? "now()" : "NULL"},
       ${params.channelClosedAt ? "now()" : "NULL"},
       $8
     ) RETURNING id`,
    [
      params.boxCode,
      SM.custA,
      params.workerId ?? null,
      params.driveId ?? null,
      params.flatId ?? null,
      SM.svc,
      params.status,
      params.afterPhotoPath ?? null,
    ]
  );
  return rows[0].id as string;
}

/** Read the latest job_events row for a job (ordered by created_at DESC). */
async function latestEvent(jobId: string) {
  const { rows } = await ownerQuery(
    `SELECT from_status, to_status, actor_user_id, metadata
       FROM public.job_events
      WHERE job_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [jobId]
  );
  return rows[0] as {
    from_status: string | null;
    to_status: string;
    actor_user_id: string | null;
    metadata: unknown;
  } | undefined;
}

/** Count total job_events rows for a job. */
async function eventCount(jobId: string): Promise<number> {
  const { rows } = await ownerQuery(
    `SELECT count(*)::int AS n FROM public.job_events WHERE job_id = $1`,
    [jobId]
  );
  return rows[0].n as number;
}

/** Call transition_job via sql template as the given actor. */
async function callTransition(
  actor: { userId: string; role: AppRole },
  jobId: string,
  toStatus: string,
  meta?: Record<string, unknown>
) {
  return withActor(
    actor,
    async (trx) => {
      const metaArg = meta ? JSON.stringify(meta) : null;
      const result = await sql`
        SELECT * FROM public.transition_job(
          ${jobId}::uuid,
          ${toStatus}::public.job_status,
          ${metaArg}::jsonb
        )
      `.execute(trx);
      return result.rows[0] as Record<string, unknown>;
    },
    appClient
  );
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

async function cleanupSMFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.disputes WHERE opened_by IN ($1,$2,$3,$4,$5,$6)`,
      [SM.custA, SM.custB, SM.workerA, SM.workerB, SM.reworkW, SM.ops]
    );
    await client.query(
      `DELETE FROM public.warranty_claims wc USING public.jobs j WHERE wc.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [SM.custA, SM.custB]
    );
    await client.query(
      `DELETE FROM public.price_revisions pr USING public.jobs j WHERE pr.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [SM.custA, SM.custB]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [SM.custA, SM.custB]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id IN ($1,$2)`, [SM.custA, SM.custB]);
    await client.query(`DELETE FROM public.drives WHERE id = $1`, [SM.drive]);
    await client.query(`DELETE FROM public.society_members WHERE flat_id = $1`, [SM.flat]);
    await client.query(`DELETE FROM public.flats WHERE id = $1`, [SM.flat]);
    await client.query(`DELETE FROM public.societies WHERE id = $1`, [SM.soc]);
    await client.query(
      `DELETE FROM public.worker_skills WHERE worker_id IN ($1,$2,$3)`,
      [SM.workerA, SM.workerB, SM.reworkW]
    );
    await client.query(`DELETE FROM public.services WHERE id = $1`, [SM.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [SM.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id IN ($1,$2,$3)`,
      [SM.workerA, SM.workerB, SM.reworkW]
    );
    await client.query(
      `DELETE FROM public.users WHERE id IN ($1,$2,$3,$4,$5,$6)`,
      [SM.custA, SM.custB, SM.workerA, SM.workerB, SM.reworkW, SM.ops]
    );
  } finally {
    client.release();
  }
}

describe("T04: transition_job() state machine + job_events trigger", () => {
  beforeAll(async () => {
    await cleanupSMFixtures();
    await ownerQuery(
      `INSERT INTO public.users (id, full_name, phone) VALUES
         ($1,'SM Cust A','+917100000001'),
         ($2,'SM Cust B','+917100000002'),
         ($3,'SM Worker A','+917100000003'),
         ($4,'SM Worker B','+917100000004'),
         ($5,'SM Rework W','+917100000005'),
         ($6,'SM Ops','+917100000006')`,
      [SM.custA, SM.custB, SM.workerA, SM.workerB, SM.reworkW, SM.ops]
    );
    await ownerQuery(
      `INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, is_available) VALUES
         ($1,'verified','kyc_sm_a',true),
         ($2,'verified','kyc_sm_b',true),
         ($3,'verified','kyc_sm_rw',true)`,
      [SM.workerA, SM.workerB, SM.reworkW]
    );
    await ownerQuery(`INSERT INTO public.skills (id, name) VALUES ($1,'plumber_sm')`, [SM.skill]);
    await ownerQuery(
      `INSERT INTO public.services (id, skill_id, name, visit_fee, base_rate) VALUES ($1,$2,'Pipe SM',150.00,600.00)`,
      [SM.svc, SM.skill]
    );
    await ownerQuery(
      `INSERT INTO public.societies (id, name, address, location, admin_user_id) VALUES ($1,'SM Soc','SM Rd',${GEO},$2)`,
      [SM.soc, SM.ops]
    );
    await ownerQuery(
      `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES ($1,$2,'SM','001')`,
      [SM.flat, SM.soc]
    );
    await ownerQuery(
      `INSERT INTO public.drives (id, society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
         VALUES ($1,$2,$3,current_date+7,'smdrv','assigned',now()+interval '7 days')`,
      [SM.drive, SM.soc, SM.skill]
    );
  });

  afterAll(async () => {
    await cleanupSMFixtures();
    await appClient.destroy();
    await closePool();
    await ownerPool.end();
  });

  // =========================================================================
  // 1. INSERT trigger: initial job_events row (from_status = NULL)
  // =========================================================================
  it("fires job_events INSERT trigger with from_status=NULL when a job is created", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-TRG1",
      status: "open",
      expiresInFuture: true,
    });
    const ev = await latestEvent(jobId);
    expect(ev).toBeDefined();
    expect(ev!.from_status).toBeNull();
    expect(ev!.to_status).toBe("open");
    expect(ev!.actor_user_id).toBeNull(); // seeded by owner, no app.user_id set
  });

  // =========================================================================
  // 2. No-op guard: SET status = status must NOT insert a job_events row
  // =========================================================================
  it("does not insert job_events row on no-op status update", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NOOP",
      status: "open",
      expiresInFuture: true,
    });
    const before = await eventCount(jobId);
    await ownerQuery(`UPDATE public.jobs SET status = 'open' WHERE id = $1`, [jobId]);
    const after = await eventCount(jobId);
    expect(after).toBe(before); // trigger WHEN clause prevented firing
  });

  // =========================================================================
  // 3. Happy-path transitions with job_events verification
  // =========================================================================

  it("T8: open → cancelled_by_customer; sets cancelled_at; logs event with actor", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T8",
      status: "open",
      expiresInFuture: true,
    });
    const before = await eventCount(jobId);
    const row = await callTransition(
      { userId: SM.custA, role: "customer" },
      jobId,
      "cancelled_by_customer",
      { reason: "changed mind" }
    );
    expect(row.status).toBe("cancelled_by_customer");
    expect(row.cancelled_at).not.toBeNull();
    const ev = await latestEvent(jobId);
    expect(ev!.from_status).toBe("open");
    expect(ev!.to_status).toBe("cancelled_by_customer");
    expect(ev!.actor_user_id).toBe(SM.custA);
    expect((ev!.metadata as Record<string, unknown>)?.reason).toBe("changed mind");
    expect(await eventCount(jobId)).toBe(before + 1);
  });

  it("T9+T16: assigned → arrived_on_site → in_progress; two event rows logged", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T9T16",
      status: "assigned",
      workerId: SM.workerA,
      claimedAt: true,
      expiresInFuture: true,
    });
    const before = await eventCount(jobId);

    // T9
    const row9 = await callTransition(
      { userId: SM.workerA, role: "worker" },
      jobId,
      "arrived_on_site"
    );
    expect(row9.status).toBe("arrived_on_site");

    // T16
    const row16 = await callTransition(
      { userId: SM.workerA, role: "worker" },
      jobId,
      "in_progress"
    );
    expect(row16.status).toBe("in_progress");

    expect(await eventCount(jobId)).toBe(before + 2);
    const ev = await latestEvent(jobId);
    expect(ev!.from_status).toBe("arrived_on_site");
    expect(ev!.to_status).toBe("in_progress");
    expect(ev!.actor_user_id).toBe(SM.workerA);
  });

  it("T11: assigned → open (worker revert); clears worker_id and claimed_at", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T11",
      status: "assigned",
      workerId: SM.workerA,
      claimedAt: true,
      expiresInFuture: true,
    });
    const row = await callTransition(
      { userId: SM.workerA, role: "worker" },
      jobId,
      "open"
    );
    expect(row.status).toBe("open");
    expect(row.worker_id).toBeNull();
    expect(row.claimed_at).toBeNull();
  });

  it("T12: assigned (drive job) → cancelled_by_worker; sets cancelled_at", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T12",
      status: "assigned",
      workerId: SM.workerA,
      claimedAt: true,
      driveId: SM.drive,
      flatId: SM.flat,
    });
    const row = await callTransition(
      { userId: SM.workerA, role: "worker" },
      jobId,
      "cancelled_by_worker"
    );
    expect(row.status).toBe("cancelled_by_worker");
    expect(row.cancelled_at).not.toBeNull();
  });

  it("T18: price_revision_pending → in_progress (approve); sets final_price = proposed_amount", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T18",
      status: "price_revision_pending",
      workerId: SM.workerA,
    });
    await ownerQuery(
      `INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason)
         VALUES ($1, $2, 750.00, 'Extra parts')`,
      [jobId, SM.workerA]
    );
    const row = await callTransition(
      { userId: SM.custA, role: "customer" },
      jobId,
      "in_progress"
    );
    expect(row.status).toBe("in_progress");
    expect(Number(row.final_price)).toBe(750.0);
    const { rows } = await ownerQuery(
      `SELECT status FROM public.price_revisions WHERE job_id = $1`,
      [jobId]
    );
    expect(rows[0].status).toBe("approved");
  });

  it("T19: price_revision_pending → work_completed (reject); final_price = visit_fee; completed_at set", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T19",
      status: "price_revision_pending",
      workerId: SM.workerA,
    });
    await ownerQuery(
      `INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason)
         VALUES ($1, $2, 900.00, 'Full rewire')`,
      [jobId, SM.workerA]
    );
    const row = await callTransition(
      { userId: SM.custA, role: "customer" },
      jobId,
      "work_completed"
    );
    expect(row.status).toBe("work_completed");
    expect(Number(row.final_price)).toBe(150.0); // visit_fee from services
    expect(row.completed_at).not.toBeNull();
    const { rows } = await ownerQuery(
      `SELECT status FROM public.price_revisions WHERE job_id = $1`,
      [jobId]
    );
    expect(rows[0].status).toBe("rejected");
  });

  it("T20: in_progress → work_completed; sets completed_at; requires after_photo_path", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T20",
      status: "in_progress",
      workerId: SM.workerA,
      afterPhotoPath: "r2/jobs/sm/after.jpg",
    });
    const row = await callTransition(
      { userId: SM.workerA, role: "worker" },
      jobId,
      "work_completed"
    );
    expect(row.status).toBe("work_completed");
    expect(row.completed_at).not.toBeNull();
  });

  it("T21: in_progress → disputed (customer); open dispute must exist", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T21",
      status: "in_progress",
      workerId: SM.workerA,
    });
    await ownerQuery(
      `INSERT INTO public.disputes (job_id, opened_by, reason, status) VALUES ($1,$2,'No show','open')`,
      [jobId, SM.custA]
    );
    const row = await callTransition(
      { userId: SM.custA, role: "customer" },
      jobId,
      "disputed"
    );
    expect(row.status).toBe("disputed");
  });

  it("T24: payment_failed → work_completed (customer retry)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T24",
      status: "payment_failed",
      workerId: SM.workerA,
      completedAt: true,
      afterPhotoPath: "r2/jobs/sm/t24.jpg",
    });
    const row = await callTransition(
      { userId: SM.custA, role: "customer" },
      jobId,
      "work_completed"
    );
    expect(row.status).toBe("work_completed");
  });

  it("T25: payment_failed → disputed (customer; open dispute must exist)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-T25",
      status: "payment_failed",
      workerId: SM.workerA,
      completedAt: true,
      afterPhotoPath: "r2/jobs/sm/t25.jpg",
    });
    await ownerQuery(
      `INSERT INTO public.disputes (job_id, opened_by, reason, status) VALUES ($1,$2,'Payment keeps failing','open')`,
      [jobId, SM.custA]
    );
    const row = await callTransition(
      { userId: SM.custA, role: "customer" },
      jobId,
      "disputed"
    );
    expect(row.status).toBe("disputed");
  });

  it("T31: rework_in_progress → disputed; original worker and rework worker both allowed", async () => {
    // Original worker
    const jobId1 = await seedJob({
      boxCode: "SMT-T31A",
      status: "rework_in_progress",
      workerId: SM.workerA,
    });
    await ownerQuery(
      `INSERT INTO public.disputes (job_id, opened_by, reason, status) VALUES ($1,$2,'Rework bad','open')`,
      [jobId1, SM.custA]
    );
    const row1 = await callTransition(
      { userId: SM.workerA, role: "worker" },
      jobId1,
      "disputed"
    );
    expect(row1.status).toBe("disputed");

    // Rework worker (via warranty_claims)
    const jobId2 = await seedJob({
      boxCode: "SMT-T31B",
      status: "rework_in_progress",
      workerId: SM.workerA,
    });
    await ownerQuery(
      `INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason, status) VALUES ($1,$2,'Fan still broken','approved')`,
      [jobId2, SM.reworkW]
    );
    await ownerQuery(
      `INSERT INTO public.disputes (job_id, opened_by, reason, status) VALUES ($1,$2,'Rework worker bad','open')`,
      [jobId2, SM.custA]
    );
    const row2 = await callTransition(
      { userId: SM.reworkW, role: "worker" },
      jobId2,
      "disputed"
    );
    expect(row2.status).toBe("disputed");
  });

  // =========================================================================
  // 4. Negative: invalid transitions (P0001)
  // =========================================================================

  it("rejects invalid transition work_completed → open with P0001; leaves job and events unchanged", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG1",
      status: "work_completed",
      workerId: SM.workerA,
      completedAt: true,
      afterPhotoPath: "r2/jobs/sm/neg1.jpg",
    });
    const before = await eventCount(jobId);
    await expect(
      callTransition({ userId: SM.workerA, role: "worker" }, jobId, "open")
    ).rejects.toThrow(/invalid_job_transition/i);
    // Status unchanged
    const { rows } = await ownerQuery(`SELECT status FROM public.jobs WHERE id = $1`, [jobId]);
    expect(rows[0].status).toBe("work_completed");
    // No new event row
    expect(await eventCount(jobId)).toBe(before);
  });

  it("rejects transition from terminal closed status with P0001", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG2",
      status: "closed",
      workerId: SM.workerA,
      channelClosedAt: true,
    });
    await expect(
      callTransition({ userId: SM.custA, role: "customer" }, jobId, "open")
    ).rejects.toThrow(/invalid_job_transition/i);
    const { rows } = await ownerQuery(`SELECT status FROM public.jobs WHERE id = $1`, [jobId]);
    expect(rows[0].status).toBe("closed");
  });

  // =========================================================================
  // 5. Negative: wrong role (42501 / insufficient_privilege)
  // =========================================================================

  it("rejects customer trying arrived_on_site (worker-only transition) with 42501", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG3",
      status: "assigned",
      workerId: SM.workerA,
      claimedAt: true,
      expiresInFuture: true,
    });
    await expect(
      callTransition({ userId: SM.custA, role: "customer" }, jobId, "arrived_on_site")
    ).rejects.toThrow(/forbidden/i);
    const { rows } = await ownerQuery(`SELECT status FROM public.jobs WHERE id = $1`, [jobId]);
    expect(rows[0].status).toBe("assigned");
  });

  // =========================================================================
  // 6. Negative: ownership mismatch (42501)
  // =========================================================================

  it("Customer B cannot cancel Customer A's job (ownership mismatch → 42501)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG4",
      status: "open",
      expiresInFuture: true,
    });
    await expect(
      callTransition({ userId: SM.custB, role: "customer" }, jobId, "cancelled_by_customer")
    ).rejects.toThrow(/forbidden/i);
    const { rows } = await ownerQuery(`SELECT status FROM public.jobs WHERE id = $1`, [jobId]);
    expect(rows[0].status).toBe("open");
  });

  it("Worker B cannot arrive on Worker A's job (ownership mismatch → 42501)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG5",
      status: "assigned",
      workerId: SM.workerA,
      claimedAt: true,
      expiresInFuture: true,
    });
    await expect(
      callTransition({ userId: SM.workerB, role: "worker" }, jobId, "arrived_on_site")
    ).rejects.toThrow(/forbidden/i);
    const { rows } = await ownerQuery(`SELECT status FROM public.jobs WHERE id = $1`, [jobId]);
    expect(rows[0].status).toBe("assigned");
  });

  // =========================================================================
  // 7. Negative: unset actor (42501)
  // =========================================================================

  it("rejects transition with no actor set (unauthenticated → 42501)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG6",
      status: "open",
      expiresInFuture: true,
    });
    // withSystem sets no app.user_id/app.role
    await expect(
      withSystem(async (trx) => {
        await sql`
          SELECT * FROM public.transition_job(
            ${jobId}::uuid,
            'cancelled_by_customer'::public.job_status
          )
        `.execute(trx);
      }, appClient)
    ).rejects.toThrow(/forbidden/i);
  });

  // =========================================================================
  // 8. Negative: direct writes on job_events by giggs_app are denied (42501)
  // =========================================================================

  it("denies direct INSERT on job_events by giggs_app", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG7",
      status: "open",
      expiresInFuture: true,
    });
    await expect(
      withActor(
        { userId: SM.custA, role: "customer" },
        async (trx) => {
          await sql`
            INSERT INTO public.job_events (job_id, to_status, actor_user_id)
            VALUES (${jobId}::uuid, 'closed', ${SM.custA}::uuid)
          `.execute(trx);
        },
        appClient
      )
    ).rejects.toThrow(/permission denied|insufficient_privilege|42501/i);
  });

  it("denies direct UPDATE on job_events by giggs_app", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG8",
      status: "open",
      expiresInFuture: true,
    });
    await expect(
      withActor(
        { userId: SM.custA, role: "customer" },
        async (trx) => {
          await sql`
            UPDATE public.job_events SET metadata = '{"x":1}'::jsonb WHERE job_id = ${jobId}::uuid
          `.execute(trx);
        },
        appClient
      )
    ).rejects.toThrow(/permission denied|insufficient_privilege|42501/i);
  });

  it("denies direct DELETE on job_events by giggs_app", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG9",
      status: "open",
      expiresInFuture: true,
    });
    await expect(
      withActor(
        { userId: SM.custA, role: "customer" },
        async (trx) => {
          await sql`
            DELETE FROM public.job_events WHERE job_id = ${jobId}::uuid
          `.execute(trx);
        },
        appClient
      )
    ).rejects.toThrow(/permission denied|insufficient_privilege|42501/i);
  });

  // =========================================================================
  // 9. Business guard failures (P0001)
  // =========================================================================

  it("T17 guard: rejects in_progress → price_revision_pending when no pending revision exists", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG10",
      status: "in_progress",
      workerId: SM.workerA,
    });
    await expect(
      callTransition({ userId: SM.workerA, role: "worker" }, jobId, "price_revision_pending")
    ).rejects.toThrow(/no pending price revision/i);
  });

  it("T20 guard: rejects in_progress → work_completed when after_photo_path is NULL", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG11",
      status: "in_progress",
      workerId: SM.workerA,
    });
    await expect(
      callTransition({ userId: SM.workerA, role: "worker" }, jobId, "work_completed")
    ).rejects.toThrow(/after_photo_path is required/i);
  });

  it("T11 guard: rejects assigned → open for a drive job (must use cancelled_by_worker)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG12",
      status: "assigned",
      workerId: SM.workerA,
      claimedAt: true,
      driveId: SM.drive,
      flatId: SM.flat,
    });
    await expect(
      callTransition({ userId: SM.workerA, role: "worker" }, jobId, "open")
    ).rejects.toThrow(/drive job cannot revert to open/i);
  });

  it("T21 guard: rejects in_progress → disputed when no open dispute exists", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG13",
      status: "in_progress",
      workerId: SM.workerA,
    });
    await expect(
      callTransition({ userId: SM.custA, role: "customer" }, jobId, "disputed")
    ).rejects.toThrow(/no open dispute/i);
  });

  it("reserved open → assigned transition raises P0001 (must use claim_job)", async () => {
    const jobId = await seedJob({
      boxCode: "SMT-NEG14",
      status: "open",
      expiresInFuture: true,
    });
    await expect(
      callTransition({ userId: SM.workerA, role: "worker" }, jobId, "assigned")
    ).rejects.toThrow(/claim_job/i);
  });
});
