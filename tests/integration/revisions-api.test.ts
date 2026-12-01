import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import {
  createArriveJobHandler,
  createClaimJobHandler,
  createCompleteJobHandler,
  createGetJobHandler,
  createPostJobHandler,
} from "@/lib/api/handlers/jobs";
import { createSignReadHandler } from "@/lib/api/handlers/files";
import {
  createProposeRevisionHandler,
  createRespondRevisionHandler,
} from "@/lib/api/handlers/revisions";
import type { StorageGateway } from "@/lib/storage";
import { POST as prodProposePOST } from "@/app/api/jobs/[id]/revisions/route";
import { POST as prodRespondPOST } from "@/app/api/revisions/[id]/respond/route";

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
const appClient = createDbClient(LOCAL_APP_URL, { max: 8 });

const RAPI = {
  custA: "a1100000-0000-4000-8000-000000000001",
  custB: "a1100000-0000-4000-8000-000000000002",
  workerA: "b1100000-0000-4000-8000-000000000001",
  workerB: "b1100000-0000-4000-8000-000000000002",
  skill: "d1100000-0000-4000-8000-000000000001",
  svc: "d1200000-0000-4000-8000-000000000001",
} as const;

const TEST_OTP_SECRET = "t10-integration-otp-hmac-secret-at-least-32-chars";

function makeVerifier(session: { userId: string; role: string } | null): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function createFakeStorageGateway(): {
  gateway: StorageGateway;
  objects: Map<string, { contentType: string; contentLength: number }>;
} {
  const objects = new Map<string, { contentType: string; contentLength: number }>();
  const gateway: StorageGateway = {
    async presignPut({ objectKey }) {
      return `https://mock-r2.local/${objectKey}`;
    },
    async presignGet({ objectKey }) {
      return `https://mock-r2.local/${objectKey}?signed=1`;
    },
    async headObject(objectKey) {
      const obj = objects.get(objectKey);
      if (!obj) return { exists: false };
      return {
        exists: true,
        contentType: obj.contentType,
        contentLength: obj.contentLength,
      };
    },
    async deleteObject(objectKey) {
      objects.delete(objectKey);
    },
  };
  return { gateway, objects };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.price_revisions pr USING public.jobs j WHERE pr.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [RAPI.custA, RAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [RAPI.custA, RAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [RAPI.custA, RAPI.custB]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id IN ($1,$2)`, [
      RAPI.custA,
      RAPI.custB,
    ]);
    await client.query(
      `DELETE FROM public.worker_skills WHERE worker_id IN ($1,$2)`,
      [RAPI.workerA, RAPI.workerB]
    );
    await client.query(`DELETE FROM public.services WHERE id = $1`, [RAPI.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [RAPI.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id IN ($1,$2)`,
      [RAPI.workerA, RAPI.workerB]
    );
    await client.query(`DELETE FROM public.users WHERE id IN ($1,$2,$3,$4)`, [
      RAPI.custA,
      RAPI.custB,
      RAPI.workerA,
      RAPI.workerB,
    ]);
  } finally {
    client.release();
  }
}

async function createInProgressJob(fakeR2: ReturnType<typeof createFakeStorageGateway>) {
  const postJob = createPostJobHandler({
    verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
    dbClient: appClient,
    storage: fakeR2.gateway,
  });
  const custGetJob = createGetJobHandler({
    verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
    dbClient: appClient,
    otpSecret: TEST_OTP_SECRET,
  });
  const workerAClaim = createClaimJobHandler({
    verifier: makeVerifier({ userId: RAPI.workerA, role: "worker" }),
    dbClient: appClient,
    otpSecret: TEST_OTP_SECRET,
  });
  const workerAArrive = createArriveJobHandler({
    verifier: makeVerifier({ userId: RAPI.workerA, role: "worker" }),
    dbClient: appClient,
  });

  const bookRes = await postJob(
    new Request("http://localhost/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id: RAPI.svc,
        location: { lat: 12.9716, lng: 77.6408 },
        service_address: "100 T10 Revision Ave",
      }),
    })
  );
  const { job_id: jobId } = (await bookRes.json()) as { job_id: string };

  await workerAClaim(
    new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
    { params: Promise.resolve({ id: jobId }) }
  );

  const custPoll = await (
    await custGetJob(new Request("http://localhost/api/jobs/x"), {
      params: Promise.resolve({ id: jobId }),
    })
  ).json();

  await workerAArrive(
    new Request("http://localhost/api/jobs/x/arrive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ otp: custPoll.arrival_otp }),
    }),
    { params: Promise.resolve({ id: jobId }) }
  );

  return jobId;
}

describe("T10: Price Revisions Integration (Propose, R2 Verify, Approve/Reject, Concurrency Race)", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'T10 Int Cust A',   '+917100000001'),
           ($2, 'T10 Int Cust B',   '+917100000002'),
           ($3, 'T10 Int Worker A', '+917100000003'),
           ($4, 'T10 Int Worker B', '+917100000004')`,
        [RAPI.custA, RAPI.custB, RAPI.workerA, RAPI.workerB]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES
           ($1, 'verified', 'kyc_rapi_wa', 4.90, 20, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
           ($2, 'verified', 'kyc_rapi_wb', 4.60, 10, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
        [RAPI.workerA, RAPI.workerB]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_t10_int')`,
        [RAPI.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'Main Line Valve Repair', 'standard', 120.00, 600.00, true)`,
        [RAPI.svc, RAPI.skill]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
           ($1, $3, 'heavy'),
           ($2, $3, 'standard')`,
        [RAPI.workerA, RAPI.workerB, RAPI.skill]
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

  it("production default route exports fail closed with 401", async () => {
    const res1 = await prodProposePOST(
      new Request("http://localhost/api/jobs/x/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposed_amount: 800, reason: "Extra" }),
      }),
      { params: Promise.resolve({ id: RAPI.svc }) }
    );
    expect(res1.status).toBe(401);

    const res2 = await prodRespondPOST(
      new Request("http://localhost/api/revisions/x/respond", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      { params: Promise.resolve({ id: RAPI.svc }) }
    );
    expect(res2.status).toBe(401);
  });

  it("enforces role/ownership/state/R2 guards and approve + sign-read + complete flow", async () => {
    const fakeR2 = createFakeStorageGateway();
    const jobId = await createInProgressJob(fakeR2);

    const workerAPropose = createProposeRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.workerA, role: "worker" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const workerBPropose = createProposeRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.workerB, role: "worker" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const custAPropose = createProposeRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const custARespond = createRespondRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const custBRespond = createRespondRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.custB, role: "customer" }),
      dbClient: appClient,
    });
    const custAGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
      dbClient: appClient,
      otpSecret: TEST_OTP_SECRET,
    });
    const custASignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const custBSignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: RAPI.custB, role: "customer" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const workerAComplete = createCompleteJobHandler({
      verifier: makeVerifier({ userId: RAPI.workerA, role: "worker" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });

    // Wrong role (403) & unassigned worker (404)
    expect(
      (
        await custAPropose(
          new Request("http://localhost/api/jobs/x/revisions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ proposed_amount: 850, reason: "Test" }),
          }),
          { params: Promise.resolve({ id: jobId }) }
        )
      ).status
    ).toBe(403);

    expect(
      (
        await workerBPropose(
          new Request("http://localhost/api/jobs/x/revisions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ proposed_amount: 850, reason: "Test" }),
          }),
          { params: Promise.resolve({ id: jobId }) }
        )
      ).status
    ).toBe(404);

    // Invalid amount (> 2 decimals / <= 0) & unverified R2 photo rejected with 422
    expect(
      (
        await workerAPropose(
          new Request("http://localhost/api/jobs/x/revisions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ proposed_amount: 850.123, reason: "Bad dec" }),
          }),
          { params: Promise.resolve({ id: jobId }) }
        )
      ).status
    ).toBe(422);

    const revPhotoKey = `jobs/${jobId}/revision_photo/11111111-1111-4111-8111-111111111111.jpg`;
    expect(
      (
        await workerAPropose(
          new Request("http://localhost/api/jobs/x/revisions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              proposed_amount: 850,
              reason: "Missing R2 upload",
              photo_path: revPhotoKey,
            }),
          }),
          { params: Promise.resolve({ id: jobId }) }
        )
      ).status
    ).toBe(422);

    // Upload verified photo into R2 and propose valid revision
    fakeR2.objects.set(revPhotoKey, {
      contentType: "image/jpeg",
      contentLength: 2048,
    });
    const propRes = await workerAPropose(
      new Request("http://localhost/api/jobs/x/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposed_amount: 850.5,
          reason: "Replaced rusted main valve assembly",
          photo_path: revPhotoKey,
        }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(propRes.status).toBe(201);
    const { revision_id: revId } = (await propRes.json()) as {
      revision_id: string;
    };

    // Second propose while price_revision_pending -> 409 conflict
    expect(
      (
        await workerAPropose(
          new Request("http://localhost/api/jobs/x/revisions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ proposed_amount: 900, reason: "Dup" }),
          }),
          { params: Promise.resolve({ id: jobId }) }
        )
      ).status
    ).toBe(409);

    // Customer A polls GET /api/jobs/[id] -> sees visit_fee, price_revision, no leakage
    const pollRes = await custAGetJob(new Request("http://localhost/api/jobs/x"), {
      params: Promise.resolve({ id: jobId }),
    });
    const pollJson = (await pollRes.json()) as {
      status: string;
      visit_fee: number;
      price_revision: {
        id: string;
        proposed_amount: number;
        photo_path: string | null;
        status: string;
      } | null;
    };
    expect(pollJson.status).toBe("price_revision_pending");
    expect(pollJson.visit_fee).toBe(120);
    expect(pollJson.price_revision?.id).toBe(revId);
    expect(pollJson.price_revision?.proposed_amount).toBe(850.5);
    expect(pollJson.price_revision?.photo_path).toBe(revPhotoKey);
    expect(JSON.stringify(pollJson)).not.toContain("+917100000003");
    expect(JSON.stringify(pollJson)).not.toContain("kyc_rapi_wa");

    // Signed read allowed for Cust A, 404 for Cust B
    expect(
      (
        await custASignRead(
          new Request("http://localhost/api/files/sign-read", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ object_key: revPhotoKey }),
          })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await custBSignRead(
          new Request("http://localhost/api/files/sign-read", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ object_key: revPhotoKey }),
          })
        )
      ).status
    ).toBe(404);

    // Cust B trying to respond to Cust A's revision -> 404 (no existence oracle)
    expect(
      (
        await custBRespond(
          new Request("http://localhost/api/revisions/x/respond", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision: "approve" }),
          }),
          { params: Promise.resolve({ id: revId }) }
        )
      ).status
    ).toBe(404);

    // Cust A approves -> 200 { status: "in_progress", revision_status: "approved", final_price: 850.5 }
    const approveRes = await custARespond(
      new Request("http://localhost/api/revisions/x/respond", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      { params: Promise.resolve({ id: revId }) }
    );
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toEqual({
      status: "in_progress",
      revision_status: "approved",
      final_price: 850.5,
    });

    // Repeat respond -> 409 conflict
    expect(
      (
        await custARespond(
          new Request("http://localhost/api/revisions/x/respond", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision: "reject" }),
          }),
          { params: Promise.resolve({ id: revId }) }
        )
      ).status
    ).toBe(409);

    // Worker completes after approval -> final_price stays 850.50
    const afterKey = `jobs/${jobId}/after_photo/22222222-2222-4222-8222-222222222222.jpg`;
    fakeR2.objects.set(afterKey, {
      contentType: "image/jpeg",
      contentLength: 1024,
    });
    expect(
      (
        await workerAComplete(
          new Request("http://localhost/api/jobs/x/complete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ after_photo_path: afterKey }),
          }),
          { params: Promise.resolve({ id: jobId }) }
        )
      ).status
    ).toBe(200);

    const { rows: dbJob } = await ownerPool.query(
      `SELECT status, final_price FROM public.jobs WHERE id = $1`,
      [jobId]
    );
    expect(dbJob[0]?.status).toBe("work_completed");
    expect(Number(dbJob[0]?.final_price)).toBe(850.5);
  });

  it("Guardrail 3: concurrent approve + reject race yields strictly one 200 and one 409 conflict; reject path sets visit_fee without needing after_photo", async () => {
    const fakeR2 = createFakeStorageGateway();
    const jobId = await createInProgressJob(fakeR2);

    const workerAPropose = createProposeRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.workerA, role: "worker" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const custARespond = createRespondRevisionHandler({
      verifier: makeVerifier({ userId: RAPI.custA, role: "customer" }),
      dbClient: appClient,
    });

    const propRes = await workerAPropose(
      new Request("http://localhost/api/jobs/x/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposed_amount: 1400,
          reason: "Concurrent race revision",
        }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    const { revision_id: revId } = (await propRes.json()) as {
      revision_id: string;
    };

    const [resApprove, resReject] = await Promise.all([
      custARespond(
        new Request("http://localhost/api/revisions/x/respond", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" }),
        }),
        { params: Promise.resolve({ id: revId }) }
      ),
      custARespond(
        new Request("http://localhost/api/revisions/x/respond", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "reject" }),
        }),
        { params: Promise.resolve({ id: revId }) }
      ),
    ]);

    const statuses = [resApprove.status, resReject.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    // Dedicated reject job verifying Guardrail 1 (work_completed + visit_fee without after_photo_path)
    const rejectJobId = await createInProgressJob(fakeR2);
    const prop2 = await workerAPropose(
      new Request("http://localhost/api/jobs/x/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposed_amount: 1800,
          reason: "Rewire entire panel",
        }),
      }),
      { params: Promise.resolve({ id: rejectJobId }) }
    );
    const { revision_id: revRejectId } = (await prop2.json()) as {
      revision_id: string;
    };

    const rejectRes = await custARespond(
      new Request("http://localhost/api/revisions/x/respond", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "reject" }),
      }),
      { params: Promise.resolve({ id: revRejectId }) }
    );
    expect(rejectRes.status).toBe(200);
    expect(await rejectRes.json()).toEqual({
      status: "work_completed",
      revision_status: "rejected",
      final_price: 120,
    });

    const { rows: rejectedDb } = await ownerPool.query(
      `SELECT status, final_price, completed_at, after_photo_path FROM public.jobs WHERE id = $1`,
      [rejectJobId]
    );
    expect(rejectedDb[0]?.status).toBe("work_completed");
    expect(Number(rejectedDb[0]?.final_price)).toBe(120);
    expect(rejectedDb[0]?.completed_at).not.toBeNull();
    expect(rejectedDb[0]?.after_photo_path).toBeNull();
  });
});
