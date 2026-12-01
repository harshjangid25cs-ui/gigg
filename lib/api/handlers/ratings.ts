import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import {
  jobIdParamSchema,
  parseParams,
  parseStrictJsonBody,
} from "@/lib/api/validation";

export type RatingHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

export const submitRatingBodySchema = z.strictObject({
  score: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});

export type SubmitRatingBody = z.infer<typeof submitRatingBodySchema>;

type SubmittedRatingRow = {
  id: string;
  job_id: string;
  score: number;
  comment: string | null;
  created_at: Date | string;
};

/**
 * Factory for `POST /api/jobs/[id]/ratings` (Customer submits 1-5 rating).
 * - Strict customer role check (`403`) + Zod validation (`400`).
 * - Executes `public.submit_rating(...)` inside `withActor()`.
 * - Trigger updates `worker_profiles.avg_rating` and `rating_count` in the same txn.
 * - Returns `201 { rating_id, job_id, score, comment, created_at }` (`409` duplicate, `422` unpaid/wrong status).
 */
export function createSubmitRatingHandler(deps: RatingHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(
    request: Request,
    context: RouteContextWithId
  ): Promise<Response> {
    try {
      const actor = await resolveServerActor(verifier, request);
      const { id: jobId } = await parseParams(jobIdParamSchema, context.params);

      if (actor.role !== "customer") {
        throw new HttpApiError(
          403,
          "forbidden",
          "Only the booking customer can submit a job rating"
        );
      }

      const body = await parseStrictJsonBody(submitRatingBodySchema, request);
      const cleanComment =
        body.comment !== undefined && body.comment.trim().length > 0
          ? body.comment.trim()
          : null;

      const row = await withActor(
        actor,
        async (trx) => {
          const res = await sql<SubmittedRatingRow>`
            SELECT id, job_id, score, comment, created_at
            FROM public.submit_rating(
              ${jobId}::uuid,
              ${body.score}::int,
              ${cleanComment}::text
            )
          `.execute(trx);

          const inserted = res.rows[0];
          if (!inserted) {
            throw new Error("submit_rating returned no rating row");
          }
          return inserted;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          rating_id: row.id,
          job_id: row.job_id,
          score: row.score,
          comment: row.comment ?? null,
          created_at:
            row.created_at instanceof Date
              ? row.created_at.toISOString()
              : String(row.created_at),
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
