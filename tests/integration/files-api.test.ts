import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { STORAGE_CONFIG } from "@/lib/config";
import { closePool, createDbClient } from "@/lib/db";
import type { StorageGateway } from "@/lib/storage";
import { createPresignUploadHandler } from "@/lib/api/handlers/uploads";
import { createSignReadHandler } from "@/lib/api/handlers/files";
import { POST as prodPresignPOST } from "@/app/api/uploads/presign/route";
import { POST as prodSignReadPOST } from "@/app/api/files/sign-read/route";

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

const FAPI = {
  custA: "a7000000-0000-4000-8000-000000000001",
  custB: "a7000000-0000-4000-8000-000000000002",
  workerA: "b7000000-0000-4000-8000-000000000001",
  workerB: "b7000000-0000-4000-8000-000000000002",
  reworkW: "b7000000-0000-4000-8000-000000000003",
  adminA: "c7000000-0000-4000-8000-000000000001",
  ops: "d7000000-0000-4000-8000-000000000001",
  skill: "e7000000-0000-4000-8000-000000000001",
  svc: "e7100000-0000-4000-8000-000000000001",
  jobOpenA: "f7000000-0000-4000-8000-000000000001",
  jobInProgA: "f7000000-0000-4000-8000-000000000002",
  jobPaidA: "f7000000-0000-4000-8000-000000000003",
  jobReworkA: "f7000000-0000-4000-8000-000000000004",
  jobClosedA: "f7000000-0000-4000-8000-000000000005",
} as const;

const KEYS = {
  openBefore: `jobs/${FAPI.jobOpenA}/before_photo/11111111-1111-4111-8111-111111111111.jpg`,
  inProgAfter: `jobs/${FAPI.jobInProgA}/after_photo/22222222-2222-4222-8222-222222222222.png`,
  inProgRev: `jobs/${FAPI.jobInProgA}/revision_photo/33333333-3333-4333-8333-333333333333.webp`,
  inProgMsg: `jobs/${FAPI.jobInProgA}/message_attachment/44444444-4444-4444-8444-444444444444.jpg`,
  paidClaim: `jobs/${FAPI.jobPaidA}/claim_photo/55555555-5555-4555-8555-555555555555.jpg`,
  reworkDispute: `jobs/${FAPI.jobReworkA}/dispute_evidence/66666666-6666-4666-8666-666666666666.png`,
  unlinkedKey: `jobs/${FAPI.jobInProgA}/after_photo/99999999-9999-4999-8999-999999999999.jpg`,
};

function makeVerifier(session: { userId: string; role: string } | null): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function makeMockStorage(): StorageGateway {
  return {
    presignPut: vi.fn(
      async ({ objectKey }) =>
        `https://acct.r2.cloudflarestorage.com/giggs-test-private/${objectKey}?put=1`
    ),
    presignGet: vi.fn(
      async ({ objectKey }) =>
        `https://acct.r2.cloudflarestorage.com/giggs-test-private/${objectKey}?get=1`
    ),
    headObject: vi.fn(async () => ({
      exists: true,
      contentType: "image/jpeg",
      contentLength: 1024,
    })),
    deleteObject: vi.fn(async () => {}),
  };
}

async function cleanupFixtures() {
  const client = await ownerPool.connect();
  try {
    await client.query(
      `DELETE FROM public.disputes d USING public.jobs j WHERE d.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [FAPI.custA, FAPI.custB]
    );
    await client.query(
      `DELETE FROM public.warranty_claims wc USING public.jobs j WHERE wc.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [FAPI.custA, FAPI.custB]
    );
    await client.query(
      `DELETE FROM public.price_revisions pr USING public.jobs j WHERE pr.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [FAPI.custA, FAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_messages jm USING public.jobs j WHERE jm.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [FAPI.custA, FAPI.custB]
    );
    await client.query(
      `DELETE FROM public.job_events je USING public.jobs j WHERE je.job_id = j.id AND j.customer_id IN ($1,$2)`,
      [FAPI.custA, FAPI.custB]
    );
    await client.query(`DELETE FROM public.jobs WHERE customer_id IN ($1,$2)`, [
      FAPI.custA,
      FAPI.custB,
    ]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [FAPI.svc]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [FAPI.skill]);
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id IN ($1,$2,$3)`,
      [FAPI.workerA, FAPI.workerB, FAPI.reworkW]
    );
    await client.query(
      `DELETE FROM public.users WHERE id IN ($1,$2,$3,$4,$5,$6,$7)`,
      [
        FAPI.custA,
        FAPI.custB,
        FAPI.workerA,
        FAPI.workerB,
        FAPI.reworkW,
        FAPI.adminA,
        FAPI.ops,
      ]
    );
  } finally {
    client.release();
  }
}

describe("T07: /api/uploads/presign & /api/files/sign-read Postgres RLS Integration", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO public.users (id, full_name, phone) VALUES
           ($1, 'T07 Cust A', '+917700000001'),
           ($2, 'T07 Cust B', '+917700000002'),
           ($3, 'T07 Worker A', '+917700000003'),
           ($4, 'T07 Worker B', '+917700000004'),
           ($5, 'T07 Rework W', '+917700000005'),
           ($6, 'T07 Admin A', '+917700000006'),
           ($7, 'T07 Ops', '+917700000007')`,
        [
          FAPI.custA,
          FAPI.custB,
          FAPI.workerA,
          FAPI.workerB,
          FAPI.reworkW,
          FAPI.adminA,
          FAPI.ops,
        ]
      );
      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, is_available) VALUES
           ($1, 'verified', 'kyc_fapi_wa', true),
           ($2, 'verified', 'kyc_fapi_wb', true),
           ($3, 'verified', 'kyc_fapi_rw', true)`,
        [FAPI.workerA, FAPI.workerB, FAPI.reworkW]
      );
      await client.query(
        `INSERT INTO public.skills (id, name) VALUES ($1, 'carpenter_fapi')`,
        [FAPI.skill]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate)
         VALUES ($1, $2, 'Shelf Mount', 'standard', 99.00, 400.00)`,
        [FAPI.svc, FAPI.skill]
      );
      await client.query(
        `INSERT INTO public.jobs
           (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, before_photo_path, after_photo_path, channel_closed_at)
         VALUES
           ($1, 'FAPIOPEN1', $6, NULL, $7, 'open', 'Open Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 400.00, $8, NULL, NULL),
           ($2, 'FAPIINPR1', $6, $10,  $7, 'in_progress', 'InProg Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 400.00, NULL, $9, NULL),
           ($3, 'FAPIPAID1', $6, $10,  $7, 'paid_initial', 'Paid Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 400.00, NULL, NULL, NULL),
           ($4, 'FAPIRWK1',  $6, $10,  $7, 'rework_in_progress', 'Rework Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 400.00, NULL, NULL, NULL),
           ($5, 'FAPICLS1',  $6, $10,  $7, 'closed', 'Closed Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 400.00, NULL, NULL, now())`,
        [
          FAPI.jobOpenA,
          FAPI.jobInProgA,
          FAPI.jobPaidA,
          FAPI.jobReworkA,
          FAPI.jobClosedA,
          FAPI.custA,
          FAPI.svc,
          KEYS.openBefore,
          KEYS.inProgAfter,
          FAPI.workerA,
        ]
      );

      await client.query(
        `INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason, photo_path)
         VALUES ($1, $2, 600.00, 'Need hinges', $3)`,
        [FAPI.jobInProgA, FAPI.workerA, KEYS.inProgRev]
      );
      await client.query(
        `INSERT INTO public.job_messages (job_id, sender_id, body, attachment_path)
         VALUES ($1, $2, 'Here is the photo', $3)`,
        [FAPI.jobInProgA, FAPI.custA, KEYS.inProgMsg]
      );
      await client.query(
        `INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason, claim_photo_path, status)
         VALUES
           ($1, NULL, 'Still creaks', $2, 'under_review'),
           ($3, $4,   'Shelf loose',  NULL, 'approved')`,
        [FAPI.jobPaidA, KEYS.paidClaim, FAPI.jobReworkA, FAPI.reworkW]
      );
      await client.query(
        `INSERT INTO public.disputes (job_id, opened_by, reason, evidence_paths, status)
         VALUES ($1, $2, 'Rework incomplete', $3::jsonb, 'open')`,
        [FAPI.jobReworkA, FAPI.custA, JSON.stringify([KEYS.reworkDispute])]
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
    const res1 = await prodPresignPOST(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobOpenA,
          purpose: "before_photo",
          content_type: "image/jpeg",
          size: 1024,
        }),
      })
    );
    expect(res1.status).toBe(401);

    const res2 = await prodSignReadPOST(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        body: JSON.stringify({ object_key: KEYS.openBefore }),
      })
    );
    expect(res2.status).toBe(401);
  });

  it("POST /api/uploads/presign issues opaque keys for valid parties/states (including rework_worker_id) and enforces 403/422", async () => {
    const storage = makeMockStorage();

    const custPresign = createPresignUploadHandler({
      verifier: makeVerifier({ userId: FAPI.custA, role: "customer" }),
      dbClient: appClient,
      storage,
    });
    const custBPresign = createPresignUploadHandler({
      verifier: makeVerifier({ userId: FAPI.custB, role: "customer" }),
      dbClient: appClient,
      storage,
    });
    const workerAPresign = createPresignUploadHandler({
      verifier: makeVerifier({ userId: FAPI.workerA, role: "worker" }),
      dbClient: appClient,
      storage,
    });
    const reworkPresign = createPresignUploadHandler({
      verifier: makeVerifier({ userId: FAPI.reworkW, role: "worker" }),
      dbClient: appClient,
      storage,
    });
    const opsPresign = createPresignUploadHandler({
      verifier: makeVerifier({ userId: FAPI.ops, role: "super_admin" }),
      dbClient: appClient,
      storage,
    });

    // 1. Customer A presigns before_photo on open job -> 201
    const okCust = await custPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobOpenA,
          purpose: "before_photo",
          content_type: "image/jpeg",
          size: 2048,
        }),
      })
    );
    expect(okCust.status).toBe(201);
    expect(okCust.headers.get("cache-control")).toBe("no-store");
    const okCustJson = (await okCust.json()) as {
      upload_url: string;
      object_key: string;
      expires_in: number;
    };
    expect(okCustJson.expires_in).toBe(STORAGE_CONFIG.presignPutTtlSeconds);
    expect(okCustJson.object_key).toMatch(
      new RegExp(`^jobs/${FAPI.jobOpenA}/before_photo/[0-9a-f-]{36}\\.jpg$`)
    );

    // 2. Worker A presigns after_photo on in_progress job -> 201
    const okWorker = await workerAPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobInProgA,
          purpose: "after_photo",
          content_type: "image/png",
          size: 4096,
        }),
      })
    );
    expect(okWorker.status).toBe(201);

    // 3. Rework worker presigns after_photo & dispute_evidence on approved rework job -> 201
    const okReworkAfter = await reworkPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobReworkA,
          purpose: "after_photo",
          content_type: "image/webp",
          size: 3000,
        }),
      })
    );
    expect(okReworkAfter.status).toBe(201);

    const okReworkDispute = await reworkPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobReworkA,
          purpose: "dispute_evidence",
          content_type: "image/jpeg",
          size: 3000,
        }),
      })
    );
    expect(okReworkDispute.status).toBe(201);

    // 4. Customer B on Customer A's job -> 403 not on this job
    const crossTenant = await custBPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobOpenA,
          purpose: "before_photo",
          content_type: "image/jpeg",
          size: 1024,
        }),
      })
    );
    expect(crossTenant.status).toBe(403);

    // 5. Disallowed role (super_admin) -> 403
    const opsDeny = await opsPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobInProgA,
          purpose: "dispute_evidence",
          content_type: "image/jpeg",
          size: 1024,
        }),
      })
    );
    expect(opsDeny.status).toBe(403);

    // 6. Disallowed state: message_attachment on closed job -> 422
    const closedMsg = await custPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobClosedA,
          purpose: "message_attachment",
          content_type: "image/jpeg",
          size: 1024,
        }),
      })
    );
    expect(closedMsg.status).toBe(422);

    // 7. Disallowed state: claim_photo on in_progress job -> 422
    const wrongStateClaim = await custPresign(
      new Request("http://localhost/api/uploads/presign", {
        method: "POST",
        body: JSON.stringify({
          job_id: FAPI.jobInProgA,
          purpose: "claim_photo",
          content_type: "image/jpeg",
          size: 1024,
        }),
      })
    );
    expect(wrongStateClaim.status).toBe(422);
  });

  it("POST /api/files/sign-read verifies owning-row RLS across all 5 file tables and blocks cross-tenant / society_admin reads", async () => {
    const storage = makeMockStorage();

    const custASignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: FAPI.custA, role: "customer" }),
      dbClient: appClient,
      storage,
    });
    const custBSignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: FAPI.custB, role: "customer" }),
      dbClient: appClient,
      storage,
    });
    const workerASignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: FAPI.workerA, role: "worker" }),
      dbClient: appClient,
      storage,
    });
    const workerBSignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: FAPI.workerB, role: "worker" }),
      dbClient: appClient,
      storage,
    });
    const adminASignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: FAPI.adminA, role: "society_admin" }),
      dbClient: appClient,
      storage,
    });
    const opsSignRead = createSignReadHandler({
      verifier: makeVerifier({ userId: FAPI.ops, role: "super_admin" }),
      dbClient: appClient,
      storage,
    });

    // Authorized reads: jobs, price_revisions, job_messages, warranty_claims, disputes
    for (const [handler, key] of [
      [custASignRead, KEYS.openBefore],
      [workerASignRead, KEYS.inProgAfter],
      [custASignRead, KEYS.inProgRev],
      [workerASignRead, KEYS.inProgMsg],
      [workerASignRead, KEYS.paidClaim],
      [custASignRead, KEYS.reworkDispute],
      [opsSignRead, KEYS.openBefore],
    ] as const) {
      const res = await handler(
        new Request("http://localhost/api/files/sign-read", {
          method: "POST",
          body: JSON.stringify({ object_key: key }),
        })
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const json = (await res.json()) as { url: string; expires_in: number };
      expect(json.url).toContain(key);
      expect(json.expires_in).toBe(300);
    }

    // Cross-tenant Customer B reading Customer A's job photo -> 404 (no existence oracle)
    const custBRes = await custBSignRead(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        body: JSON.stringify({ object_key: KEYS.inProgAfter }),
      })
    );
    expect(custBRes.status).toBe(404);

    // Unassigned Worker B reading open job photo -> 404
    const workerBOpen = await workerBSignRead(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        body: JSON.stringify({ object_key: KEYS.openBefore }),
      })
    );
    expect(workerBOpen.status).toBe(404);

    // Unlinked canonical key (not saved on any DB row) -> 404
    const unlinkedRes = await custASignRead(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        body: JSON.stringify({ object_key: KEYS.unlinkedKey }),
      })
    );
    expect(unlinkedRes.status).toBe(404);

    // society_admin has zero access to job files -> 403
    const adminRes = await adminASignRead(
      new Request("http://localhost/api/files/sign-read", {
        method: "POST",
        body: JSON.stringify({ object_key: KEYS.inProgAfter }),
      })
    );
    expect(adminRes.status).toBe(403);
  });
});
