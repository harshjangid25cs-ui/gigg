import { describe, expect, it, vi } from "vitest";
import { mapApiError } from "@/lib/api/errors";
import {
  createFileWarrantyClaimHandler,
  fileWarrantyClaimBodySchema,
} from "@/lib/api/handlers/warranty";
import type { AuthSessionVerifier } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import type { StorageGateway } from "@/lib/storage";
import { POST as prodWarrantyClaimPOST } from "@/app/api/jobs/[id]/warranty-claims/route";

const CUST_ID = "11111111-1111-4111-8111-111111111111";
const WORKER_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_JOB_ID = "44444444-4444-4444-8444-444444444444";
const FILE_ID = "55555555-5555-4555-8555-555555555555";

function makeVerifier(session: { userId: string; role: string } | null): AuthSessionVerifier {
  return {
    async verifySession() {
      return session;
    },
  };
}

function makeUnusedDbSpy() {
  const txExecute = vi.fn(async () => {
    throw new Error("DB must not be touched when validation/R2 check fails");
  });
  const dbClient = {
    db: {
      transaction: () => ({ execute: txExecute }),
    },
  } as unknown as DbClient;
  return { dbClient, txExecute };
}

function makeFakeStorage(
  entries: Map<string, { contentType?: string; contentLength?: number }> = new Map()
): { storage: StorageGateway; deleted: string[] } {
  const deleted: string[] = [];
  const storage: StorageGateway = {
    async presignPut({ objectKey }) {
      return `https://mock-r2.local/${objectKey}`;
    },
    async presignGet({ objectKey }) {
      return `https://mock-r2.local/${objectKey}?get=1`;
    },
    async headObject(objectKey) {
      const entry = entries.get(objectKey);
      if (!entry) return { exists: false };
      return {
        exists: true,
        contentType: entry.contentType,
        contentLength: entry.contentLength,
      };
    },
    async deleteObject(objectKey) {
      deleted.push(objectKey);
      entries.delete(objectKey);
    },
  };
  return { storage, deleted };
}

describe("T14 Warranty Claims Unit Tests", () => {
  it("validates strict warranty claim request schema and rejects unknown keys", () => {
    const validKey = `jobs/${JOB_ID}/claim_photo/${FILE_ID}.jpg`;
    expect(
      fileWarrantyClaimBodySchema.parse({
        reason: "Tap started leaking again",
        claim_photo_path: validKey,
      })
    ).toEqual({
      reason: "Tap started leaking again",
      claim_photo_path: validKey,
    });

    expect(() => fileWarrantyClaimBodySchema.parse({ reason: "   " })).toThrow();
    expect(() =>
      fileWarrantyClaimBodySchema.parse({
        reason: "Valid",
        status: "under_review",
      })
    ).toThrow();
  });

  it("maps hold_already_released, claim_already_exists, and warranty_window_expired to 409 conflict", () => {
    expect(
      mapApiError({ code: "P0001", message: "hold_already_released: warranty hold status is released_to_worker" })
    ).toMatchObject({ status: 409, code: "conflict" });

    expect(
      mapApiError({ code: "P0001", message: "claim_already_exists: a warranty claim already exists" })
    ).toMatchObject({ status: 409, code: "conflict" });

    expect(
      mapApiError({ code: "P0001", message: "warranty_window_expired: warranty window closed" })
    ).toMatchObject({ status: 409, code: "conflict" });

    expect(
      mapApiError({ code: "P0001", message: "rule_violation: warranty claim is only allowed once job is paid_initial" })
    ).toMatchObject({ status: 422, code: "rule_violation" });
  });

  it("Guardrail 2: validates claim_photo_path & executes verifyUploadedObject against R2 BEFORE opening DB transaction", async () => {
    const { dbClient, txExecute } = makeUnusedDbSpy();
    const entries = new Map<string, { contentType?: string; contentLength?: number }>();
    const badMimeKey = `jobs/${JOB_ID}/claim_photo/${FILE_ID}.jpg`;
    entries.set(badMimeKey, { contentType: "application/pdf", contentLength: 1024 });
    const { storage, deleted } = makeFakeStorage(entries);

    const handler = createFileWarrantyClaimHandler({
      verifier: makeVerifier({ userId: CUST_ID, role: "customer" }),
      dbClient,
      storage,
    });

    // Wrong purpose (`after_photo`) -> 422 before DB
    const wrongPurposeRes = await handler(
      new Request(`http://localhost/api/jobs/${JOB_ID}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Leaky joint",
          claim_photo_path: `jobs/${JOB_ID}/after_photo/${FILE_ID}.jpg`,
        }),
      }),
      { params: Promise.resolve({ id: JOB_ID }) }
    );
    expect(wrongPurposeRes.status).toBe(422);

    // Cross-job key -> 422 before DB
    const crossJobRes = await handler(
      new Request(`http://localhost/api/jobs/${JOB_ID}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Leaky joint",
          claim_photo_path: `jobs/${OTHER_JOB_ID}/claim_photo/${FILE_ID}.jpg`,
        }),
      }),
      { params: Promise.resolve({ id: JOB_ID }) }
    );
    expect(crossJobRes.status).toBe(422);

    // Non-existent R2 object -> 422 before DB
    const missingObjRes = await handler(
      new Request(`http://localhost/api/jobs/${JOB_ID}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Leaky joint",
          claim_photo_path: `jobs/${JOB_ID}/claim_photo/66666666-6666-4666-8666-666666666666.jpg`,
        }),
      }),
      { params: Promise.resolve({ id: JOB_ID }) }
    );
    expect(missingObjRes.status).toBe(422);

    // Disallowed ContentType in R2 -> 422 & deletes bad object before DB
    const badMimeRes = await handler(
      new Request(`http://localhost/api/jobs/${JOB_ID}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Leaky joint",
          claim_photo_path: badMimeKey,
        }),
      }),
      { params: Promise.resolve({ id: JOB_ID }) }
    );
    expect(badMimeRes.status).toBe(422);
    expect(deleted).toEqual([badMimeKey]);

    expect(txExecute).not.toHaveBeenCalled();
  });

  it("enforces fail-closed auth and rejects non-customer callers without touching R2 or DB", async () => {
    const unauthRes = await prodWarrantyClaimPOST(
      new Request(`http://localhost/api/jobs/${JOB_ID}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Tap broken" }),
      }),
      { params: Promise.resolve({ id: JOB_ID }) }
    );
    expect(unauthRes.status).toBe(401);

    const { dbClient, txExecute } = makeUnusedDbSpy();
    const { storage } = makeFakeStorage();
    const workerHandler = createFileWarrantyClaimHandler({
      verifier: makeVerifier({ userId: WORKER_ID, role: "worker" }),
      dbClient,
      storage,
    });

    const workerRes = await workerHandler(
      new Request(`http://localhost/api/jobs/${JOB_ID}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Worker cannot file claim" }),
      }),
      { params: Promise.resolve({ id: JOB_ID }) }
    );
    expect(workerRes.status).toBe(403);
    expect(txExecute).not.toHaveBeenCalled();
  });
});
