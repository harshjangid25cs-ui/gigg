import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import {
  createArriveJobHandler,
  createCancelJobHandler,
  createClaimJobHandler,
  createCompleteJobHandler,
  createGetJobHandler,
  createPostJobHandler,
} from "@/lib/api/handlers/jobs";
import { createGetMyOffersHandler } from "@/lib/api/handlers/offers";
import { createSetAvailabilityHandler } from "@/lib/api/handlers/workers";
import type { StorageGateway } from "@/lib/storage";
import { POST as prodAvailabilityPOST } from "@/app/api/workers/me/availability/route";
import { POST as prodArrivePOST } from "@/app/api/jobs/[id]/arrive/route";
import { POST as prodCompletePOST } from "@/app/api/jobs/[id]/complete/route";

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
const appClient = createDbClient(LOCAL_APP_URL, { max: 5 });

const WAPI = {
  custA: "a9100000-0000-4000-8000-000000000001",
  workerA: "b9100000-0000-4000-8000-000000000001",
  workerB: "b9100000-0000-4000-8000-000000000002",
  workerPend: "b9100000-0000-4000-8000-000000000003",
  skill: "d9100000-0000-4000-8000-000000000001",
  svc: "d9200000-0000-4000-8000-000000000001",
} as const;

const TEST_OTP_SECRET = "t09-integration-otp-hmac-secret-at-least-32-chars";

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
      return `https://mock-r2.local/${objectKey}`;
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
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id = $1`,
      [WAPI.custA]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id = $1`,
      [WAPI.custA]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id = $1`, [
      WAPI.custA,
    ]);
    await client.query(
      `DELETE FROM public.worker_skills WHERE worker_id IN ($1,$2,$3)`,
      [WAPI.workerA, WAPI.workerB, WAPI.workerPend]
    );
    await client.query(`DELETE FROM public.services WHERE id = $1`, [WAPI.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [WAPI.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id IN ($1,$2,$3)`,
      [WAPI.workerA, WAPI.workerB, WAPI.workerPend]
    );
    await client.query(`DELETE FROM public.users WHERE id IN ($1,$2,$3,$4)`, [
      WAPI.custA,
      WAPI.workerA,
      WAPI.workerB,
      WAPI.workerPend,
    ]);
  } finally {
    client.release();
  }
}

describe("T09: Worker Flows Integration (Availability, Offers, Claim, Arrival OTP Lockout, R2 Complete)", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'T09 Int Customer', '+917900000001'),
           ($2, 'T09 Int Worker A', '+917900000002'),
           ($3, 'T09 Int Worker B', '+917900000003'),
           ($4, 'T09 Int Pending W', '+917900000004')`,
        [WAPI.custA, WAPI.workerA, WAPI.workerB, WAPI.workerPend]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES
           ($1, 'verified', 'kyc_wapi_wa', 4.85, 22, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now() - interval '2 hours'),
           ($2, 'verified', 'kyc_wapi_wb', 4.70, 10, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
           ($3, 'pending',  'kyc_wapi_wp', 0.00,  0, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now())`,
        [WAPI.workerA, WAPI.workerB, WAPI.workerPend]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_t09_int')`,
        [WAPI.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'Sink Drain Unclog Int', 'standard', 120.00, 550.00, true)`,
        [WAPI.svc, WAPI.skill]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
           ($1, $3, 'heavy'),
           ($2, $3, 'standard')`,
        [WAPI.workerA, WAPI.workerB, WAPI.skill]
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

  it("production default route exports fail closed with 401 when unauthenticated", async () => {
    const res1 = await prodAvailabilityPOST(
      new Request("http://localhost/api/workers/me/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-role": "worker" },
        body: JSON.stringify({ is_available: true }),
      })
    );
    expect(res1.status).toBe(401);

    const res2 = await prodArrivePOST(
      new Request("http://localhost/api/jobs/x/arrive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: "1234" }),
      }),
      { params: Promise.resolve({ id: WAPI.svc }) }
    );
    expect(res2.status).toBe(401);

    const res3 = await prodCompletePOST(
      new Request("http://localhost/api/jobs/x/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ after_photo_path: "x" }),
      }),
      { params: Promise.resolve({ id: WAPI.svc }) }
    );
    expect(res3.status).toBe(401);
  });

  it("enforces KYC verification & role rules on POST /api/workers/me/availability", async () => {
    const custAvail = createSetAvailabilityHandler({
      verifier: makeVerifier({ userId: WAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const denyCust = await custAvail(
      new Request("http://localhost/api/workers/me/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_available: true }),
      })
    );
    expect(denyCust.status).toBe(403);

    const pendAvail = createSetAvailabilityHandler({
      verifier: makeVerifier({ userId: WAPI.workerPend, role: "worker" }),
      dbClient: appClient,
    });
    const kycErr = await pendAvail(
      new Request("http://localhost/api/workers/me/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          is_available: true,
          location: { lat: 12.9716, lng: 77.6408 },
        }),
      })
    );
    expect(kycErr.status).toBe(422);

    const offlineOk = await pendAvail(
      new Request("http://localhost/api/workers/me/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_available: false }),
      })
    );
    expect(offlineOk.status).toBe(200);

    const workerAAvail = createSetAvailabilityHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const onlineOk = await workerAAvail(
      new Request("http://localhost/api/workers/me/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          is_available: true,
          location: { lat: 12.972, lng: 77.641 },
        }),
      })
    );
    expect(onlineOk.status).toBe(200);
    const body = (await onlineOk.json()) as Record<string, unknown>;
    expect(body.is_available).toBe(true);
    expect(body.kyc_status).toBe("verified");
    expect(body).not.toHaveProperty("kyc_provider_ref");
  });

  it("executes full happy path from customer book -> worker offer -> claim -> customer OTP -> arrive -> HEAD-verified complete", async () => {
    const fakeR2 = createFakeStorageGateway();
    const postJob = createPostJobHandler({
      verifier: makeVerifier({ userId: WAPI.custA, role: "customer" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });
    const custGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: WAPI.custA, role: "customer" }),
      dbClient: appClient,
      otpSecret: TEST_OTP_SECRET,
    });
    const workerAGetOffers = createGetMyOffersHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const workerAClaim = createClaimJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
      otpSecret: TEST_OTP_SECRET,
    });
    const workerAGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
      otpSecret: TEST_OTP_SECRET,
    });
    const workerAArrive = createArriveJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const workerBArrive = createArriveJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerB, role: "worker" }),
      dbClient: appClient,
    });
    const workerAComplete = createCompleteJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
      storage: fakeR2.gateway,
    });

    // 1. Customer books job -> Wave 1 reaches online Worker A
    const createRes = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: WAPI.svc,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "22 Indiranagar 100ft Rd",
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const { job_id: jobId } = (await createRes.json()) as { job_id: string };

    // 2. Worker A polls redacted offer
    const offersRes = await workerAGetOffers(
      new Request("http://localhost/api/me/offers")
    );
    const offers = (await offersRes.json()) as Array<{ job_id: string }>;
    expect(offers.some((o) => o.job_id === jobId)).toBe(true);

    // 3. Worker A claims job
    const claimRes = await workerAClaim(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as Record<string, unknown>;
    expect(claimBody.status).toBe("assigned");
    expect(claimBody).not.toHaveProperty("arrival_otp");
    expect(claimBody).not.toHaveProperty("arrival_otp_hash");
    expect(JSON.stringify(claimBody)).not.toContain("+917900000001");

    // 4. Customer polls GET /api/jobs/[id] -> receives 4-digit arrival_otp; Worker never receives it
    const custPoll = await custGetJob(new Request("http://localhost/api/jobs/x"), {
      params: Promise.resolve({ id: jobId }),
    });
    const custBody = (await custPoll.json()) as {
      status: string;
      arrival_otp?: string | null;
    };
    expect(custBody.status).toBe("assigned");
    expect(custBody.arrival_otp).toMatch(/^\d{4}$/);
    const expectedOtp = custBody.arrival_otp!;

    const workerPoll = await workerAGetJob(
      new Request("http://localhost/api/jobs/x"),
      { params: Promise.resolve({ id: jobId }) }
    );
    const workerBody = (await workerPoll.json()) as Record<string, unknown>;
    expect(workerBody).not.toHaveProperty("arrival_otp");
    expect(workerBody).not.toHaveProperty("arrival_otp_hash");

    // 5. Wrong worker calling /arrive -> 404 (no oracle)
    const wrongWorkerArrive = await workerBArrive(
      new Request("http://localhost/api/jobs/x/arrive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: expectedOtp }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(wrongWorkerArrive.status).toBe(404);

    // 6. Worker A enters wrong OTP once -> 422 rule_violation; then valid OTP -> 200 in_progress
    const wrongOtp = expectedOtp === "0000" ? "0001" : "0000";
    const badOtpRes = await workerAArrive(
      new Request("http://localhost/api/jobs/x/arrive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: wrongOtp }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(badOtpRes.status).toBe(422);
    const badOtpJson = (await badOtpRes.json()) as {
      error: { code: string; details?: { attempts_used?: number } };
    };
    expect(badOtpJson.error.code).toBe("rule_violation");
    expect(badOtpJson.error.details?.attempts_used).toBe(1);

    const goodOtpRes = await workerAArrive(
      new Request("http://localhost/api/jobs/x/arrive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: expectedOtp }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(goodOtpRes.status).toBe(200);
    expect(await goodOtpRes.json()).toEqual({ status: "in_progress" });

    // Confirm both arrived_on_site and in_progress audit events exist in order
    const { rows: events } = await ownerPool.query(
      `SELECT from_status, to_status FROM public.job_events WHERE job_id = $1 ORDER BY created_at ASC`,
      [jobId]
    );
    expect(events.slice(-2)).toEqual([
      { from_status: "assigned", to_status: "arrived_on_site" },
      { from_status: "arrived_on_site", to_status: "in_progress" },
    ]);

    // Customer poll once arrived/in_progress no longer returns arrival_otp
    const custAfterArrive = await (
      await custGetJob(new Request("http://localhost/api/jobs/x"), {
        params: Promise.resolve({ id: jobId }),
      })
    ).json();
    expect(custAfterArrive.arrival_otp).toBeNull();

    // 7. Complete rejected before R2 upload exists (422); succeeds once object passes HEAD
    const afterPhotoKey = `jobs/${jobId}/after_photo/11111111-1111-4111-8111-111111111111.jpg`;
    const missingObjRes = await workerAComplete(
      new Request("http://localhost/api/jobs/x/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ after_photo_path: afterPhotoKey }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(missingObjRes.status).toBe(422);

    fakeR2.objects.set(afterPhotoKey, {
      contentType: "image/jpeg",
      contentLength: 1024,
    });
    const completeOkRes = await workerAComplete(
      new Request("http://localhost/api/jobs/x/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ after_photo_path: afterPhotoKey }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(completeOkRes.status).toBe(200);
    expect(await completeOkRes.json()).toEqual({ status: "work_completed" });

    const { rows: completedDb } = await ownerPool.query(
      `SELECT status, after_photo_path, completed_at, arrival_otp_attempts FROM public.jobs WHERE id = $1`,
      [jobId]
    );
    expect(completedDb[0]?.status).toBe("work_completed");
    expect(completedDb[0]?.after_photo_path).toBe(afterPhotoKey);
    expect(completedDb[0]?.completed_at).not.toBeNull();
    expect(completedDb[0]?.arrival_otp_attempts).toBe(0);

    // Repeat complete -> 409 conflict
    const repeatRes = await workerAComplete(
      new Request("http://localhost/api/jobs/x/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ after_photo_path: afterPhotoKey }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(repeatRes.status).toBe(409);
  });

  it("Guardrail 1: persists 5 failed OTP attempts without rollback, locks out attempt 6 even with valid OTP (409), and rotates claim_seq/OTP on re-claim", async () => {
    const postJob = createPostJobHandler({
      verifier: makeVerifier({ userId: WAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const custGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: WAPI.custA, role: "customer" }),
      dbClient: appClient,
      otpSecret: TEST_OTP_SECRET,
    });
    const workerAClaim = createClaimJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
      otpSecret: TEST_OTP_SECRET,
    });
    const workerAArrive = createArriveJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const workerACancel = createCancelJobHandler({
      verifier: makeVerifier({ userId: WAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });

    const createRes = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: WAPI.svc,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "88 Lockout Street",
        }),
      })
    );
    const { job_id: jobId } = (await createRes.json()) as { job_id: string };

    await workerAClaim(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: jobId }) }
    );

    const custPoll1 = await (
      await custGetJob(new Request("http://localhost/api/jobs/x"), {
        params: Promise.resolve({ id: jobId }),
      })
    ).json();
    const otp1 = custPoll1.arrival_otp as string;
    const wrongOtp1 = otp1 === "0000" ? "0001" : "0000";

    // Send 5 wrong OTPs -> each returns 422 and commits attempt counter cleanly
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await workerAArrive(
        new Request("http://localhost/api/jobs/x/arrive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ otp: wrongOtp1 }),
        }),
        { params: Promise.resolve({ id: jobId }) }
      );
      expect(res.status).toBe(422);
      const errJson = (await res.json()) as {
        error: { code: string; details?: { attempts_used?: number } };
      };
      expect(errJson.error.code).toBe("rule_violation");
      expect(errJson.error.details?.attempts_used).toBe(attempt);
    }

    const { rows: lockedRows } = await ownerPool.query(
      `SELECT claim_seq, arrival_otp_attempts, arrival_otp_locked_until FROM public.jobs WHERE id = $1`,
      [jobId]
    );
    expect(lockedRows[0]?.claim_seq).toBe(1);
    expect(lockedRows[0]?.arrival_otp_attempts).toBe(5);
    expect(lockedRows[0]?.arrival_otp_locked_until).not.toBeNull();

    // Attempt 6 with the RIGHT OTP is blocked by active lockout -> 409 conflict + details
    const lockedAttemptRes = await workerAArrive(
      new Request("http://localhost/api/jobs/x/arrive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: otp1 }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(lockedAttemptRes.status).toBe(409);
    const lockedJson = (await lockedAttemptRes.json()) as {
      error: {
        code: string;
        details?: { locked_until?: string; retry_after_seconds?: number };
      };
    };
    expect(lockedJson.error.code).toBe("conflict");
    expect(lockedJson.error.details?.locked_until).toBeTruthy();
    expect(lockedJson.error.details?.retry_after_seconds).toBeGreaterThan(0);

    // Worker cancels -> reverts open, then re-dispatch + re-claim rotates claim_seq & OTP
    const cancelRes = await workerACancel(
      new Request("http://localhost/api/jobs/x/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Reassign test" }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(cancelRes.status).toBe(200);

    // Force wave1 retry window or reset existing offer so Worker A can re-claim in test
    await ownerPool.query(`DELETE FROM public.job_offers WHERE job_id = $1`, [
      jobId,
    ]);
    await custGetJob(new Request("http://localhost/api/jobs/x"), {
      params: Promise.resolve({ id: jobId }),
    });

    await workerAClaim(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: jobId }) }
    );

    const custPoll2 = await (
      await custGetJob(new Request("http://localhost/api/jobs/x"), {
        params: Promise.resolve({ id: jobId }),
      })
    ).json();
    const otp2 = custPoll2.arrival_otp as string;
    expect(otp2).toMatch(/^\d{4}$/);
    expect(otp2).not.toBe(otp1);

    const arrive2 = await workerAArrive(
      new Request("http://localhost/api/jobs/x/arrive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: otp2 }),
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    expect(arrive2.status).toBe(200);
    expect(await arrive2.json()).toEqual({ status: "in_progress" });
  });
});
