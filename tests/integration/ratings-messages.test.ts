import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import type { StorageGateway } from "@/lib/storage";
import { createGetJobHandler } from "@/lib/api/handlers/jobs";
import { createSubmitRatingHandler } from "@/lib/api/handlers/ratings";
import {
  createListJobMessagesHandler,
  createPostJobMessageHandler,
} from "@/lib/api/handlers/messages";
import { createSignReadHandler } from "@/lib/api/handlers/files";
import { createPresignUploadHandler } from "@/lib/api/handlers/uploads";

const { Pool } = pg;

const LOCAL_APP_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";
const LOCAL_OWNER_URL =
  process.env.MIGRATION_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_URL);
assertLocalDbUrl(LOCAL_OWNER_URL);

const ownerPool = new Pool({ connectionString: LOCAL_OWNER_URL, max: 10 });
const appClient = createDbClient(LOCAL_APP_URL, { max: 25 });

const RM = {
  cust1: "a1610000-0000-4000-8000-000000000001",
  cust2: "a1610000-0000-4000-8000-000000000002",
  worker1: "b1610000-0000-4000-8000-000000000001",
  worker2: "b1610000-0000-4000-8000-000000000002",
  reworkWorker: "b1610000-0000-4000-8000-000000000003",
  societyAdmin: "c1610000-0000-4000-8000-000000000001",
  opsAdmin: "d1610000-0000-4000-8000-000000000001",
  skill: "e1610000-0000-4000-8000-000000000001",
  svc: "e1620000-0000-4000-8000-000000000001",
  jobPaidSingle: "f1610000-0000-4000-8000-000000000001",
  jobPaidCrossA: "f1610000-0000-4000-8000-000000000002",
  jobPaidCrossB: "f1610000-0000-4000-8000-000000000003",
  jobUnpaid: "f1610000-0000-4000-8000-000000000004",
  jobMsgChat: "f1610000-0000-4000-8000-000000000005",
  jobMsgRework: "f1610000-0000-4000-8000-000000000006",
  claimRework: "f1620000-0000-4000-8000-000000000001",
} as const;

const ALL_JOBS = [
  RM.jobPaidSingle,
  RM.jobPaidCrossA,
  RM.jobPaidCrossB,
  RM.jobUnpaid,
  RM.jobMsgChat,
  RM.jobMsgRework,
];

function makeVerifier(session: { userId: string; role: string }): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function createMemoryR2Storage(): StorageGateway & {
  objects: Map<string, { contentType: string; contentLength: number }>;
} {
  const objects = new Map<string, { contentType: string; contentLength: number }>();
  return {
    objects,
    async presignPut({ objectKey }) {
      return `https://r2-stub.local/put/${objectKey}`;
    },
    async presignGet({ objectKey }) {
      return `https://r2-stub.local/get/${objectKey}`;
    },
    async headObject(objectKey) {
      const hit = objects.get(objectKey);
      if (!hit) return { exists: false };
      return {
        exists: true,
        contentType: hit.contentType,
        contentLength: hit.contentLength,
      };
    },
    async deleteObject(objectKey) {
      objects.delete(objectKey);
    },
  };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(`DELETE FROM public.ratings WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.job_messages WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.warranty_claims WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.payments WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.job_events WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.jobs WHERE id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [RM.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [RM.skill]);
    await client.query(
      `DELETE FROM public.payout_accounts WHERE user_id = ANY($1::uuid[])`,
      [[RM.worker1, RM.worker2, RM.reworkWorker]]
    );
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`,
      [[RM.worker1, RM.worker2, RM.reworkWorker]]
    );
    await client.query(
      `DELETE FROM public.users WHERE id = ANY($1::uuid[])`,
      [[RM.cust1, RM.cust2, RM.worker1, RM.worker2, RM.reworkWorker, RM.societyAdmin, RM.opsAdmin]]
    );
  } finally {
    client.release();
  }
}

describe("T16 Ratings Triggers & In-Job Messaging Integration Tests", () => {
  beforeAll(async () => {
    await cleanupFixtures();

    const client = await ownerPool.connect();
    try {
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'T16 Cust One', '+919900001601'),
           ($2, 'T16 Cust Two', '+919900001602'),
           ($3, 'T16 Worker One', '+919900001603'),
           ($4, 'T16 Worker Two', '+919900001604'),
           ($5, 'T16 Rework Tech', '+919900001605'),
           ($6, 'T16 Soc Admin', '+919900001606'),
           ($7, 'T16 Ops Admin', '+919900001607')`,
        [
          RM.cust1,
          RM.cust2,
          RM.worker1,
          RM.worker2,
          RM.reworkWorker,
          RM.societyAdmin,
          RM.opsAdmin,
        ]
      );

      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, is_available) VALUES
           ($1, 'verified', 'kyc_secret_ref_16_1', true),
           ($2, 'verified', 'kyc_secret_ref_16_2', true),
           ($3, 'verified', 'kyc_secret_ref_16_3', true)`,
        [RM.worker1, RM.worker2, RM.reworkWorker]
      );

      await client.query(
        `INSERT INTO public.payout_accounts (user_id, account_type, upi_vpa, provider_fund_account_id, is_default, is_verified) VALUES
           ($1, 'upi', 'w1@upi', 'fa_secret_16_w1', true, true),
           ($2, 'upi', 'w2@upi', 'fa_secret_16_w2', true, true)`,
        [RM.worker1, RM.worker2]
      );

      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 't16_int_skill')`,
        [RM.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate)
         VALUES ($1, $2, 'T16 Integration Service', 'standard', 120.00, 500.00)`,
        [RM.svc, RM.skill]
      );

      await client.query(
        `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, arrival_otp_hash, completed_at)
         VALUES
           ($1, 'INT16P1', $2, $3, $4, 'paid_initial', 'Addr 1', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 500.00, 'secret_otp_hash_1', now()),
           ($5, 'INT16P2', $2, $6, $4, 'paid_initial', 'Addr 2', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 500.00, 'secret_otp_hash_2', now()),
           ($7, 'INT16P3', $8, $6, $4, 'closed',       'Addr 3', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 500.00, 'secret_otp_hash_3', now()),
           ($9, 'INT16U4', $2, $3, $4, 'closed',       'Addr 4', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 500.00, 'secret_otp_hash_4', now()),
           ($10,'INT16M5', $2, $3, $4, 'in_progress',  'Addr 5', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 500.00, 'secret_otp_hash_5', NULL),
           ($11,'INT16R6', $2, $3, $4, 'rework_in_progress', 'Addr 6', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 500.00, 'secret_otp_hash_6', now())`,
        [
          RM.jobPaidSingle,
          RM.cust1,
          RM.worker1,
          RM.svc,
          RM.jobPaidCrossA,
          RM.worker2,
          RM.jobPaidCrossB,
          RM.cust2,
          RM.jobUnpaid,
          RM.jobMsgChat,
          RM.jobMsgRework,
        ]
      );

      await client.query(
        `INSERT INTO public.payments (job_id, attempt_number, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status, gateway_txn_id)
         VALUES
           ($1, 1, 500.00, 400.00, 40.00, 60.00, 'paid', 'txn_t16_int_1'),
           ($2, 1, 500.00, 400.00, 40.00, 60.00, 'paid', 'txn_t16_int_2'),
           ($3, 1, 500.00, 400.00, 40.00, 60.00, 'paid', 'txn_t16_int_3')`,
        [RM.jobPaidSingle, RM.jobPaidCrossA, RM.jobPaidCrossB]
      );

      await client.query(
        `INSERT INTO public.warranty_claims (id, job_id, rework_worker_id, reason, status)
         VALUES ($1, $2, $3, 'Needs second pass', 'approved')`,
        [RM.claimRework, RM.jobMsgRework, RM.reworkWorker]
      );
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

  it("Guardrail 3(a): concurrent duplicate ratings on 1 job yield strictly 1x 201 and 1x 409 conflict, updating worker_profiles & GET /api/jobs/[id]", async () => {
    const custHandler = createSubmitRatingHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
    });

    // Wrong role / non-owner / unpaid checks
    const wrongWorkerRes = await createSubmitRatingHandler({
      verifier: makeVerifier({ userId: RM.worker1, role: "worker" }),
      dbClient: appClient,
    })(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobPaidSingle}/ratings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 5 }),
      }),
      { params: Promise.resolve({ id: RM.jobPaidSingle }) }
    );
    expect(wrongWorkerRes.status).toBe(403);

    const unpaidRes = await custHandler(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobUnpaid}/ratings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 5 }),
      }),
      { params: Promise.resolve({ id: RM.jobUnpaid }) }
    );
    expect(unpaidRes.status).toBe(422);

    // Concurrent duplicate race
    const req1 = new Request(
      `http://127.0.0.1/api/jobs/${RM.jobPaidSingle}/ratings`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 5, comment: "Top quality" }),
      }
    );
    const req2 = new Request(
      `http://127.0.0.1/api/jobs/${RM.jobPaidSingle}/ratings`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 4, comment: "Duplicate race" }),
      }
    );

    const [resA, resB] = await Promise.all([
      custHandler(req1, { params: Promise.resolve({ id: RM.jobPaidSingle }) }),
      custHandler(req2, { params: Promise.resolve({ id: RM.jobPaidSingle }) }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const wpRes = await ownerPool.query<{
      avg_rating: string;
      rating_count: number;
    }>(
      `SELECT avg_rating, rating_count FROM public.worker_profiles WHERE user_id = $1`,
      [RM.worker1]
    );
    expect(wpRes.rows[0]?.rating_count).toBe(1);
    expect(Number(wpRes.rows[0]?.avg_rating)).toBeGreaterThanOrEqual(4);

    // GET /api/jobs/[id] exposes the submitted rating cleanly
    const getJobRes = await createGetJobHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
      otpSecret: "t16-test-otp-secret-at-least-32-characters",
    })(new Request(`http://127.0.0.1/api/jobs/${RM.jobPaidSingle}`), {
      params: Promise.resolve({ id: RM.jobPaidSingle }),
    });
    expect(getJobRes.status).toBe(200);
    const jobBody = (await getJobRes.json()) as {
      rating?: { score: number } | null;
    };
    expect(jobBody.rating?.score).toBeGreaterThanOrEqual(4);
  });

  it("Guardrail 3(b): concurrent ratings for the same worker across 2 different paid jobs serialize cleanly with exact rating_count=2 and avg_rating=4.50", async () => {
    const cust1Rate = createSubmitRatingHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
    });
    const cust2Rate = createSubmitRatingHandler({
      verifier: makeVerifier({ userId: RM.cust2, role: "customer" }),
      dbClient: appClient,
    });

    const [res1, res2] = await Promise.all([
      cust1Rate(
        new Request(`http://127.0.0.1/api/jobs/${RM.jobPaidCrossA}/ratings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ score: 5, comment: "Five stars" }),
        }),
        { params: Promise.resolve({ id: RM.jobPaidCrossA }) }
      ),
      cust2Rate(
        new Request(`http://127.0.0.1/api/jobs/${RM.jobPaidCrossB}/ratings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ score: 4, comment: "Four stars" }),
        }),
        { params: Promise.resolve({ id: RM.jobPaidCrossB }) }
      ),
    ]);

    expect(res1.status).toBe(201);
    expect(res2.status).toBe(201);

    const wpRes = await ownerPool.query<{
      avg_rating: string;
      rating_count: number;
    }>(
      `SELECT avg_rating, rating_count FROM public.worker_profiles WHERE user_id = $1`,
      [RM.worker2]
    );
    expect(wpRes.rows[0]?.rating_count).toBe(2);
    expect(Number(wpRes.rows[0]?.avg_rating)).toBe(4.5);
  });

  it("Guardrail 3(c,d,e): enforces rework-worker RLS, society_admin 403 denial, identical-timestamp (created_at, id) pagination, attachment verification, post-close 422 writes with read-only history, and zero secret leaks", async () => {
    const memoryR2 = createMemoryR2Storage();

    // 1. Rework worker CAN send and read on jobMsgRework, society_admin gets 403 on GET & POST
    const reworkPostRes = await createPostJobMessageHandler({
      verifier: makeVerifier({ userId: RM.reworkWorker, role: "worker" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgRework}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "Rework technician arriving at 4pm" }),
      }),
      { params: Promise.resolve({ id: RM.jobMsgRework }) }
    );
    expect(reworkPostRes.status).toBe(201);

    const reworkGetRes = await createListJobMessagesHandler({
      verifier: makeVerifier({ userId: RM.reworkWorker, role: "worker" }),
      dbClient: appClient,
    })(new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgRework}/messages`), {
      params: Promise.resolve({ id: RM.jobMsgRework }),
    });
    expect(reworkGetRes.status).toBe(200);
    const reworkList = (await reworkGetRes.json()) as {
      messages: Array<{ sender_name: string; body: string }>;
    };
    expect(reworkList.messages).toHaveLength(1);
    expect(reworkList.messages[0]?.sender_name).toBe("T16 Rework Tech");

    const adminGetRes = await createListJobMessagesHandler({
      verifier: makeVerifier({ userId: RM.societyAdmin, role: "society_admin" }),
      dbClient: appClient,
    })(new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages`), {
      params: Promise.resolve({ id: RM.jobMsgChat }),
    });
    expect(adminGetRes.status).toBe(403);

    const adminPostRes = await createPostJobMessageHandler({
      verifier: makeVerifier({ userId: RM.societyAdmin, role: "society_admin" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "Admin unauthorized" }),
      }),
      { params: Promise.resolve({ id: RM.jobMsgChat }) }
    );
    expect(adminPostRes.status).toBe(403);

    // 2. Attachment upload via presign + HEAD verification -> post -> sign-read
    const presignRes = await createPresignUploadHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/uploads/presign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job_id: RM.jobMsgChat,
          purpose: "message_attachment",
          content_type: "image/jpeg",
          size: 512,
        }),
      })
    );
    expect(presignRes.status).toBe(201);
    const { object_key } = (await presignRes.json()) as { object_key: string };

    // Before R2 PUT exists -> HEAD fails 422 before opening DB
    const unuploadedRes = await createPostJobMessageHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body: "See attached leak",
          attachment_key: object_key,
        }),
      }),
      { params: Promise.resolve({ id: RM.jobMsgChat }) }
    );
    expect(unuploadedRes.status).toBe(422);

    // Populate object in R2 stub and retry
    memoryR2.objects.set(object_key, {
      contentType: "image/jpeg",
      contentLength: 512,
    });
    const uploadedPostRes = await createPostJobMessageHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body: "See attached leak",
          attachment_key: object_key,
        }),
      }),
      { params: Promise.resolve({ id: RM.jobMsgChat }) }
    );
    expect(uploadedPostRes.status).toBe(201);

    const signReadRes = await createSignReadHandler({
      verifier: makeVerifier({ userId: RM.worker1, role: "worker" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/files/sign-read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ object_key }),
      })
    );
    expect(signReadRes.status).toBe(200);

    // 3. Equal-timestamp (created_at, id) keyset pagination with limit=1
    const equalTs = "2026-12-01T14:00:00.654321Z";
    const tieId1 = "00000000-0000-4000-8000-000000000101";
    const tieId2 = "00000000-0000-4000-8000-000000000102";
    const laterTs = "2026-12-01T14:00:05.000001Z";
    const tieId3 = "00000000-0000-4000-8000-000000000103";

    await ownerPool.query(
      `INSERT INTO public.job_messages (id, job_id, sender_id, body, created_at) VALUES
         ($1, $2, $3, 'Equal TS 1', $4::timestamptz),
         ($5, $2, $6, 'Equal TS 2', $4::timestamptz),
         ($7, $2, $3, 'Later TS 3', $8::timestamptz)`,
      [tieId1, RM.jobMsgChat, RM.cust1, equalTs, tieId2, RM.worker1, tieId3, laterTs]
    );

    const collectedIds: string[] = [];
    let cursor: string | null = null;
    const workerGetHandler = createListJobMessagesHandler({
      verifier: makeVerifier({ userId: RM.worker1, role: "worker" }),
      dbClient: appClient,
    });

    for (let page = 0; page < 10; page += 1) {
      const url = cursor
        ? `http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages?limit=1&cursor=${encodeURIComponent(cursor)}`
        : `http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages?limit=1`;

      const res = await workerGetHandler(new Request(url), {
        params: Promise.resolve({ id: RM.jobMsgChat }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const rawText = await res.text();
      // Anti-leakage checks across response payload
      expect(rawText).not.toContain("+9199000016");
      expect(rawText).not.toContain("secret_otp_hash");
      expect(rawText).not.toContain("kyc_secret_ref");
      expect(rawText).not.toContain("fa_secret_16");

      const pageJson = JSON.parse(rawText) as {
        messages: Array<{ id: string }>;
        next_cursor: string | null;
        has_more: boolean;
      };
      for (const m of pageJson.messages) {
        collectedIds.push(m.id);
      }
      if (!pageJson.has_more) break;
      cursor = pageJson.next_cursor;
    }

    expect(collectedIds).toContain(tieId1);
    expect(collectedIds).toContain(tieId2);
    expect(collectedIds).toContain(tieId3);
    expect(new Set(collectedIds).size).toBe(collectedIds.length);
    expect(collectedIds.indexOf(tieId1)).toBeLessThan(collectedIds.indexOf(tieId2));
    expect(collectedIds.indexOf(tieId2)).toBeLessThan(collectedIds.indexOf(tieId3));

    // 4. Close channel -> POST returns 422 while GET preserves read-only history
    await ownerPool.query(
      `UPDATE public.jobs SET status = 'closed', channel_closed_at = now() WHERE id = $1`,
      [RM.jobMsgChat]
    );

    const closedPostRes = await createPostJobMessageHandler({
      verifier: makeVerifier({ userId: RM.cust1, role: "customer" }),
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "Post close write attempt" }),
      }),
      { params: Promise.resolve({ id: RM.jobMsgChat }) }
    );
    expect(closedPostRes.status).toBe(422);

    const closedGetRes = await workerGetHandler(
      new Request(`http://127.0.0.1/api/jobs/${RM.jobMsgChat}/messages`),
      { params: Promise.resolve({ id: RM.jobMsgChat }) }
    );
    expect(closedGetRes.status).toBe(200);
    const closedPayload = (await closedGetRes.json()) as {
      channel_closed_at: string | null;
      can_send: boolean;
      messages: unknown[];
    };
    expect(closedPayload.channel_closed_at).not.toBeNull();
    expect(closedPayload.can_send).toBe(false);
    expect(closedPayload.messages.length).toBe(4);
  });
});
