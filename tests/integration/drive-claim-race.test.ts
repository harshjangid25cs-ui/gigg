import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import { deriveArrivalOtp } from "@/lib/otp";
import { createPostJobHandler, createArriveJobHandler } from "@/lib/api/handlers/jobs";
import {
  createClaimDriveHandler,
  createCreateDriveHandler,
  createListOpenDrivesHandler,
  createOpenDriveHandler,
} from "@/lib/api/handlers/drives";
import {
  createDecideMembershipHandler,
  createListSocietyDrivesHandler,
  createRequestMembershipHandler,
} from "@/lib/api/handlers/societies";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

// Dedicated high-max pool for 25+ parallel worker drive claims (Guardrail 2)
const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 10 });
const raceAppClient = createDbClient(LOCAL_APP_URL, { max: 35 });

const WORKER_COUNT = 26;
const TEST_OTP_SECRET = "t15-drive-claim-race-otp-secret-32chars!";

const SD = {
  cust1: "a1510000-0000-4000-8000-000000000001",
  cust2: "a1510000-0000-4000-8000-000000000002",
  custUnapproved: "a1510000-0000-4000-8000-000000000003",
  adminA: "c1510000-0000-4000-8000-000000000001",
  adminB: "c1510000-0000-4000-8000-000000000002",
  socA: "e1510000-0000-4000-8000-000000000001",
  socB: "e1510000-0000-4000-8000-000000000002",
  flatA1: "e1520000-0000-4000-8000-000000000001",
  flatA2: "e1520000-0000-4000-8000-000000000002",
  flatA3: "e1520000-0000-4000-8000-000000000003",
  flatB1: "e1520000-0000-4000-8000-000000000004",
  skill: "d1510000-0000-4000-8000-000000000001",
  svc: "d1520000-0000-4000-8000-000000000001",
} as const;

const WORKER_IDS: string[] = Array.from({ length: WORKER_COUNT }, (_, i) => {
  const num = String(i + 1).padStart(12, "0");
  return `b1510000-0000-4000-8000-${num}`;
});

function makeVerifier(session: { userId: string; role: string } | null): AuthSessionVerifier {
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
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1, $2, $3)`,
      [SD.cust1, SD.cust2, SD.custUnapproved]
    );
    await client.query(
      `DELETE FROM public.jobs WHERE customer_id IN ($1, $2, $3)`,
      [SD.cust1, SD.cust2, SD.custUnapproved]
    );
    await client.query(`DELETE FROM public.drives WHERE society_id IN ($1, $2)`, [
      SD.socA,
      SD.socB,
    ]);
    await client.query(
      `DELETE FROM public.society_members WHERE user_id IN ($1, $2, $3)`,
      [SD.cust1, SD.cust2, SD.custUnapproved]
    );
    await client.query(`DELETE FROM public.flats WHERE id IN ($1, $2, $3, $4)`, [
      SD.flatA1,
      SD.flatA2,
      SD.flatA3,
      SD.flatB1,
    ]);
    await client.query(`DELETE FROM public.societies WHERE id IN ($1, $2)`, [
      SD.socA,
      SD.socB,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [SD.svc]);
    await client.query(`DELETE FROM public.worker_skills WHERE skill_id = $1`, [
      SD.skill,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [SD.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`,
      [WORKER_IDS]
    );
    await client.query(
      `DELETE FROM public.users WHERE id = ANY($1::uuid[])`,
      [[SD.cust1, SD.cust2, SD.custUnapproved, SD.adminA, SD.adminB, ...WORKER_IDS]]
    );
  } finally {
    client.release();
  }
}

async function seedFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `INSERT INTO public.users (id, full_name, phone) VALUES
         ($1, 'T15 Race Cust 1', '+917510000001'),
         ($2, 'T15 Race Cust 2', '+917510000002'),
         ($3, 'T15 Race Unapproved', '+917510000003'),
         ($4, 'T15 Race Admin A', '+917510000004'),
         ($5, 'T15 Race Admin B', '+917510000005')`,
      [SD.cust1, SD.cust2, SD.custUnapproved, SD.adminA, SD.adminB]
    );

    await client.query(
      `INSERT INTO public.skills (id, name) VALUES ($1, 'plumbing_t15_race')`,
      [SD.skill]
    );
    await client.query(
      `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
       VALUES ($1, $2, 'Society Pipe Overhaul T15', 'standard', 120.00, 480.00, true)`,
      [SD.svc, SD.skill]
    );

    await client.query(
      `INSERT INTO public.societies (id, name, address, location, admin_user_id, commission_bps) VALUES
         ($1, 'Confidential Oasis Towers', '404 Secret Wing', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, $3, 200),
         ($2, 'Other Society B', '999 Other Rd', ST_SetSRID(ST_MakePoint(77.6808, 12.9916), 4326)::geography, $4, 200)`,
      [SD.socA, SD.socB, SD.adminA, SD.adminB]
    );

    await client.query(
      `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES
         ($1, $5, 'A', '101'),
         ($2, $5, 'A', '102'),
         ($3, $5, 'A', '103'),
         ($4, $6, 'B', '201')`,
      [SD.flatA1, SD.flatA2, SD.flatA3, SD.flatB1, SD.socA, SD.socB]
    );

    for (let i = 0; i < WORKER_IDS.length; i++) {
      const wid = WORKER_IDS[i];
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES ($1, $2, $3)`,
        [wid, `T15 Race Worker ${i + 1}`, `+91752000${String(i + 1).padStart(4, "0")}`]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES
           ($1, 'verified', $2, 4.90, 10, true, ST_SetSRID(ST_MakePoint(77.6410, 12.9718), 4326)::geography, now())`,
        [wid, `kyc_t15_w_${i + 1}`]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level)
         VALUES ($1, $2, 'heavy')`,
        [wid, SD.skill]
      );
    }
  } finally {
    client.release();
  }
}

describe("T15 Society Isolation, Drive Lifecycle & 25+ Parallel Worker claim_drive() Race", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    await seedFixtures();
  });

  afterAll(async () => {
    await cleanupFixtures();
    await closePool();
    await raceAppClient.destroy();
    await ownerPool.end();
  });

  it("enforces membership approval, cross-society admin isolation, redacted GET /drives/open, and 26-worker atomic claim_drive()", async () => {
    // 1. Customers request Society A memberships
    const mem1Res = await createRequestMembershipHandler({
      verifier: makeVerifier({ userId: SD.cust1, role: "customer" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/societies/${SD.socA}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flat_id: SD.flatA1 }),
      }),
      { params: Promise.resolve({ id: SD.socA }) }
    );
    expect(mem1Res.status).toBe(201);
    const { member_id: mem1Id } = (await mem1Res.json()) as { member_id: string };

    const mem2Res = await createRequestMembershipHandler({
      verifier: makeVerifier({ userId: SD.cust2, role: "customer" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/societies/${SD.socA}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flat_id: SD.flatA2 }),
      }),
      { params: Promise.resolve({ id: SD.socA }) }
    );
    expect(mem2Res.status).toBe(201);
    const { member_id: mem2Id } = (await mem2Res.json()) as { member_id: string };

    // Cross-society Admin B cannot decide Society A membership or list Society A drives (403)
    const crossDecideRes = await createDecideMembershipHandler({
      verifier: makeVerifier({ userId: SD.adminB, role: "society_admin" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/members/${mem1Id}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      { params: Promise.resolve({ id: mem1Id }) }
    );
    expect(crossDecideRes.status).toBe(403);

    const crossListRes = await createListSocietyDrivesHandler({
      verifier: makeVerifier({ userId: SD.adminB, role: "society_admin" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/societies/${SD.socA}/drives`, { method: "GET" }),
      { params: Promise.resolve({ id: SD.socA }) }
    );
    expect(crossListRes.status).toBe(403);

    // Admin A approves cust1 and cust2
    for (const mid of [mem1Id, mem2Id]) {
      const approveRes = await createDecideMembershipHandler({
        verifier: makeVerifier({ userId: SD.adminA, role: "society_admin" }),
        dbClient: raceAppClient,
      })(
        new Request(`http://localhost/api/members/${mid}/decision`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" }),
        }),
        { params: Promise.resolve({ id: mid }) }
      );
      expect(approveRes.status).toBe(200);
    }

    // Admin A creates collecting drive
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const expiresAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const createDriveRes = await createCreateDriveHandler({
      verifier: makeVerifier({ userId: SD.adminA, role: "society_admin" }),
      dbClient: raceAppClient,
    })(
      new Request("http://localhost/api/drives", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          skill_id: SD.skill,
          scheduled_date: tomorrow,
          expires_at: expiresAt,
        }),
      })
    );
    expect(createDriveRes.status).toBe(201);
    const { drive_id: driveId } = (await createDriveRes.json()) as {
      drive_id: string;
      share_link_token: string;
    };

    // Opening empty drive rejected with 422
    const emptyOpenRes = await createOpenDriveHandler({
      verifier: makeVerifier({ userId: SD.adminA, role: "society_admin" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/drives/${driveId}/open`, { method: "POST" }),
      { params: Promise.resolve({ id: driveId }) }
    );
    expect(emptyOpenRes.status).toBe(422);

    // Unapproved customer denied GET /api/societies/[id]/drives & POST /api/jobs onto drive (403)
    const unapprovedList = await createListSocietyDrivesHandler({
      verifier: makeVerifier({ userId: SD.custUnapproved, role: "customer" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/societies/${SD.socA}/drives`, { method: "GET" }),
      { params: Promise.resolve({ id: SD.socA }) }
    );
    expect(unapprovedList.status).toBe(403);

    const unapprovedBook = await createPostJobHandler({
      verifier: makeVerifier({ userId: SD.custUnapproved, role: "customer" }),
      dbClient: raceAppClient,
    })(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: SD.svc,
          location: { lat: 12.9716, lng: 77.6408 },
          flat_id: SD.flatA3,
          drive_id: driveId,
        }),
      })
    );
    expect(unapprovedBook.status).toBe(403);

    // Approved customers queue 3 jobs onto the drive
    const queuedJobIds: string[] = [];
    for (const [cust, flat] of [
      [SD.cust1, SD.flatA1],
      [SD.cust1, SD.flatA1],
      [SD.cust2, SD.flatA2],
    ] as const) {
      const bookRes = await createPostJobHandler({
        verifier: makeVerifier({ userId: cust, role: "customer" }),
        dbClient: raceAppClient,
      })(
        new Request("http://localhost/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            service_id: SD.svc,
            location: { lat: 12.9716, lng: 77.6408 },
            flat_id: flat,
            drive_id: driveId,
          }),
        })
      );
      expect(bookRes.status).toBe(201);
      const bJson = (await bookRes.json()) as { job_id: string };
      queuedJobIds.push(bJson.job_id);
    }
    expect(queuedJobIds).toHaveLength(3);

    // Admin A opens the drive (queued_jobs_count = 3)
    const openRes = await createOpenDriveHandler({
      verifier: makeVerifier({ userId: SD.adminA, role: "society_admin" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/drives/${driveId}/open`, { method: "POST" }),
      { params: Promise.resolve({ id: driveId }) }
    );
    expect(openRes.status).toBe(200);
    await expect(openRes.json()).resolves.toMatchObject({
      drive_id: driveId,
      status: "open",
      queued_jobs_count: 3,
    });

    // Redacted GET /api/drives/open exposes aggregate count & distance ONLY (zero society name/address/PII)
    const openFeedRes = await createListOpenDrivesHandler({
      verifier: makeVerifier({ userId: WORKER_IDS[0], role: "worker" }),
      dbClient: raceAppClient,
    })(new Request("http://localhost/api/drives/open", { method: "GET" }));
    expect(openFeedRes.status).toBe(200);
    const openFeedText = await openFeedRes.text();
    expect(openFeedText).not.toContain("Confidential Oasis Towers");
    expect(openFeedText).not.toContain("404 Secret Wing");
    expect(openFeedText).not.toContain("7510000");
    const openFeedJson = JSON.parse(openFeedText) as Array<{
      drive_id: string;
      queued_jobs_count: number;
    }>;
    expect(openFeedJson.find((d) => d.drive_id === driveId)?.queued_jobs_count).toBe(3);

    // Guardrail 2: 26 parallel eligible workers race to claim the drive via Promise.all
    const startMs = performance.now();
    const raceResponses = await Promise.all(
      WORKER_IDS.map(async (workerId) => {
        const claimHandler = createClaimDriveHandler({
          verifier: makeVerifier({ userId: workerId, role: "worker" }),
          dbClient: raceAppClient,
          otpSecret: TEST_OTP_SECRET,
        });
        const res = await claimHandler(
          new Request(`http://localhost/api/drives/${driveId}/claim`, {
            method: "POST",
          }),
          { params: Promise.resolve({ id: driveId }) }
        );
        const body = (await res.json()) as {
          id?: string;
          claimed_by_worker_id?: string;
          assigned_jobs_count?: number;
          error?: { code?: string };
        };
        return { workerId, status: res.status, body };
      })
    );
    const elapsedMs = performance.now() - startMs;
    console.log(
      `[T15 ${WORKER_COUNT}-Worker Drive Claim Race] total elapsed=${elapsedMs.toFixed(2)}ms`
    );

    const winners = raceResponses.filter((r) => r.status === 200);
    const losers = raceResponses.filter((r) => r.status === 409);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(WORKER_COUNT - 1);
    expect(winners[0].body.assigned_jobs_count).toBe(3);
    expect(winners[0].body.claimed_by_worker_id).toBe(winners[0].workerId);
    for (const loser of losers) {
      expect(loser.body.error?.code).toBe("already_taken");
    }

    // Verify ALL 3 jobs assigned atomically to winner + 3 job_events rows + working arrival OTPs
    const assignedJobsRes = await ownerPool.query(
      `SELECT id, status, worker_id, claim_seq FROM public.jobs WHERE drive_id = $1`,
      [driveId]
    );
    expect(assignedJobsRes.rows).toHaveLength(3);
    for (const jRow of assignedJobsRes.rows) {
      expect(jRow.status).toBe("assigned");
      expect(jRow.worker_id).toBe(winners[0].workerId);
      expect(jRow.claim_seq).toBe(1);
    }

    const evtRes = await ownerPool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.job_events
        WHERE job_id = ANY($1::uuid[])
          AND from_status = 'queued_for_drive'
          AND to_status = 'assigned'`,
      [queuedJobIds]
    );
    expect(evtRes.rows[0].cnt).toBe(3);

    // Winner can arrive on one of the assigned drive jobs using the derived OTP!
    const sampleJobId = queuedJobIds[0];
    const derivedOtp = deriveArrivalOtp({
      jobId: sampleJobId,
      claimSeq: 1,
      secret: TEST_OTP_SECRET,
    });
    const arriveRes = await createArriveJobHandler({
      verifier: makeVerifier({ userId: winners[0].workerId, role: "worker" }),
      dbClient: raceAppClient,
    })(
      new Request(`http://localhost/api/jobs/${sampleJobId}/arrive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: derivedOtp }),
      }),
      { params: Promise.resolve({ id: sampleJobId }) }
    );
    expect(arriveRes.status).toBe(200);
  });
});
