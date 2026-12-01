import { describe, expect, it, vi } from "vitest";
import { mapApiError } from "@/lib/api/errors";
import { submitRatingBodySchema } from "@/lib/api/handlers/ratings";
import {
  createListJobMessagesHandler,
  createPostJobMessageHandler,
  decodeMessageCursor,
  encodeMessageCursor,
  parseListMessagesQuery,
  postJobMessageBodySchema,
} from "@/lib/api/handlers/messages";
import { POST as prodSubmitRatingPOST } from "@/app/api/jobs/[id]/ratings/route";
import {
  GET as prodListMessagesGET,
  POST as prodPostMessagePOST,
} from "@/app/api/jobs/[id]/messages/route";
import type { StorageGateway } from "@/lib/storage";
import type { DbClient } from "@/lib/db";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const MSG_ID = "33333333-3333-4333-8333-333333333333";

function makeStubStorage(headResult: {
  exists: boolean;
  contentType?: string;
  contentLength?: number;
}): StorageGateway {
  return {
    async presignPut() {
      return "https://example.invalid/put";
    },
    async presignGet() {
      return "https://example.invalid/get";
    },
    async headObject() {
      return headResult;
    },
    async deleteObject() {},
  };
}

describe("T16 Ratings & Messaging Unit Tests", () => {
  it("validates strict rating and message schemas", () => {
    expect(
      submitRatingBodySchema.parse({ score: 5, comment: "  Great job!  " })
    ).toEqual({
      score: 5,
      comment: "Great job!",
    });
    expect(submitRatingBodySchema.parse({ score: 1 })).toEqual({ score: 1 });

    expect(() => submitRatingBodySchema.parse({ score: 0 })).toThrow();
    expect(() => submitRatingBodySchema.parse({ score: 6 })).toThrow();
    expect(() => submitRatingBodySchema.parse({ score: 4.5 })).toThrow();
    expect(() =>
      submitRatingBodySchema.parse({ score: 5, worker_id: USER_ID })
    ).toThrow();
    expect(() =>
      submitRatingBodySchema.parse({ score: 5, comment: "x".repeat(1001) })
    ).toThrow();

    expect(
      postJobMessageBodySchema.parse({ body: "Hello", attachment_key: `jobs/${JOB_ID}/message_attachment/${MSG_ID}.jpg` })
    ).toBeDefined();
    expect(() =>
      postJobMessageBodySchema.parse({ body: "Hi", sender_id: USER_ID })
    ).toThrow();
  });

  it("roundtrips microsecond cursor and rejects malformed query params", () => {
    const token = encodeMessageCursor({
      created_at: "2026-12-01T15:10:00.123456Z",
      id: MSG_ID,
    });
    expect(decodeMessageCursor(token)).toEqual({
      created_at: "2026-12-01T15:10:00.123456Z",
      id: MSG_ID,
    });

    const parsedCursor = parseListMessagesQuery(
      `http://127.0.0.1/api/jobs/${JOB_ID}/messages?cursor=${encodeURIComponent(token)}&limit=25`
    );
    expect(parsedCursor.limit).toBe(25);
    expect(parsedCursor.cursor?.created_at).toBe("2026-12-01T15:10:00.123456Z");

    const parsedPair = parseListMessagesQuery(
      `http://127.0.0.1/api/jobs/${JOB_ID}/messages?after_created_at=2026-12-01T15:10:00.123456Z&after_id=${MSG_ID}`
    );
    expect(parsedPair.cursor?.id).toBe(MSG_ID);

    expect(() =>
      parseListMessagesQuery(
        `http://127.0.0.1/api/jobs/${JOB_ID}/messages?after_created_at=2026-12-01T15:10:00.123456Z`
      )
    ).toThrow();
    expect(() =>
      parseListMessagesQuery(
        `http://127.0.0.1/api/jobs/${JOB_ID}/messages?cursor=${encodeURIComponent(token)}&after_id=${MSG_ID}`
      )
    ).toThrow();
    expect(() =>
      parseListMessagesQuery(
        `http://127.0.0.1/api/jobs/${JOB_ID}/messages?cursor=not-valid-json`
      )
    ).toThrow();
    expect(() =>
      parseListMessagesQuery(
        `http://127.0.0.1/api/jobs/${JOB_ID}/messages?limit=101`
      )
    ).toThrow();
    expect(() =>
      parseListMessagesQuery(
        `http://127.0.0.1/api/jobs/${JOB_ID}/messages?extra=1`
      )
    ).toThrow();
  });

  it("maps T16 Postgres P0001 errors onto documented HTTP statuses", () => {
    expect(
      mapApiError({ code: "P0001", message: "already_rated: job rated" })
    ).toMatchObject({ status: 409, code: "conflict" });

    expect(
      mapApiError({
        code: "P0001",
        message: "job_not_payable_complete: must be paid",
      })
    ).toMatchObject({ status: 422, code: "rule_violation" });

    expect(
      mapApiError({ code: "P0001", message: "channel_closed: closed" })
    ).toMatchObject({ status: 422, code: "rule_violation" });

    expect(
      mapApiError({ code: "P0001", message: "channel_not_ready: unassigned" })
    ).toMatchObject({ status: 422, code: "rule_violation" });

    expect(
      mapApiError({ code: "P0001", message: "message_empty: required" })
    ).toMatchObject({ status: 422, code: "rule_violation" });
  });

  it("fails closed with 401 across unauthenticated production handlers", async () => {
    const ctx = { params: Promise.resolve({ id: JOB_ID }) };

    const r1 = await prodSubmitRatingPOST(
      new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/ratings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: 5 }),
      }),
      ctx
    );
    expect(r1.status).toBe(401);

    const r2 = await prodListMessagesGET(
      new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/messages`),
      ctx
    );
    expect(r2.status).toBe(401);

    const r3 = await prodPostMessagePOST(
      new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "hi" }),
      }),
      ctx
    );
    expect(r3.status).toBe(401);
  });

  it("denies society_admin (403) and runs R2 HEAD check before touching Postgres on message attachments", async () => {
    const ctx = { params: Promise.resolve({ id: JOB_ID }) };
    const adminVerifier = {
      async verifySession() {
        return { userId: USER_ID, role: "society_admin" };
      },
    };
    const custVerifier = {
      async verifySession() {
        return { userId: USER_ID, role: "customer" };
      },
    };

    const getRes = await createListJobMessagesHandler({
      verifier: adminVerifier,
    })(new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/messages`), ctx);
    expect(getRes.status).toBe(403);

    const postAdminRes = await createPostJobMessageHandler({
      verifier: adminVerifier,
      storage: makeStubStorage({ exists: true }),
    })(
      new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "Admin snooping" }),
      }),
      ctx
    );
    expect(postAdminRes.status).toBe(403);

    // Mock dbClient that fails if touched before pre-tx validation/HEAD
    const connectSpy = vi.fn(() => {
      throw new Error("DB transaction must not be opened before HEAD verification!");
    });
    const fakeDb = {
      getExecutor: vi.fn(),
      transaction: connectSpy,
    } as unknown as DbClient;

    // Empty body & no attachment -> 422 before DB
    const emptyRes = await createPostJobMessageHandler({
      verifier: custVerifier,
      dbClient: fakeDb,
      storage: makeStubStorage({ exists: true }),
    })(
      new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: "   " }),
      }),
      ctx
    );
    expect(emptyRes.status).toBe(422);
    expect(connectSpy).not.toHaveBeenCalled();

    // Missing R2 object -> 422 before opening DB txn
    const missingObjRes = await createPostJobMessageHandler({
      verifier: custVerifier,
      dbClient: fakeDb,
      storage: makeStubStorage({ exists: false }),
    })(
      new Request(`http://127.0.0.1/api/jobs/${JOB_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attachment_key: `jobs/${JOB_ID}/message_attachment/${MSG_ID}.jpg`,
        }),
      }),
      ctx
    );
    expect(missingObjRes.status).toBe(422);
    expect(connectSpy).not.toHaveBeenCalled();
  });
});
