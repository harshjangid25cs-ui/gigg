import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { TERMINAL_JOB_STATUSES } from "@/lib/config";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  createPgRateLimiter,
  enforceRateLimit,
  type RateLimiter,
} from "@/lib/api/rate-limit";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";
import {
  CANONICAL_OBJECT_KEY_REGEX,
  createR2StorageGateway,
  parseCanonicalObjectKey,
  verifyUploadedObject,
  type StorageGateway,
} from "@/lib/storage";
import type { DB, JobStatus } from "@/types/database";

export type MessageHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  storage?: StorageGateway;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: RateLimiter;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

const TERMINAL_STATUS_SET = new Set<JobStatus>(TERMINAL_JOB_STATUSES);

const ISO_CURSOR_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

const cursorPayloadSchema = z.strictObject({
  created_at: z.string().regex(ISO_CURSOR_REGEX),
  id: z.uuid(),
});

export type MessageCursorPayload = z.infer<typeof cursorPayloadSchema>;

export const postJobMessageBodySchema = z.strictObject({
  body: z.string().max(2000).optional(),
  attachment_key: z.string().trim().min(1).optional(),
});

export type PostJobMessageBody = z.infer<typeof postJobMessageBodySchema>;

export type JobMessageDto = {
  id: string;
  job_id: string;
  sender_id: string;
  sender_name: string;
  body: string | null;
  attachment_path: string | null;
  created_at: string;
};

export type MessageThreadSummaryDto = {
  job_id: string;
  box_code: string;
  service: string;
  status: JobStatus | "rework_in_progress";
  channel_closed_at: string | null;
  can_send: boolean;
  counterparty_name: string | null;
  role_in_job: "customer" | "worker" | "rework_worker";
  last_message_preview: string | null;
  last_message_at: string | null;
};

const ALLOWED_LIST_QUERY_KEYS = new Set([
  "cursor",
  "after_created_at",
  "after_id",
  "limit",
]);

export function encodeMessageCursor(payload: MessageCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeMessageCursor(rawCursor: string): MessageCursorPayload {
  let decoded: unknown;
  try {
    const jsonStr = Buffer.from(rawCursor, "base64url").toString("utf8");
    decoded = JSON.parse(jsonStr);
  } catch {
    throw new HttpApiError(400, "validation_failed", "Malformed message cursor");
  }

  const parsed = cursorPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new HttpApiError(400, "validation_failed", "Invalid message cursor payload");
  }
  return parsed.data;
}

export function parseListMessagesQuery(urlStr: string): {
  cursor: MessageCursorPayload | null;
  rawCursor: string | null;
  limit: number;
} {
  const url = new URL(urlStr);
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_LIST_QUERY_KEYS.has(key)) {
      throw new HttpApiError(
        400,
        "validation_failed",
        `Unsupported query parameter: ${key}`
      );
    }
  }

  const rawCursorParam = url.searchParams.get("cursor");
  const afterCreatedAt = url.searchParams.get("after_created_at");
  const afterId = url.searchParams.get("after_id");
  const rawLimit = url.searchParams.get("limit");

  if (rawCursorParam && (afterCreatedAt || afterId)) {
    throw new HttpApiError(
      400,
      "validation_failed",
      "Specify either cursor or after_created_at/after_id, not both"
    );
  }

  if ((afterCreatedAt && !afterId) || (!afterCreatedAt && afterId)) {
    throw new HttpApiError(
      400,
      "validation_failed",
      "after_created_at and after_id must both be provided together"
    );
  }

  let cursor: MessageCursorPayload | null = null;
  let normalizedCursorToken: string | null = null;

  if (rawCursorParam) {
    cursor = decodeMessageCursor(rawCursorParam);
    normalizedCursorToken = rawCursorParam;
  } else if (afterCreatedAt && afterId) {
    const parsed = cursorPayloadSchema.safeParse({
      created_at: afterCreatedAt,
      id: afterId,
    });
    if (!parsed.success) {
      throw new HttpApiError(
        400,
        "validation_failed",
        "Invalid after_created_at or after_id cursor parameter"
      );
    }
    cursor = parsed.data;
    normalizedCursorToken = encodeMessageCursor(parsed.data);
  }

  let limit = 50;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new HttpApiError(400, "validation_failed", "limit must be an integer");
    }
    const num = Number(rawLimit);
    if (!Number.isInteger(num) || num < 1 || num > 100) {
      throw new HttpApiError(
        400,
        "validation_failed",
        "limit must be between 1 and 100"
      );
    }
    limit = num;
  }

  return { cursor, rawCursor: normalizedCursorToken, limit };
}

type RawMessageRow = {
  id: string;
  job_id: string;
  sender_id: string;
  sender_name: string | null;
  body: string | null;
  attachment_path: string | null;
  created_at_iso: string;
};

/**
 * Shared RLS-safe query fetching job channel metadata + messages with microsecond (created_at, id) keyset.
 */
export async function fetchJobMessagesForActor(
  trx: Transaction<DB>,
  actor: ActorContext,
  jobId: string,
  options: {
    cursor?: MessageCursorPayload | null;
    rawCursor?: string | null;
    limit?: number;
  } = {}
): Promise<{
  job_id: string;
  box_code: string | null;
  channel_closed_at: string | null;
  can_send: boolean;
  messages: JobMessageDto[];
  next_cursor: string | null;
  has_more: boolean;
} | null> {
  const limit = options.limit ?? 50;
  const job = await trx
    .selectFrom("jobs")
    .select([
      "id",
      "box_code",
      "customer_id",
      "worker_id",
      "status",
      "channel_closed_at",
    ])
    .where("id", "=", jobId)
    .executeTakeFirst();

  let boxCode: string | null = null;
  let channelClosedAtIso: string | null = null;
  let canSend = false;

  if (job) {
    let isReworkWorker = false;
    let reworkClaimApproved = false;
    if (actor.role === "worker" && job.worker_id !== actor.userId) {
      const claim = await trx
        .selectFrom("warranty_claims")
        .select(["id", "status"])
        .where("job_id", "=", jobId)
        .where("rework_worker_id", "=", actor.userId)
        .executeTakeFirst();
      if (claim) {
        isReworkWorker = true;
        reworkClaimApproved = claim.status === "approved";
      }
    }

    const isParty =
      actor.role === "super_admin" ||
      (actor.role === "customer" && job.customer_id === actor.userId) ||
      (actor.role === "worker" &&
        (job.worker_id === actor.userId || isReworkWorker));

    if (!isParty) {
      return null;
    }

    boxCode = job.box_code;
    channelClosedAtIso = job.channel_closed_at
      ? job.channel_closed_at instanceof Date
        ? job.channel_closed_at.toISOString()
        : String(job.channel_closed_at)
      : null;

    canSend =
      actor.role !== "super_admin" &&
      job.channel_closed_at === null &&
      !TERMINAL_STATUS_SET.has(job.status) &&
      (job.worker_id !== null || reworkClaimApproved);
  } else if (actor.role === "worker") {
    // Rework workers cannot see `jobs` rows directly (jobs RLS is worker_id-scoped);
    // authorize cleanly via warranty_claims RLS.
    const claim = await trx
      .selectFrom("warranty_claims")
      .select(["id", "status", "resolved_at"])
      .where("job_id", "=", jobId)
      .where("rework_worker_id", "=", actor.userId)
      .executeTakeFirst();

    if (!claim) {
      return null;
    }

    channelClosedAtIso =
      claim.status !== "approved" && claim.resolved_at
        ? claim.resolved_at instanceof Date
          ? claim.resolved_at.toISOString()
          : String(claim.resolved_at)
        : null;
    canSend = claim.status === "approved";
  } else {
    return null;
  }

  const cursorFilter = options.cursor
    ? sql`AND (jm.created_at, jm.id) > (${options.cursor.created_at}::timestamptz, ${options.cursor.id}::uuid)`
    : sql``;

  const rowsRes = await sql<RawMessageRow>`
    SELECT
      jm.id,
      jm.job_id,
      jm.sender_id,
      pp.full_name AS sender_name,
      jm.body,
      jm.attachment_path,
      pg_catalog.to_char(
        jm.created_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) AS created_at_iso
    FROM public.job_messages jm
    LEFT JOIN public.public_profiles pp ON pp.id = jm.sender_id
    WHERE jm.job_id = ${jobId}::uuid
      ${cursorFilter}
    ORDER BY jm.created_at ASC, jm.id ASC
    LIMIT ${limit + 1}
  `.execute(trx);

  const hasMore = rowsRes.rows.length > limit;
  const slice = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;

  const messages: JobMessageDto[] = slice.map((r) => ({
    id: r.id,
    job_id: r.job_id,
    sender_id: r.sender_id,
    sender_name: r.sender_name ?? "Participant",
    body: r.body ?? null,
    attachment_path: r.attachment_path ?? null,
    created_at: r.created_at_iso,
  }));

  const last = messages[messages.length - 1];
  const nextCursor = last
    ? encodeMessageCursor({ created_at: last.created_at, id: last.id })
    : (options.rawCursor ?? null);

  return {
    job_id: jobId,
    box_code: boxCode,
    channel_closed_at: channelClosedAtIso,
    can_send: canSend,
    messages,
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

/**
 * Fetches all messaging-eligible job threads for `/messages` SSR inbox.
 * Reads strictly under RLS (`jobs`, `warranty_claims`, `job_messages`, `public_profiles`).
 */
export async function fetchMessagesInboxForActor(
  trx: Transaction<DB>,
  actor: ActorContext
): Promise<MessageThreadSummaryDto[]> {
  if (actor.role !== "customer" && actor.role !== "worker") {
    return [];
  }

  type InboxRow = {
    job_id: string;
    box_code: string;
    service_name: string;
    status: JobStatus;
    channel_closed_at: Date | string | null;
    worker_id: string | null;
    counterparty_name: string | null;
    last_body: string | null;
    last_attachment_path: string | null;
    last_created_at: Date | string | null;
  };

  const ownerFilter =
    actor.role === "customer"
      ? sql`j.customer_id = ${actor.userId}::uuid AND j.worker_id IS NOT NULL`
      : sql`j.worker_id = ${actor.userId}::uuid`;

  const directRes = await sql<InboxRow>`
    SELECT
      j.id AS job_id,
      j.box_code,
      s.name AS service_name,
      j.status,
      j.channel_closed_at,
      j.worker_id,
      pp.full_name AS counterparty_name,
      lm.body AS last_body,
      lm.attachment_path AS last_attachment_path,
      lm.created_at AS last_created_at
    FROM public.jobs j
    JOIN public.services s ON s.id = j.service_id
    LEFT JOIN public.public_profiles pp
      ON pp.id = CASE
        WHEN ${actor.role} = 'customer' THEN j.worker_id
        ELSE j.customer_id
      END
    LEFT JOIN LATERAL (
      SELECT jm.body, jm.attachment_path, jm.created_at
      FROM public.job_messages jm
      WHERE jm.job_id = j.id
      ORDER BY jm.created_at DESC, jm.id DESC
      LIMIT 1
    ) lm ON true
    WHERE ${ownerFilter}
    ORDER BY COALESCE(lm.created_at, j.created_at) DESC
  `.execute(trx);

  const threads: MessageThreadSummaryDto[] = directRes.rows.map((r) => {
    const closedIso = r.channel_closed_at
      ? r.channel_closed_at instanceof Date
        ? r.channel_closed_at.toISOString()
        : String(r.channel_closed_at)
      : null;

    return {
      job_id: r.job_id,
      box_code: r.box_code,
      service: r.service_name,
      status: r.status,
      channel_closed_at: closedIso,
      can_send:
        closedIso === null &&
        !TERMINAL_STATUS_SET.has(r.status) &&
        r.worker_id !== null,
      counterparty_name: r.counterparty_name ?? null,
      role_in_job: actor.role === "customer" ? "customer" : "worker",
      last_message_preview: r.last_body
        ? r.last_body
        : r.last_attachment_path
          ? "[Photo attachment]"
          : null,
      last_message_at: r.last_created_at
        ? r.last_created_at instanceof Date
          ? r.last_created_at.toISOString()
          : String(r.last_created_at)
        : null,
    };
  });

  if (actor.role === "worker") {
    type ReworkInboxRow = {
      job_id: string;
      box_code: string | null;
      service_name: string | null;
      claim_status: string;
      resolved_at: Date | string | null;
      created_at: Date | string;
      last_body: string | null;
      last_attachment_path: string | null;
      last_created_at: Date | string | null;
    };

    const reworkRes = await sql<ReworkInboxRow>`
      SELECT
        wc.job_id,
        j.box_code,
        s.name AS service_name,
        wc.status AS claim_status,
        wc.resolved_at,
        wc.created_at,
        lm.body AS last_body,
        lm.attachment_path AS last_attachment_path,
        lm.created_at AS last_created_at
      FROM public.warranty_claims wc
      LEFT JOIN public.jobs j ON j.id = wc.job_id
      LEFT JOIN public.services s ON s.id = j.service_id
      LEFT JOIN LATERAL (
        SELECT jm.body, jm.attachment_path, jm.created_at
        FROM public.job_messages jm
        WHERE jm.job_id = wc.job_id
        ORDER BY jm.created_at DESC, jm.id DESC
        LIMIT 1
      ) lm ON true
      WHERE wc.rework_worker_id = ${actor.userId}::uuid
      ORDER BY COALESCE(lm.created_at, wc.created_at) DESC
    `.execute(trx);

    const seen = new Set(threads.map((t) => t.job_id));
    for (const rw of reworkRes.rows) {
      if (seen.has(rw.job_id)) continue;
      const isApproved = rw.claim_status === "approved";
      const closedIso =
        !isApproved && rw.resolved_at
          ? rw.resolved_at instanceof Date
            ? rw.resolved_at.toISOString()
            : String(rw.resolved_at)
          : null;

      threads.push({
        job_id: rw.job_id,
        box_code: rw.box_code ?? `REWORK-${rw.job_id.slice(0, 6).toUpperCase()}`,
        service: rw.service_name ?? "Warranty Rework",
        status: isApproved ? "rework_in_progress" : "closed",
        channel_closed_at: closedIso,
        can_send: isApproved,
        counterparty_name: "Customer",
        role_in_job: "rework_worker",
        last_message_preview: rw.last_body
          ? rw.last_body
          : rw.last_attachment_path
            ? "[Photo attachment]"
            : null,
        last_message_at: rw.last_created_at
          ? rw.last_created_at instanceof Date
            ? rw.last_created_at.toISOString()
            : String(rw.last_created_at)
          : null,
      });
    }
  }

  return threads;
}

/**
 * Factory for `GET /api/jobs/[id]/messages`.
 * - Denies `society_admin` (`403`) and non-parties (`403`).
 * - Supports customer, assigned worker, rework worker, and ops (`super_admin`), including read-only
 *   history after `channel_closed_at`.
 * - Keyset paginates deterministically via `(created_at, id)`.
 */
export function createListJobMessagesHandler(deps: MessageHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (
        actor.role !== "customer" &&
        actor.role !== "worker" &&
        actor.role !== "super_admin"
      ) {
        throw new HttpApiError(
          403,
          "forbidden",
          "You are not authorized to read job messages"
        );
      }

      const { cursor, rawCursor, limit } = parseListMessagesQuery(request.url);

      const data = await withActor(
        actor,
        async (trx) =>
          fetchJobMessagesForActor(trx, actor, jobId, {
            cursor,
            rawCursor,
            limit,
          }),
        deps.dbClient
      );

      if (!data) {
        throw new HttpApiError(
          actor.role === "super_admin" ? 404 : 403,
          actor.role === "super_admin" ? "not_found" : "forbidden",
          actor.role === "super_admin"
            ? "Requested job was not found"
            : "Caller is not a party to this job"
        );
      }

      return NextResponse.json(data, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/jobs/[id]/messages`.
 * - Allows customer, assigned worker, and approved rework worker; strictly denies `society_admin` / ops (`403`).
 * - Maps `attachment_key` -> `job_messages.attachment_path` and validates + HEAD-verifies against R2
 *   BEFORE opening any DB transaction (Guardrail 2).
 * - Rejects empty messages (`422`), unassigned jobs (`422`), and closed/terminal channels (`422`).
 */
export function createPostJobMessageHandler(deps: MessageHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const storage = deps.storage ?? createR2StorageGateway(deps.envSource);

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "customer" && actor.role !== "worker") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only customers and workers can post job messages"
        );
      }

      const body = await parseStrictJsonBody(postJobMessageBodySchema, request);
      const trimmedBody =
        body.body !== undefined && body.body.trim().length > 0
          ? body.body.trim()
          : null;
      const attachmentKey = body.attachment_key ?? null;

      if (trimmedBody !== null && trimmedBody.length > 2000) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Message body must not exceed 2000 characters"
        );
      }

      if (trimmedBody === null && attachmentKey === null) {
        throw new HttpApiError(
          422,
          "rule_violation",
          "Either body or attachment_key is required"
        );
      }

      // Guardrail 2: Verify R2 attachment object via HEAD BEFORE opening Postgres txn
      if (attachmentKey !== null) {
        if (!CANONICAL_OBJECT_KEY_REGEX.test(attachmentKey)) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "attachment_key must match jobs/{job_id}/message_attachment/{uuid}.{ext}"
          );
        }
        const parsedKey = parseCanonicalObjectKey(attachmentKey);
        if (
          !parsedKey ||
          parsedKey.jobId !== jobId ||
          parsedKey.purpose !== "message_attachment"
        ) {
          throw new HttpApiError(
            422,
            "rule_violation",
            "attachment_key must belong to this job with purpose message_attachment"
          );
        }

        await verifyUploadedObject({
          objectKey: attachmentKey,
          expectedJobId: jobId,
          expectedPurpose: "message_attachment",
          storage,
        });
      }

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, deps.envSource);
      await enforceRateLimit(limiter, [
        {
          bucket: `job-messages:user:${actor.userId}:${jobId}`,
          limit: 60,
          windowSeconds: 300,
        },
      ]);

      const created = await withActor(
        actor,
        async (trx) => {
          const msgRes = await sql<RawMessageRow>`
            SELECT
              m.id,
              m.job_id,
              m.sender_id,
              (
                SELECT pp.full_name
                FROM public.public_profiles pp
                WHERE pp.id = m.sender_id
                LIMIT 1
              ) AS sender_name,
              m.body,
              m.attachment_path,
              pg_catalog.to_char(
                m.created_at AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
              ) AS created_at_iso
            FROM public.post_job_message(
              ${jobId}::uuid,
              ${trimmedBody}::text,
              ${attachmentKey}::text
            ) m
          `.execute(trx);

          const inserted = msgRes.rows[0];
          if (!inserted) {
            throw new Error("post_job_message returned no row");
          }
          return inserted;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          id: created.id,
          job_id: created.job_id,
          sender_id: created.sender_id,
          sender_name: created.sender_name ?? "You",
          body: created.body ?? null,
          attachment_path: created.attachment_path ?? null,
          created_at: created.created_at_iso,
        },
        {
          status: 201,
          headers: {
            "Cache-Control": "no-store",
          },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}
