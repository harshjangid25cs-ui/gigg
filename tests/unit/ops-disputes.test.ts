import { describe, expect, it, vi } from "vitest";
import { mapApiError } from "@/lib/api/errors";
import type { DbClient } from "@/lib/db";
import type { StorageGateway } from "@/lib/storage";
import {
  createOpenDisputeHandler,
  openDisputeBodySchema,
} from "@/lib/api/handlers/disputes";
import { fileIncidentBodySchema } from "@/lib/api/handlers/incidents";
import {
  assignReworkBodySchema,
  completeReworkBodySchema,
  createAssignReworkHandler,
  createCompleteReworkHandler,
  createDecideClaimHandler,
  createListOpsClaimsHandler,
  createListOpsDisputesHandler,
  createListOpsIncidentsHandler,
  createResolveDisputeHandler,
  createResolveIncidentHandler,
  decideClaimBodySchema,
  resolveDisputeBodySchema,
  resolveIncidentBodySchema,
} from "@/lib/api/handlers/ops";
import { POST as prodOpenDisputePOST } from "@/app/api/jobs/[id]/disputes/route";
import { POST as prodFileIncidentPOST } from "@/app/api/incidents/route";
import { GET as prodOpsClaimsGET } from "@/app/api/ops/claims/route";
import { POST as prodOpsClaimDecisionPOST } from "@/app/api/ops/claims/[id]/decision/route";
import { POST as prodOpsClaimAssignPOST } from "@/app/api/ops/claims/[id]/assign-rework/route";
import { POST as prodOpsClaimCompletePOST } from "@/app/api/ops/claims/[id]/complete-rework/route";
import { GET as prodOpsDisputesGET } from "@/app/api/ops/disputes/route";
import { POST as prodOpsDisputeResolvePOST } from "@/app/api/ops/disputes/[id]/resolve/route";
import { GET as prodOpsIncidentsGET } from "@/app/api/ops/incidents/route";
import { POST as prodOpsIncidentResolvePOST } from "@/app/api/ops/incidents/[id]/resolve/route";

const ID_1 = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";

function makeStubStorage(exists: boolean): StorageGateway {
  return {
    async presignPut() {
      return "https://example.invalid/put";
    },
    async presignGet() {
      return "https://example.invalid/get";
    },
    async headObject() {
      return exists
        ? { exists: true, contentType: "image/jpeg", contentLength: 1024 }
        : { exists: false };
    },
    async deleteObject() {},
  };
}

describe("T17 Disputes, Incidents & Ops Console Unit Tests", () => {
  it("validates strict Zod schemas and rejects unknown or malformed fields", () => {
    expect(decideClaimBodySchema.parse({ decision: "approve" })).toEqual({
      decision: "approve",
    });
    expect(() =>
      decideClaimBodySchema.parse({ decision: "rework" })
    ).toThrow();
    expect(() =>
      decideClaimBodySchema.parse({ decision: "reject", amount: 50 })
    ).toThrow();

    expect(assignReworkBodySchema.parse({ worker_id: ID_1 })).toEqual({
      worker_id: ID_1,
    });
    expect(() =>
      assignReworkBodySchema.parse({ worker_id: "not-a-uuid" })
    ).toThrow();

    expect(completeReworkBodySchema.parse({ rework_cost: 75.5 })).toEqual({
      rework_cost: 75.5,
    });
    expect(() =>
      completeReworkBodySchema.parse({ rework_cost: -10 })
    ).toThrow();

    expect(
      resolveDisputeBodySchema.parse({
        resolution: "Partial refund approved",
        refund_amount: 120.5,
      })
    ).toBeDefined();
    expect(() =>
      resolveDisputeBodySchema.parse({ resolution: "   " })
    ).toThrow();

    expect(
      resolveIncidentBodySchema.parse({ status: "resolved" })
    ).toBeDefined();
    expect(() =>
      resolveIncidentBodySchema.parse({ status: "open" })
    ).toThrow();

    expect(
      openDisputeBodySchema.parse({
        reason: "Work incomplete",
        evidence_paths: [`jobs/${ID_1}/dispute_evidence/${ID_2}.jpg`],
      })
    ).toBeDefined();
    expect(() =>
      openDisputeBodySchema.parse({
        reason: "Both keys",
        evidence_paths: [`jobs/${ID_1}/dispute_evidence/${ID_2}.jpg`],
        evidence_photo_path: `jobs/${ID_1}/dispute_evidence/${ID_2}.jpg`,
      })
    ).toThrow();

    expect(
      fileIncidentBodySchema.parse({
        incident_type: "sos",
        job_id: ID_1,
        description: "Urgent assistance",
        location: { lat: 12.9716, lng: 77.6408 },
      })
    ).toBeDefined();
    expect(() =>
      fileIncidentBodySchema.parse({
        incident_type: "sos",
        location: { lat: 95, lng: 77 },
      })
    ).toThrow();
  });

  it("maps T17 Postgres P0001 errors onto documented HTTP codes", () => {
    expect(
      mapApiError({ code: "P0001", message: "already_decided: done" })
    ).toMatchObject({ status: 409, code: "conflict" });
    expect(
      mapApiError({ code: "P0001", message: "already_resolved: done" })
    ).toMatchObject({ status: 409, code: "conflict" });
    expect(
      mapApiError({ code: "P0001", message: "worker_not_eligible: missing skill" })
    ).toMatchObject({ status: 422, code: "rule_violation" });
    expect(
      mapApiError({ code: "P0001", message: "refund_not_allowed: exceeds total" })
    ).toMatchObject({ status: 422, code: "rule_violation" });
    expect(
      mapApiError({ code: "P0001", message: "invalid_rework_cost: invalid" })
    ).toMatchObject({ status: 422, code: "rule_violation" });
    expect(
      mapApiError({ code: "P0001", message: `claim not found: ${ID_1}` })
    ).toMatchObject({ status: 404, code: "not_found" });
    expect(
      mapApiError({ code: "P0001", message: `dispute not found: ${ID_1}` })
    ).toMatchObject({ status: 404, code: "not_found" });
  });

  it("fails closed 401 across all 10 unauthenticated T17 production route exports", async () => {
    const ctx = { params: Promise.resolve({ id: ID_1 }) };
    const reqJson = (url: string, body: unknown) =>
      new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    expect(
      (
        await prodOpenDisputePOST(
          reqJson(`http://127.0.0.1/api/jobs/${ID_1}/disputes`, {
            reason: "test",
          }),
          ctx
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodFileIncidentPOST(
          reqJson(`http://127.0.0.1/api/incidents`, { incident_type: "sos" })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsClaimsGET(
          new Request("http://127.0.0.1/api/ops/claims")
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsClaimDecisionPOST(
          reqJson(`http://127.0.0.1/api/ops/claims/${ID_1}/decision`, {
            decision: "approve",
          }),
          ctx
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsClaimAssignPOST(
          reqJson(`http://127.0.0.1/api/ops/claims/${ID_1}/assign-rework`, {
            worker_id: ID_2,
          }),
          ctx
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsClaimCompletePOST(
          reqJson(`http://127.0.0.1/api/ops/claims/${ID_1}/complete-rework`, {}),
          ctx
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsDisputesGET(
          new Request("http://127.0.0.1/api/ops/disputes")
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsDisputeResolvePOST(
          reqJson(`http://127.0.0.1/api/ops/disputes/${ID_1}/resolve`, {
            resolution: "closed",
          }),
          ctx
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsIncidentsGET(
          new Request("http://127.0.0.1/api/ops/incidents")
        )
      ).status
    ).toBe(401);
    expect(
      (
        await prodOpsIncidentResolvePOST(
          reqJson(`http://127.0.0.1/api/ops/incidents/${ID_1}/resolve`, {
            status: "resolved",
          }),
          ctx
        )
      ).status
    ).toBe(401);
  });

  it("denies non-super_admin roles (403) and runs R2 HEAD before Postgres on POST /jobs/[id]/disputes", async () => {
    const ctx = { params: Promise.resolve({ id: ID_1 }) };

    for (const role of ["customer", "worker", "society_admin"] as const) {
      const verifier = {
        async verifySession() {
          return { userId: ID_1, role };
        },
      };
      expect(
        (
          await createListOpsClaimsHandler({ verifier })(
            new Request("http://127.0.0.1/api/ops/claims")
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createDecideClaimHandler({ verifier })(
            new Request(`http://127.0.0.1/api/ops/claims/${ID_1}/decision`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ decision: "approve" }),
            }),
            ctx
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createAssignReworkHandler({ verifier })(
            new Request(`http://127.0.0.1/api/ops/claims/${ID_1}/assign-rework`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ worker_id: ID_2 }),
            }),
            ctx
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createCompleteReworkHandler({ verifier })(
            new Request(
              `http://127.0.0.1/api/ops/claims/${ID_1}/complete-rework`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({}),
              }
            ),
            ctx
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createListOpsDisputesHandler({ verifier })(
            new Request("http://127.0.0.1/api/ops/disputes")
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createResolveDisputeHandler({ verifier })(
            new Request(`http://127.0.0.1/api/ops/disputes/${ID_1}/resolve`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ resolution: "ok" }),
            }),
            ctx
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createListOpsIncidentsHandler({ verifier })(
            new Request("http://127.0.0.1/api/ops/incidents")
          )
        ).status
      ).toBe(403);
      expect(
        (
          await createResolveIncidentHandler({ verifier })(
            new Request(`http://127.0.0.1/api/ops/incidents/${ID_1}/resolve`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: "resolved" }),
            }),
            ctx
          )
        ).status
      ).toBe(403);
    }

    // Pre-DB R2 HEAD check fails 422 without opening Postgres txn
    const txSpy = vi.fn(() => {
      throw new Error("DB must not be opened before HEAD verification!");
    });
    const fakeDb = {
      getExecutor: vi.fn(),
      transaction: txSpy,
    } as unknown as DbClient;

    const missingEvidenceRes = await createOpenDisputeHandler({
      verifier: {
        async verifySession() {
          return { userId: ID_1, role: "customer" };
        },
      },
      dbClient: fakeDb,
      storage: makeStubStorage(false),
    })(
      new Request(`http://127.0.0.1/api/jobs/${ID_1}/disputes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Broken fixture",
          evidence_photo_path: `jobs/${ID_1}/dispute_evidence/${ID_2}.jpg`,
        }),
      }),
      ctx
    );
    expect(missingEvidenceRes.status).toBe(422);
    expect(txSpy).not.toHaveBeenCalled();
  });
});
