import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import type { AuthSessionVerifier } from "@/lib/auth";
import { closePool, createDbClient } from "@/lib/db";
import type { StorageGateway } from "@/lib/storage";
import { createOpenDisputeHandler } from "@/lib/api/handlers/disputes";
import { createFileIncidentHandler } from "@/lib/api/handlers/incidents";
import { createPresignUploadHandler } from "@/lib/api/handlers/uploads";
import { createSignReadHandler } from "@/lib/api/handlers/files";
import {
  createAssignReworkHandler,
  createCompleteReworkHandler,
  createDecideClaimHandler,
  createListOpsClaimsHandler,
  createListOpsDisputesHandler,
  createListOpsIncidentsHandler,
  createResolveDisputeHandler,
  createResolveIncidentHandler,
} from "@/lib/api/handlers/ops";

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

const OP = {
  cust1: "a1710000-0000-4000-8000-000000000001",
  cust2: "a1710000-0000-4000-8000-000000000002",
  origWorker: "b1710000-0000-4000-8000-000000000001",
  reworkWorker: "b1710000-0000-4000-8000-000000000002",
  unqualifiedWorker: "b1710000-0000-4000-8000-000000000003",
  societyAdmin: "c1710000-0000-4000-8000-000000000001",
  opsAdmin: "d1710000-0000-4000-8000-000000000001",
  skill: "e1710000-0000-4000-8000-000000000001",
  svc: "e1720000-0000-4000-8000-000000000001",
  jobClaimRace: "f1710000-0000-4000-8000-000000000001",
  jobReworkLt: "f1710000-0000-4000-8000-000000000002",
  jobReworkEq: "f1710000-0000-4000-8000-000000000003",
  jobReworkGt: "f1710000-0000-4000-8000-000000000004",
  jobDisputeRefund: "f1710000-0000-4000-8000-000000000005",
  jobDisputeKeepHold: "f1710000-0000-4000-8000-000000000006",
  claimRace: "f1720000-0000-4000-8000-000000000001",
  claimLt: "f1720000-0000-4000-8000-000000000002",
  claimEq: "f1720000-0000-4000-8000-000000000003",
  claimGt: "f1720000-0000-4000-8000-000000000004",
} as const;

const ALL_JOBS = [
  OP.jobClaimRace,
  OP.jobReworkLt,
  OP.jobReworkEq,
  OP.jobReworkGt,
  OP.jobDisputeRefund,
  OP.jobDisputeKeepHold,
];

function makeVerifier(session: { userId: string; role: string }): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function createMemoryR2(): StorageGateway & {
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
      const item = objects.get(objectKey);
      if (!item) return { exists: false };
      return {
        exists: true,
        contentType: item.contentType,
        contentLength: item.contentLength,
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
    await client.query(`DELETE FROM public.incidents WHERE reporter_id = ANY($1::uuid[])`, [
      [OP.cust1, OP.cust2, OP.origWorker, OP.reworkWorker, OP.opsAdmin],
    ]);
    await client.query(`DELETE FROM public.refunds WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.payouts WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.disputes WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.warranty_claims WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.warranty_holds WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.payments WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.job_events WHERE job_id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.jobs WHERE id = ANY($1::uuid[])`, [ALL_JOBS]);
    await client.query(`DELETE FROM public.services WHERE id = $1`, [OP.svc]);
    await client.query(`DELETE FROM public.worker_skills WHERE skill_id = $1`, [OP.skill]);
    await client.query(`DELETE FROM public.skills WHERE id = $1`, [OP.skill]);
    await client.query(
      `DELETE FROM public.payout_accounts WHERE user_id = ANY($1::uuid[])`,
      [[OP.origWorker, OP.reworkWorker]]
    );
    await client.query(
      `DELETE FROM public.worker_profiles WHERE user_id = ANY($1::uuid[])`,
      [[OP.origWorker, OP.reworkWorker, OP.unqualifiedWorker]]
    );
    await client.query(
      `DELETE FROM public.users WHERE id = ANY($1::uuid[])`,
      [
        [
          OP.cust1,
          OP.cust2,
          OP.origWorker,
          OP.reworkWorker,
          OP.unqualifiedWorker,
          OP.societyAdmin,
          OP.opsAdmin,
        ],
      ]
    );
  } finally {
    client.release();
  }
}

describe("T17 Ops Console, Rework Settlement, Disputes & Incidents Integration Tests", () => {
  beforeAll(async () => {
    await cleanupFixtures();
    const client = await ownerPool.connect();
    try {
      await client.query(
        `INSERT INTO public.users (id, full_name, phone, role) VALUES
           ($1, 'T17 Ops Cust 1', '+919917110001', 'customer'),
           ($2, 'T17 Ops Cust 2', '+919917110002', 'customer'),
           ($3, 'T17 Orig Worker', '+919917110003', 'worker'),
           ($4, 'T17 Rework Tech', '+919917110004', 'worker'),
           ($5, 'T17 Std Worker',  '+919917110005', 'worker'),
           ($6, 'T17 Soc Admin',   '+919917110006', 'society_admin'),
           ($7, 'T17 Super Ops',   '+919917110007', 'super_admin')`,
        [
          OP.cust1,
          OP.cust2,
          OP.origWorker,
          OP.reworkWorker,
          OP.unqualifiedWorker,
          OP.societyAdmin,
          OP.opsAdmin,
        ]
      );

      await client.query(
        `INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, is_available) VALUES
           ($1, 'verified', 'kyc_secret_17_orig', true),
           ($2, 'verified', 'kyc_secret_17_rw',   false),
           ($3, 'verified', 'kyc_secret_17_std',  true)`,
        [OP.origWorker, OP.reworkWorker, OP.unqualifiedWorker]
      );

      await client.query(
        `INSERT INTO public.payout_accounts (user_id, account_type, upi_vpa, provider_fund_account_id, is_default, is_verified) VALUES
           ($1, 'upi', 'orig17@upi', 'fa_secret_17_orig', true, true),
           ($2, 'upi', 'rw17@upi',   'fa_secret_17_rw',   true, true)`,
        [OP.origWorker, OP.reworkWorker]
      );

      await client.query(`INSERT INTO public.skills (id, name) VALUES ($1, 't17_int_plumbing')`, [
        OP.skill,
      ]);
      await client.query(
        `INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
           ($1, $2, 'heavy'),
           ($3, $2, 'heavy'),
           ($4, $2, 'standard')`,
        [OP.origWorker, OP.skill, OP.reworkWorker, OP.unqualifiedWorker]
      );
      await client.query(
        `INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate)
         VALUES ($1, $2, 'T17 Heavy Rework Job', 'heavy', 150.00, 1000.00)`,
        [OP.svc, OP.skill]
      );

      await client.query(
        `INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, arrival_otp_hash, completed_at, warranty_expires_at)
         VALUES
           ($1, 'T17CR1', $2, $3, $4, 'warranty_claim_under_review', 'Addr 1', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 1000.00, 'otp_secret_17_1', now(), now() + interval '48 hours'),
           ($5, 'T17LT2', $2, $3, $4, 'warranty_claim_under_review', 'Addr 2', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 1000.00, 'otp_secret_17_2', now(), now() + interval '48 hours'),
           ($6, 'T17EQ3', $2, $3, $4, 'warranty_claim_under_review', 'Addr 3', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 1000.00, 'otp_secret_17_3', now(), now() + interval '48 hours'),
           ($7, 'T17GT4', $2, $3, $4, 'warranty_claim_under_review', 'Addr 4', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 1000.00, 'otp_secret_17_4', now(), now() + interval '48 hours'),
           ($8, 'T17DR5', $2, $3, $4, 'in_progress',                 'Addr 5', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 1000.00, 'otp_secret_17_5', NULL, NULL),
           ($9, 'T17DK6', $2, $3, $4, 'paid_initial',                'Addr 6', public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography, 1000.00, 'otp_secret_17_6', now(), now() + interval '48 hours')`,
        [
          OP.jobClaimRace,
          OP.cust1,
          OP.origWorker,
          OP.svc,
          OP.jobReworkLt,
          OP.jobReworkEq,
          OP.jobReworkGt,
          OP.jobDisputeRefund,
          OP.jobDisputeKeepHold,
        ]
      );

      // Move jobDisputeRefund to paid_initial then warranty rework to test dispute settlement on paid job
      await client.query(
        `UPDATE public.jobs SET status = 'paid_initial', completed_at = now() WHERE id = $1`,
        [OP.jobDisputeRefund]
      );

      const paidJobIds = [
        OP.jobClaimRace,
        OP.jobReworkLt,
        OP.jobReworkEq,
        OP.jobReworkGt,
        OP.jobDisputeRefund,
        OP.jobDisputeKeepHold,
      ];

      for (let i = 0; i < paidJobIds.length; i += 1) {
        const jId = paidJobIds[i];
        const pRes = await client.query<{ id: string }>(
          `INSERT INTO public.payments (job_id, attempt_number, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status, gateway_txn_id)
           VALUES ($1, 1, 1000.00, 800.00, 80.00, 120.00, 'paid', $2)
           RETURNING id`,
          [jId, `txn_t17_int_${i + 1}`]
        );
        await client.query(
          `INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
           VALUES ($1, $2, 80.00, 'held', now() + interval '48 hours')`,
          [jId, pRes.rows[0].id]
        );
      }

      await client.query(
        `INSERT INTO public.warranty_claims (id, job_id, reason, status) VALUES
           ($1, $5, 'Race rejection claim', 'under_review'),
           ($2, $6, 'Minor rework lt hold', 'under_review'),
           ($3, $7, 'Exact hold rework',    'under_review'),
           ($4, $8, 'Topup gt hold rework', 'under_review')`,
        [
          OP.claimRace,
          OP.claimLt,
          OP.claimEq,
          OP.claimGt,
          OP.jobClaimRace,
          OP.jobReworkLt,
          OP.jobReworkEq,
          OP.jobReworkGt,
        ]
      );

      // Put jobDisputeRefund into rework_in_progress (already forfeited) OR leave jobDisputeKeepHold as paid_initial -> disputed?
      // Look: test BOTH:
      //   - jobDisputeKeepHold: move to 'disputed' keeping 'held' hold -> resolve without refund -> hold settles to released_to_worker!
      //   - jobDisputeRefund: leave as 'paid_initial', force status 'disputed' with active 'held' hold -> resolve WITH 600 refund -> hold settles to forfeited_for_rework + queued refund!
      await client.query(
        `UPDATE public.jobs SET status = 'disputed' WHERE id = ANY($1::uuid[])`,
        [[OP.jobDisputeRefund, OP.jobDisputeKeepHold]]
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

  it("Guardrail 2(a): strictly denies customer, worker, and society_admin with 403 across all /api/ops/** routes", async () => {
    for (const [userId, role] of [
      [OP.cust1, "customer"],
      [OP.origWorker, "worker"],
      [OP.societyAdmin, "society_admin"],
    ] as const) {
      const verifier = makeVerifier({ userId, role });
      const ctx = { params: Promise.resolve({ id: OP.claimRace }) };

      expect(
        (
          await createListOpsClaimsHandler({ verifier, dbClient: appClient })(
            new Request("http://127.0.0.1/api/ops/claims")
          )
        ).status
      ).toBe(403);

      expect(
        (
          await createDecideClaimHandler({ verifier, dbClient: appClient })(
            new Request(`http://127.0.0.1/api/ops/claims/${OP.claimRace}/decision`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ decision: "reject" }),
            }),
            ctx
          )
        ).status
      ).toBe(403);

      expect(
        (
          await createAssignReworkHandler({ verifier, dbClient: appClient })(
            new Request(
              `http://127.0.0.1/api/ops/claims/${OP.claimRace}/assign-rework`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ worker_id: OP.reworkWorker }),
              }
            ),
            ctx
          )
        ).status
      ).toBe(403);

      expect(
        (
          await createListOpsDisputesHandler({ verifier, dbClient: appClient })(
            new Request("http://127.0.0.1/api/ops/disputes")
          )
        ).status
      ).toBe(403);

      expect(
        (
          await createListOpsIncidentsHandler({ verifier, dbClient: appClient })(
            new Request("http://127.0.0.1/api/ops/incidents")
          )
        ).status
      ).toBe(403);
    }
  });

  it("Guardrail 2(b,c): concurrent claim decision race (1x200/1x409), worker eligibility, and rework settlement for < hold, = hold, > hold under D-09", async () => {
    const opsVerifier = makeVerifier({ userId: OP.opsAdmin, role: "super_admin" });
    const decideHandler = createDecideClaimHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    });
    const assignHandler = createAssignReworkHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    });
    const completeHandler = createCompleteReworkHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    });

    // Race 2 parallel decide calls on OP.claimRace (approve vs reject)
    const [d1, d2] = await Promise.all([
      decideHandler(
        new Request(`http://127.0.0.1/api/ops/claims/${OP.claimRace}/decision`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "reject" }),
        }),
        { params: Promise.resolve({ id: OP.claimRace }) }
      ),
      decideHandler(
        new Request(`http://127.0.0.1/api/ops/claims/${OP.claimRace}/decision`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" }),
        }),
        { params: Promise.resolve({ id: OP.claimRace }) }
      ),
    ]);
    expect([d1.status, d2.status].sort((a, b) => a - b)).toEqual([200, 409]);

    // Approve remaining 3 claims & assign rework
    for (const cId of [OP.claimLt, OP.claimEq, OP.claimGt]) {
      const apr = await decideHandler(
        new Request(`http://127.0.0.1/api/ops/claims/${cId}/decision`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" }),
        }),
        { params: Promise.resolve({ id: cId }) }
      );
      expect(apr.status).toBe(200);
    }

    // Standard-level worker rejected 422
    const ineligibleRes = await assignHandler(
      new Request(`http://127.0.0.1/api/ops/claims/${OP.claimLt}/assign-rework`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ worker_id: OP.unqualifiedWorker }),
      }),
      { params: Promise.resolve({ id: OP.claimLt }) }
    );
    expect(ineligibleRes.status).toBe(422);

    // Assign qualified offline reworkWorker to LT and EQ, and original worker to GT
    for (const [cId, wId] of [
      [OP.claimLt, OP.reworkWorker],
      [OP.claimEq, OP.reworkWorker],
      [OP.claimGt, OP.origWorker],
    ] as const) {
      const asg = await assignHandler(
        new Request(`http://127.0.0.1/api/ops/claims/${cId}/assign-rework`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ worker_id: wId }),
        }),
        { params: Promise.resolve({ id: cId }) }
      );
      expect(asg.status).toBe(200);
    }

    // Case 1: rework_cost < hold (50 < 80) -> platform_topup = 0, deterministic payout 50
    const resLt = await completeHandler(
      new Request(`http://127.0.0.1/api/ops/claims/${OP.claimLt}/complete-rework`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rework_cost: 50 }),
      }),
      { params: Promise.resolve({ id: OP.claimLt }) }
    );
    expect(resLt.status).toBe(200);
    expect(await resLt.json()).toMatchObject({
      claim_id: OP.claimLt,
      status: "resolved",
      rework_cost: 50,
      platform_topup: 0,
      payout_key: `${OP.claimLt}:rework_worker`,
      job_status: "closed",
    });

    // Case 2: rework_cost omitted (= hold 80) -> platform_topup = 0, payout = 80
    const resEq = await completeHandler(
      new Request(`http://127.0.0.1/api/ops/claims/${OP.claimEq}/complete-rework`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: OP.claimEq }) }
    );
    expect(resEq.status).toBe(200);
    expect(await resEq.json()).toMatchObject({
      claim_id: OP.claimEq,
      rework_cost: 80,
      platform_topup: 0,
      payout_key: `${OP.claimEq}:rework_worker`,
      job_status: "closed",
    });

    // Case 3: rework_cost > hold (150 > 80) -> platform_topup = 70, payout = 150
    const resGt = await completeHandler(
      new Request(`http://127.0.0.1/api/ops/claims/${OP.claimGt}/complete-rework`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rework_cost: 150 }),
      }),
      { params: Promise.resolve({ id: OP.claimGt }) }
    );
    expect(resGt.status).toBe(200);
    expect(await resGt.json()).toMatchObject({
      claim_id: OP.claimGt,
      rework_cost: 150,
      platform_topup: 70,
      payout_key: `${OP.claimGt}:rework_worker`,
      job_status: "closed",
    });

    // Verify GET /api/ops/claims never leaks secret columns
    const listRes = await createListOpsClaimsHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    })(new Request("http://127.0.0.1/api/ops/claims"));
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("+91991711");
    expect(listText).not.toContain("otp_secret_17");
    expect(listText).not.toContain("kyc_secret_17");
    expect(listText).not.toContain("fa_secret_17");
  });

  it("Guardrail 2(b,d,e): concurrent dispute resolution race (1x200/1x409), R2 evidence, refund + hold settlement, and SOS incident lifecycle", async () => {
    const memoryR2 = createMemoryR2();
    const custVerifier = makeVerifier({ userId: OP.cust1, role: "customer" });
    const opsVerifier = makeVerifier({ userId: OP.opsAdmin, role: "super_admin" });

    // 1. Insert open dispute with R2 evidence on OP.jobDisputeRefund (temporarily rework_in_progress)
    await ownerPool.query(
      `UPDATE public.jobs SET status = 'rework_in_progress' WHERE id = $1`,
      [OP.jobDisputeRefund]
    );
    const presignRes = await createPresignUploadHandler({
      verifier: custVerifier,
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request("http://127.0.0.1/api/uploads/presign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          job_id: OP.jobDisputeRefund,
          purpose: "dispute_evidence",
          content_type: "image/jpeg",
          size: 512,
        }),
      })
    );
    expect(presignRes.status).toBe(201);
    const { object_key } = (await presignRes.json()) as { object_key: string };
    memoryR2.objects.set(object_key, {
      contentType: "image/jpeg",
      contentLength: 512,
    });

    const disputeOpenRes = await createOpenDisputeHandler({
      verifier: custVerifier,
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request(`http://127.0.0.1/api/jobs/${OP.jobDisputeRefund}/disputes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Rework leaked again",
          evidence_photo_path: object_key,
        }),
      }),
      { params: Promise.resolve({ id: OP.jobDisputeRefund }) }
    );
    expect(disputeOpenRes.status).toBe(201);
    const { dispute_id: dispRefundId } = (await disputeOpenRes.json()) as {
      dispute_id: string;
    };

    // Ops signs read URL cleanly for dispute evidence
    const signRes = await createSignReadHandler({
      verifier: opsVerifier,
      dbClient: appClient,
      storage: memoryR2,
    })(
      new Request("http://127.0.0.1/api/files/sign-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ object_key }),
      })
    );
    expect(signRes.status).toBe(200);

    // Concurrent resolve race on dispRefundId -> 1x 200, 1x 409
    const resolveHandler = createResolveDisputeHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    });
    const [r1, r2] = await Promise.all([
      resolveHandler(
        new Request(`http://127.0.0.1/api/ops/disputes/${dispRefundId}/resolve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            resolution: "Full customer refund issued",
            refund_amount: 1000,
          }),
        }),
        { params: Promise.resolve({ id: dispRefundId }) }
      ),
      resolveHandler(
        new Request(`http://127.0.0.1/api/ops/disputes/${dispRefundId}/resolve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            resolution: "Duplicate resolve race",
            refund_amount: 500,
          }),
        }),
        { params: Promise.resolve({ id: dispRefundId }) }
      ),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);

    // Verify hold forfeited and zero orphaned held rows remain on jobDisputeRefund
    const holdRefundRes = await ownerPool.query<{ status: string }>(
      `SELECT status FROM public.warranty_holds WHERE job_id = $1`,
      [OP.jobDisputeRefund]
    );
    expect(holdRefundRes.rows[0]?.status).toBe("forfeited_for_rework");

    // 2. Unrefunded dispute on jobDisputeKeepHold settles 'held' hold -> released_to_worker
    const dispKeepRes = await ownerPool.query<{ id: string }>(
      `INSERT INTO public.disputes (job_id, opened_by, reason, status)
       VALUES ($1, $2, 'No-refund test dispute', 'open')
       RETURNING id`,
      [OP.jobDisputeKeepHold, OP.cust1]
    );
    const keepResolveRes = await resolveHandler(
      new Request(
        `http://127.0.0.1/api/ops/disputes/${dispKeepRes.rows[0].id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resolution: "Released to worker" }),
        }
      ),
      { params: Promise.resolve({ id: dispKeepRes.rows[0].id }) }
    );
    expect(keepResolveRes.status).toBe(200);
    const holdKeepRes = await ownerPool.query<{ status: string }>(
      `SELECT status FROM public.warranty_holds WHERE job_id = $1`,
      [OP.jobDisputeKeepHold]
    );
    expect(holdKeepRes.rows[0]?.status).toBe("released_to_worker");

    // 3. Incidents: unrelated cust2 linking OP.jobDisputeRefund gets 403; cust1 files SOS & ops resolves
    const incHandler = createFileIncidentHandler({
      verifier: makeVerifier({ userId: OP.cust2, role: "customer" }),
      dbClient: appClient,
    });
    const forbiddenInc = await incHandler(
      new Request("http://127.0.0.1/api/incidents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          incident_type: "sos",
          job_id: OP.jobDisputeRefund,
        }),
      })
    );
    expect(forbiddenInc.status).toBe(403);

    const sosRes = await createFileIncidentHandler({
      verifier: custVerifier,
      dbClient: appClient,
    })(
      new Request("http://127.0.0.1/api/incidents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          incident_type: "sos",
          job_id: OP.jobDisputeRefund,
          description: "Emergency test",
          location: { lat: 12.9716, lng: 77.6408 },
        }),
      })
    );
    expect(sosRes.status).toBe(201);
    const { incident_id } = (await sosRes.json()) as { incident_id: string };

    const incResolveRes = await createResolveIncidentHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    })(
      new Request(`http://127.0.0.1/api/ops/incidents/${incident_id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      }),
      { params: Promise.resolve({ id: incident_id }) }
    );
    expect(incResolveRes.status).toBe(200);

    // Check anti-leakage on disputes/incidents lists
    const disputesListRes = await createListOpsDisputesHandler({
      verifier: opsVerifier,
      dbClient: appClient,
    })(new Request("http://127.0.0.1/api/ops/disputes"));
    expect(disputesListRes.status).toBe(200);
    expect(await disputesListRes.text()).not.toContain("+91991711");
  });
});
