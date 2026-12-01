import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import {
  createSignedCookieAuthVerifier,
  SESSION_COOKIE_NAME,
  signSessionToken,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import {
  createCancelJobHandler,
  createGetMyJobsHandler,
  createPostJobHandler,
} from "@/lib/api/handlers/jobs";
import { POST as prodPostJobs } from "@/app/api/jobs/route";
import { GET as prodGetMyJobs } from "@/app/api/me/jobs/route";
import { POST as prodCancelJob } from "@/app/api/jobs/[id]/cancel/route";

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

const BAPI = {
  custA: "a8000000-0000-4000-8000-000000000001",
  custB: "a8000000-0000-4000-8000-000000000002",
  workerA: "b8000000-0000-4000-8000-000000000001",
  adminA: "c8000000-0000-4000-8000-000000000001",
  skPlumb: "d8000000-0000-4000-8000-000000000001",
  skCarp: "d8000000-0000-4000-8000-000000000002",
  svcActive: "d8100000-0000-4000-8000-000000000001",
  svcInactive: "d8100000-0000-4000-8000-000000000002",
  svcCarp: "d8100000-0000-4000-8000-000000000003",
  soc: "e8000000-0000-4000-8000-000000000001",
  flat: "e8100000-0000-4000-8000-000000000001",
  drvCollecting: "e8200000-0000-4000-8000-000000000001",
  drvOpen: "e8200000-0000-4000-8000-000000000002",
} as const;

const TEST_SIGN_SECRET = "t08-integration-test-session-secret-32-chars";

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
      [BAPI.custA, BAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_offers jo USING public.jobs j WHERE jo.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [BAPI.custA, BAPI.custB]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id IN ($1,$2)`, [
      BAPI.custA,
      BAPI.custB,
    ]);
    await client.query(`DELETE FROM public.drives WHERE id IN ($1,$2)`, [
      BAPI.drvCollecting,
      BAPI.drvOpen,
    ]);
    await client.query(`DELETE FROM public.society_members WHERE flat_id = $1`, [
      BAPI.flat,
    ]);
    await client.query(`DELETE FROM public.flats WHERE id = $1`, [BAPI.flat]);
    await client.query(`DELETE FROM public.societies WHERE id = $1`, [BAPI.soc]);
    await client.query(`DELETE FROM public.worker_skills WHERE worker_id = $1`, [
      BAPI.workerA,
    ]);
    await client.query(`DELETE FROM public.services WHERE id IN ($1,$2,$3)`, [
      BAPI.svcActive,
      BAPI.svcInactive,
      BAPI.svcCarp,
    ]);
    await client.query(`DELETE FROM public.skills WHERE id IN ($1,$2)`, [
      BAPI.skPlumb,
      BAPI.skCarp,
    ]);
    await client.query(`DELETE FROM public.worker_profiles WHERE user_id = $1`, [
      BAPI.workerA,
    ]);
    await client.query(
      `DELETE FROM public.users WHERE id IN ($1,$2,$3,$4)`,
      [BAPI.custA, BAPI.custB, BAPI.workerA, BAPI.adminA]
    );
  } finally {
    client.release();
  }
}

describe("T08: POST /api/jobs, GET /api/me/jobs, POST /api/jobs/[id]/cancel Integration", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'T08 Int Cust A', '+917800000001'),
           ($2, 'T08 Int Cust B', '+917800000002'),
           ($3, 'T08 Int Worker A', '+917800000003'),
           ($4, 'T08 Int Admin A', '+917800000004')`,
        [BAPI.custA, BAPI.custB, BAPI.workerA, BAPI.adminA]
      );
      await client.query(
        `INSERT INTO public.worker_profiles
           (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
         VALUES ($1, 'verified', 'kyc_bapi_wa', 4.70, 12, true, ST_SetSRID(ST_MakePoint(77.6410, 12.9720), 4326)::geography, now())`,
        [BAPI.workerA]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'plumber_bapi'), ($2, 'carpenter_bapi')`,
        [BAPI.skPlumb, BAPI.skCarp]
      );
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES ($1, $2, 'heavy')`,
        [BAPI.workerA, BAPI.skPlumb]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active) VALUES
           ($1, $4, 'Sink Pipe Repair', 'standard', 99.00, 550.00, true),
           ($2, $4, 'Retired Service', 'standard', 99.00, 200.00, false),
           ($3, $5, 'Cabinet Hinge', 'standard', 99.00, 450.00, true)`,
        [BAPI.svcActive, BAPI.svcInactive, BAPI.svcCarp, BAPI.skPlumb, BAPI.skCarp]
      );
      await client.query(
        `INSERT INTO public.societies (id, name, address, location, admin_user_id)
         VALUES ($1, 'BAPI Society', 'Indiranagar', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, $2)`,
        [BAPI.soc, BAPI.adminA]
      );
      await client.query(
        `INSERT INTO public.flats (id, society_id, block, flat_number) VALUES ($1, $2, 'A', '101')`,
        [BAPI.flat, BAPI.soc]
      );
      await client.query(
        `INSERT INTO public.society_members (user_id, flat_id, status, approved_by, approved_at)
         VALUES ($1, $3, 'approved', $4, now()), ($2, $3, 'pending', NULL, NULL)`,
        [BAPI.custA, BAPI.custB, BAPI.flat, BAPI.adminA]
      );
      await client.query(
        `INSERT INTO public.drives (id, society_id, skill_id, scheduled_date, share_link_token, status, expires_at) VALUES
           ($1, $3, $4, current_date + 2, 'bapi_drv_coll', 'collecting', now() + interval '2 days'),
           ($2, $3, $4, current_date + 3, 'bapi_drv_open', 'open', now() + interval '2 days')`,
        [BAPI.drvCollecting, BAPI.drvOpen, BAPI.soc, BAPI.skPlumb]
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

  it("production routes fail closed with 401 when SESSION_SIGNING_SECRET is unset", async () => {
    const r1 = await prodPostJobs(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "42 Main Rd",
        }),
      })
    );
    expect(r1.status).toBe(401);

    const r2 = await prodGetMyJobs(new Request("http://localhost/api/me/jobs"));
    expect(r2.status).toBe(401);

    const r3 = await prodCancelJob(
      new Request("http://localhost/api/jobs/x/cancel", {
        method: "POST",
        body: JSON.stringify({ reason: "No longer needed" }),
      }),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) }
    );
    expect(r3.status).toBe(401);
  });

  it("POST /api/jobs books direct job with server rate-card price & Wave 1 offers, works via signed HMAC cookie, and cancels cleanly", async () => {
    const cookieVerifier = createSignedCookieAuthVerifier({
      SESSION_SIGNING_SECRET: TEST_SIGN_SECRET,
    });
    const postJob = createPostJobHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
    });
    const getMyJobs = createGetMyJobsHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
    });
    const cancelJob = createCancelJobHandler({
      verifier: cookieVerifier,
      dbClient: appClient,
    });

    const tokenCustA = signSessionToken(
      {
        userId: BAPI.custA,
        role: "customer",
        expSeconds: Math.floor(Date.now() / 1000) + 600,
      },
      TEST_SIGN_SECRET
    );

    // 1. Price tampering rejected (400 validation_failed)
    const tampered = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "42 Indiranagar",
          base_price: 1,
        }),
      })
    );
    expect(tampered.status).toBe(400);

    // 2. Unverified before_photo_path rejected (422)
    const unverifiedPhoto = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "42 Indiranagar",
          before_photo_path: "jobs/fake/before_photo/fake.jpg",
        }),
      })
    );
    expect(unverifiedPhoto.status).toBe(422);

    // 3. Inactive service rejected (422)
    const inactive = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
        body: JSON.stringify({
          service_id: BAPI.svcInactive,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "42 Indiranagar",
        }),
      })
    );
    expect(inactive.status).toBe(422);

    // 4. Valid direct booking succeeds -> 201 { job_id, status: "open", expires_at }
    const createdRes = await postJob(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.9716, lng: 77.6408 },
          service_address: "42 Indiranagar 100ft Rd",
        }),
      })
    );
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as {
      job_id: string;
      status: string;
      expires_at: string | null;
    };
    expect(createdJson.status).toBe("open");
    expect(createdJson.expires_at).toBeTruthy();

    // Verify DB price = 550.00 and Wave 1 offer created for workerA
    const { rows: dbJobs } = await ownerPool.query(
      `SELECT base_price, status FROM public.jobs WHERE id = $1`,
      [createdJson.job_id]
    );
    expect(Number(dbJobs[0]?.base_price)).toBe(550);
    const { rows: offers } = await ownerPool.query(
      `SELECT worker_id, wave_number FROM public.job_offers WHERE job_id = $1`,
      [createdJson.job_id]
    );
    expect(offers).toEqual([{ worker_id: BAPI.workerA, wave_number: 1 }]);

    // 5. GET /api/me/jobs lists job safely (no arrival_otp_hash, Cache-Control: no-store)
    const listRes = await getMyJobs(
      new Request("http://localhost/api/me/jobs?status=open", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
      })
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listJson = (await listRes.json()) as Array<Record<string, unknown>>;
    expect(listJson.some((j) => j.id === createdJson.job_id)).toBe(true);
    expect(listJson[0]).not.toHaveProperty("arrival_otp_hash");

    // 6. Customer A cancels booking -> 200 { status: "cancelled_by_customer" }
    const cancelRes = await cancelJob(
      new Request("http://localhost/api/jobs/x/cancel", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
        body: JSON.stringify({ reason: "Booked wrong slot" }),
      }),
      { params: Promise.resolve({ id: createdJson.job_id }) }
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ status: "cancelled_by_customer" });

    // 7. Cancelling an already-cancelled job -> 409 conflict
    const secondCancel = await cancelJob(
      new Request("http://localhost/api/jobs/x/cancel", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenCustA}` },
        body: JSON.stringify({ reason: "Retry cancel" }),
      }),
      { params: Promise.resolve({ id: createdJson.job_id }) }
    );
    expect(secondCancel.status).toBe(409);
  });

  it("enforces society drive membership (403) and drive status (409) rules on POST /api/jobs", async () => {
    const custAPost = createPostJobHandler({
      verifier: makeVerifier({ userId: BAPI.custA, role: "customer" }),
      dbClient: appClient,
    });
    const custBPost = createPostJobHandler({
      verifier: makeVerifier({ userId: BAPI.custB, role: "customer" }),
      dbClient: appClient,
    });
    const workerPost = createPostJobHandler({
      verifier: makeVerifier({ userId: BAPI.workerA, role: "worker" }),
      dbClient: appClient,
    });

    // Worker cannot book -> 403
    const workerRes = await workerPost(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.97, lng: 77.64 },
          service_address: "Addr",
        }),
      })
    );
    expect(workerRes.status).toBe(403);

    // Pending member cannot book into collecting drive -> 403
    const pendingRes = await custBPost(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.97, lng: 77.64 },
          flat_id: BAPI.flat,
          drive_id: BAPI.drvCollecting,
        }),
      })
    );
    expect(pendingRes.status).toBe(403);

    // Non-collecting drive -> 409
    const openDrvRes = await custAPost(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.97, lng: 77.64 },
          flat_id: BAPI.flat,
          drive_id: BAPI.drvOpen,
        }),
      })
    );
    expect(openDrvRes.status).toBe(409);

    // Approved member booking into collecting drive -> 201 queued_for_drive
    const approvedRes = await custAPost(
      new Request("http://localhost/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          service_id: BAPI.svcActive,
          location: { lat: 12.97, lng: 77.64 },
          flat_id: BAPI.flat,
          drive_id: BAPI.drvCollecting,
        }),
      })
    );
    expect(approvedRes.status).toBe(201);
    const json = (await approvedRes.json()) as { status: string; expires_at: string | null };
    expect(json.status).toBe("queued_for_drive");
    expect(json.expires_at).toBeNull();
  });
});
