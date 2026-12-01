import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import { createGetMyOffersHandler } from "@/lib/api/handlers/offers";
import {
  createClaimJobHandler,
  createGetJobHandler,
} from "@/lib/api/handlers/jobs";
import { createTickHandler } from "@/lib/api/handlers/tick";
import { GET as prodOffersGET } from "@/app/api/me/offers/route";
import { GET as prodJobGET } from "@/app/api/jobs/[id]/route";
import { POST as prodClaimPOST } from "@/app/api/jobs/[id]/claim/route";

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

const PAPI = {
  custA: "a6000000-0000-4000-8000-000000000001",
  custB: "a6000000-0000-4000-8000-000000000002",
  workerA: "b6000000-0000-4000-8000-000000000001",
  workerB: "b6000000-0000-4000-8000-000000000002",
  adminA: "c6000000-0000-4000-8000-000000000001",
  skill: "d6000000-0000-4000-8000-000000000001",
  svc: "d6100000-0000-4000-8000-000000000001",
  jobOpenA: "e6000000-0000-4000-8000-000000000001",
  jobTickA: "e6000000-0000-4000-8000-000000000002",
  jobClaimA: "e6000000-0000-4000-8000-000000000003",
} as const;

const TEST_CRON_SECRET = "t06-test-cron-secret-at-least-16-chars";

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
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.jobs WHERE customer_id IN ($1,$2)`,
      [PAPI.custA, PAPI.custB]
    );
    await client.query(
      `DELETE FROM public.worker_skills WHERE worker_id IN ($1,$2)`,
      [PAPI.workerA, PAPI.workerB]
    );
    await client.query(`DELETE FROM public.services WHERE id = $1`, [PAPI.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [PAPI.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id IN ($1,$2)`,
      [PAPI.workerA, PAPI.workerB]
    );
    await client.query(
      `DELETE FROM public.users WHERE id IN ($1,$2,$3,$4,$5)`,
      [PAPI.custA, PAPI.custB, PAPI.workerA, PAPI.workerB, PAPI.adminA]
    );
  } finally {
    client.release();
  }
}

describe("T06: Polling Endpoints, Claim Route, and /api/internal/tick Integration", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'T06 API Cust A', '+917600000001'),
           ($2, 'T06 API Cust B', '+917600000002'),
           ($3, 'T06 API Worker A', '+917600000003'),
           ($4, 'T06 API Worker B', '+917600000004'),
           ($5, 'T06 API Admin A', '+917600000005')`,
        [PAPI.custA, PAPI.custB, PAPI.workerA, PAPI.workerB, PAPI.adminA]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES
           ($1, 'verified', 'kyc_papi_wa', 4.80, 15, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9766), 4326)::geography, now()),
           ($2, 'verified', 'kyc_papi_wb', 4.50,  5, true, ST_SetSRID(ST_MakePoint(77.6408, 13.0800), 4326)::geography, now())`,
        // workerB is ~12km away (excluded in Wave 1/2/3+); workerA is ~550m away (Wave 1 eligible)
        [PAPI.workerA, PAPI.workerB]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'electrician_papi')`,
        [PAPI.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
         VALUES ($1, $2, 'MCB Panel Fix', 'standard', 120.00, 650.00, true)`,
        [PAPI.svc, PAPI.skill]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
           ($1, $3, 'heavy'),
           ($2, $3, 'standard')`,
        [PAPI.workerA, PAPI.workerB, PAPI.skill]
      );

      // 1. jobOpenA: starts open with 0 offers; Cust A polling GET /api/jobs/[id] advances Wave 1
      // 2. jobTickA: starts open with expired Wave 1 offer -> /api/internal/tick advances to Wave 2
      // 3. jobClaimA: starts open with active Wave 1 offers for both workerA & workerB
      await client.query(
        `INSERT INTO public.jobs (id, box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
         VALUES
           ($1, 'PAPIOPEN1', $4, $5, 'open', '42 Indiranagar Secret', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 650.00, now() + interval '3 hours'),
           ($2, 'PAPITICK1', $4, $5, 'open', '99 Tick Lane', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 650.00, now() + interval '3 hours'),
           ($3, 'PAPICLM1',  $4, $5, 'open', '100 Claim Ave', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 650.00, now() + interval '3 hours')`,
        [PAPI.jobOpenA, PAPI.jobTickA, PAPI.jobClaimA, PAPI.custA, PAPI.svc]
      );

      // Seed active Wave 1 offers on jobClaimA for workerA and workerB
      await client.query(
        `INSERT INTO public.job_offers (job_id, worker_id, wave_number, approx_distance_km, offered_price, status, expires_at)
         VALUES
           ($1, $2, 1, 0.5, 650.00, 'sent', now() + interval '5 minutes'),
           ($1, $3, 1, 1.0, 650.00, 'sent', now() + interval '5 minutes')`,
        [PAPI.jobClaimA, PAPI.workerA, PAPI.workerB]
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

  it("production default route exports fail closed with 401 while O-03 is unconfigured (ignoring client headers)", async () => {
    const spoofedReq = new Request("http://localhost/api/me/offers", {
      headers: {
        "x-user-id": PAPI.workerA,
        "x-role": "worker",
      },
    });
    const res1 = await prodOffersGET(spoofedReq);
    expect(res1.status).toBe(401);

    const res2 = await prodJobGET(spoofedReq, {
      params: Promise.resolve({ id: PAPI.jobOpenA }),
    });
    expect(res2.status).toBe(401);

    const res3 = await prodClaimPOST(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(res3.status).toBe(401);
  });

  it("GET /api/jobs/[id] advances Wave 1 on customer open poll, is idempotent on repeat poll, and enforces role/anti-leakage", async () => {
    const custAGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: PAPI.custA, role: "customer" }),
      dbClient: appClient,
    });

    // 1. Poll 1: triggers Wave 1 advance_wave -> creates 1 offer (workerA)
    const poll1 = await custAGetJob(new Request("http://localhost/api/jobs/x"), {
      params: Promise.resolve({ id: PAPI.jobOpenA }),
    });
    expect(poll1.status).toBe(200);
    expect(poll1.headers.get("cache-control")).toBe("no-store");
    const body1 = (await poll1.json()) as Record<string, unknown>;
    expect(body1.id).toBe(PAPI.jobOpenA);
    expect(body1.status).toBe("open");
    expect(body1.service).toBe("MCB Panel Fix");
    expect(body1.worker).toBeNull();
    expect(body1).not.toHaveProperty("arrival_otp_hash");

    const { rows: wave1Offers } = await ownerPool.query(
      `SELECT worker_id, wave_number FROM public.job_offers WHERE job_id = $1`,
      [PAPI.jobOpenA]
    );
    expect(wave1Offers).toEqual([
      { worker_id: PAPI.workerA, wave_number: 1 },
    ]);

    // 2. Poll 2 immediately after: advance_wave is idempotent (still only 1 offer)
    const poll2 = await custAGetJob(new Request("http://localhost/api/jobs/x"), {
      params: Promise.resolve({ id: PAPI.jobOpenA }),
    });
    expect(poll2.status).toBe(200);
    expect(poll2.headers.get("cache-control")).toBe("no-store");
    const { rows: wave1OffersAfter } = await ownerPool.query(
      `SELECT count(*)::int AS n FROM public.job_offers WHERE job_id = $1`,
      [PAPI.jobOpenA]
    );
    expect(wave1OffersAfter[0]?.n).toBe(1);

    // 3. Wrong role (society_admin) -> 403 forbidden
    const adminGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: PAPI.adminA, role: "society_admin" }),
      dbClient: appClient,
    });
    const adminRes = await adminGetJob(
      new Request("http://localhost/api/jobs/x"),
      { params: Promise.resolve({ id: PAPI.jobOpenA }) }
    );
    expect(adminRes.status).toBe(403);

    // 4. Customer B polling Customer A's job -> 404 not_found (Option A: no existence oracle)
    const custBGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: PAPI.custB, role: "customer" }),
      dbClient: appClient,
    });
    const custBRes = await custBGetJob(
      new Request("http://localhost/api/jobs/x"),
      { params: Promise.resolve({ id: PAPI.jobOpenA }) }
    );
    expect(custBRes.status).toBe(404);

    // 5. Unassigned Worker polling open job -> 404 not_found (worker cannot read open jobs)
    const workerAGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: PAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const workerOpenRes = await workerAGetJob(
      new Request("http://localhost/api/jobs/x"),
      { params: Promise.resolve({ id: PAPI.jobOpenA }) }
    );
    expect(workerOpenRes.status).toBe(404);

    // 6. Invalid UUID -> 400 validation_failed
    const invalidRes = await custAGetJob(
      new Request("http://localhost/api/jobs/not-a-uuid"),
      { params: Promise.resolve({ id: "not-a-uuid" }) }
    );
    expect(invalidRes.status).toBe(400);
  });

  it("GET /api/me/offers returns strictly redacted active offers to owning worker and denies non-workers", async () => {
    const workerAGetOffers = createGetMyOffersHandler({
      verifier: makeVerifier({ userId: PAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });

    const res = await workerAGetOffers(
      new Request("http://localhost/api/me/offers")
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const offers = (await res.json()) as Array<Record<string, unknown>>;

    const openOffer = offers.find((o) => o.job_id === PAPI.jobOpenA);
    expect(openOffer).toBeDefined();
    expect(Object.keys(openOffer!).sort()).toEqual([
      "approx_distance_km",
      "expires_at",
      "job_id",
      "offer_id",
      "offered_price",
      "service",
    ]);
    expect(openOffer!.service).toBe("MCB Panel Fix");
    expect(openOffer!.offered_price).toBe(650);
    expect(openOffer).not.toHaveProperty("service_address");
    expect(openOffer).not.toHaveProperty("customer_id");
    expect(openOffer).not.toHaveProperty("arrival_otp_hash");
    expect(openOffer).not.toHaveProperty("phone");

    // Non-worker role -> 403
    const custOffers = createGetMyOffersHandler({
      verifier: makeVerifier({ userId: PAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const denyRes = await custOffers(
      new Request("http://localhost/api/me/offers")
    );
    expect(denyRes.status).toBe(403);
  });

  it("POST /api/jobs/[id]/claim wins atomically, denies loser with 409 already_taken, and exposes safe counterparty projections via GET /api/jobs/[id]", async () => {
    const workerAClaim = createClaimJobHandler({
      verifier: makeVerifier({ userId: PAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const workerBClaim = createClaimJobHandler({
      verifier: makeVerifier({ userId: PAPI.workerB, role: "worker" }),
      dbClient: appClient,
    });
    const custAClaim = createClaimJobHandler({
      verifier: makeVerifier({ userId: PAPI.custA, role: "customer" }),
      dbClient: appClient,
    });

    // Customer cannot call /claim -> 403
    const custDeny = await custAClaim(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(custDeny.status).toBe(403);

    // Unknown body field -> 400 validation_failed
    const badBodyRes = await workerAClaim(
      new Request("http://localhost/api/jobs/x/claim", {
        method: "POST",
        body: JSON.stringify({ workerId: PAPI.workerA }),
      }),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(badBodyRes.status).toBe(400);

    // Worker A claims successfully
    const winRes = await workerAClaim(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(winRes.status).toBe(200);
    const winBody = (await winRes.json()) as Record<string, unknown>;
    expect(winBody.status).toBe("assigned");
    expect(winBody.worker_id).toBe(PAPI.workerA);
    expect(winBody.service_address).toBe("100 Claim Ave");
    expect(winBody.customer).toEqual({
      id: PAPI.custA,
      full_name: "T06 API Cust A",
    });
    expect(winBody).not.toHaveProperty("arrival_otp_hash");
    expect(JSON.stringify(winBody)).not.toContain("+917600000001");

    // Worker B loses -> 409 already_taken
    const loseRes = await workerBClaim(
      new Request("http://localhost/api/jobs/x/claim", { method: "POST" }),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(loseRes.status).toBe(409);
    const loseJson = (await loseRes.json()) as {
      error: { code: string; message: string };
    };
    expect(loseJson.error.code).toBe("already_taken");

    // Now Cust A polling GET /api/jobs/[id] sees assigned worker rating/name (without phone/kyc_provider_ref/OTP)
    const custAGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: PAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const custPoll = await custAGetJob(
      new Request("http://localhost/api/jobs/x"),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(custPoll.status).toBe(200);
    const custBody = (await custPoll.json()) as Record<string, unknown>;
    expect(custBody.status).toBe("assigned");
    expect(custBody.worker).toEqual({
      id: PAPI.workerA,
      full_name: "T06 API Worker A",
      avg_rating: 4.8,
      rating_count: 15,
    });
    expect(custBody).not.toHaveProperty("arrival_otp_hash");
    expect(JSON.stringify(custBody)).not.toContain("+917600000003");
    expect(JSON.stringify(custBody)).not.toContain("kyc_papi_wa");

    // Assigned Worker A can now poll GET /api/jobs/[id]
    const workerAGetJob = createGetJobHandler({
      verifier: makeVerifier({ userId: PAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });
    const wPoll = await workerAGetJob(
      new Request("http://localhost/api/jobs/x"),
      { params: Promise.resolve({ id: PAPI.jobClaimA }) }
    );
    expect(wPoll.status).toBe(200);
    const wBody = (await wPoll.json()) as Record<string, unknown>;
    expect(wBody.customer).toEqual({
      id: PAPI.custA,
      full_name: "T06 API Cust A",
    });
    expect(wBody).not.toHaveProperty("arrival_otp_hash");
  });

  it("POST /api/internal/tick requires valid Bearer CRON_SECRET and executes advance_wave idempotently", async () => {
    const tickHandler = createTickHandler({
      dbClient: appClient,
      envSource: { CRON_SECRET: TEST_CRON_SECRET },
    });

    // Missing / wrong secret -> 401
    const res401a = await tickHandler(
      new Request("http://localhost/api/internal/tick", { method: "POST" })
    );
    expect(res401a.status).toBe(401);

    const res401b = await tickHandler(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: "Bearer wrong-secret-value" },
      })
    );
    expect(res401b.status).toBe(401);

    // Ensure jobTickA currently has 0 offers, then tick creates Wave 1 offer for workerA
    const tick1 = await tickHandler(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
      })
    );
    expect(tick1.status).toBe(200);
    const body1 = (await tick1.json()) as {
      steps: { advance_wave: { offers_created: number } };
    };
    expect(body1.steps.advance_wave.offers_created).toBeGreaterThanOrEqual(1);

    // Immediate second tick creates 0 offers (idempotent!)
    const tick2 = await tickHandler(
      new Request("http://localhost/api/internal/tick", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_CRON_SECRET}` },
      })
    );
    expect(tick2.status).toBe(200);
    const body2 = (await tick2.json()) as {
      steps: { advance_wave: { offers_created: number } };
    };
    expect(body2.steps.advance_wave.offers_created).toBe(0);
  });
});
