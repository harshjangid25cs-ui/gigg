import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { sql } from "kysely";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import { parseStrictJsonBody } from "@/lib/api/validation";
import { withActor, type DbClient } from "@/lib/db";
import { UPI_VPA_REGEX } from "@/lib/payments/upi-qr";

export type PayoutAccountHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  envSource?: Record<string, string | undefined>;
};

export type PayoutAccountDto = {
  id: string;
  user_id: string;
  account_type: string;
  upi_vpa: string | null;
  account_holder_name: string | null;
  account_last4: string | null;
  is_default: boolean;
  is_verified: boolean;
  created_at: string;
};

const upsertPayoutAccountSchema = z
  .strictObject({
    upi_vpa: z
      .string()
      .trim()
      .regex(UPI_VPA_REGEX, "Valid UPI VPA (e.g. name@bank) required")
      .optional(),
    account_holder_name: z
      .string()
      .trim()
      .min(2, "Account holder name must be at least 2 characters")
      .max(120, "Account holder name is too long"),
    account_last4: z
      .string()
      .trim()
      .regex(/^[0-9]{4}$/, "Only the last 4 digits of bank account are allowed")
      .optional(),
  })
  .refine(
    (val) => Boolean(val.upi_vpa) || Boolean(val.account_last4),
    "Provide a UPI VPA or a 4-digit bank account tail"
  );

function assertPayoutEligibleRole(actor: ActorContext): void {
  if (actor.role !== "worker" && actor.role !== "society_admin") {
    throw new HttpApiError(
      403,
      "forbidden",
      "Payout accounts are restricted to worker and society_admin accounts"
    );
  }
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

/**
 * Factory for `GET /api/payout-accounts`.
 */
export function createGetMyPayoutAccountsHandler(
  deps: PayoutAccountHandlerDeps = {}
) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource,
      });
      assertPayoutEligibleRole(actor);

      const accounts = await withActor(
        actor,
        async (trx) => {
          const rows = await trx
            .selectFrom("payout_accounts")
            .select([
              "id",
              "user_id",
              "account_type",
              "upi_vpa",
              "account_holder_name",
              "account_last4",
              "is_default",
              "is_verified",
              "created_at",
            ])
            .where("user_id", "=", actor.userId)
            .orderBy("is_default", "desc")
            .orderBy("created_at", "desc")
            .execute();

          return rows.map((row) => ({
            id: row.id,
            user_id: row.user_id,
            account_type: row.account_type,
            upi_vpa: row.upi_vpa ?? null,
            account_holder_name: row.account_holder_name ?? null,
            account_last4: row.account_last4 ?? null,
            is_default: Boolean(row.is_default),
            is_verified: Boolean(row.is_verified),
            created_at: toIso(row.created_at),
          }));
        },
        deps.dbClient
      );

      return NextResponse.json(
        { accounts },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/payout-accounts`.
 */
export function createUpsertMyPayoutAccountHandler(
  deps: PayoutAccountHandlerDeps = {}
) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request, {
        dbClient: deps.dbClient,
        envSource,
      });
      assertPayoutEligibleRole(actor);

      const body = await parseStrictJsonBody(upsertPayoutAccountSchema, request);

      const account = await withActor(
        actor,
        async (trx) => {
          const res = await sql<{
            id: string;
            user_id: string;
            account_type: string;
            upi_vpa: string | null;
            account_holder_name: string | null;
            account_last4: string | null;
            is_default: boolean;
            is_verified: boolean;
            created_at: Date | string;
          }>`
            SELECT
              id,
              user_id,
              account_type,
              upi_vpa,
              account_holder_name,
              account_last4,
              is_default,
              is_verified,
              created_at
            FROM public.upsert_my_payout_account(
              ${body.upi_vpa ?? null}::text,
              ${body.account_holder_name}::text,
              ${body.account_last4 ?? null}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("upsert_my_payout_account returned no row");
          }

          return {
            id: row.id,
            user_id: row.user_id,
            account_type: row.account_type,
            upi_vpa: row.upi_vpa ?? null,
            account_holder_name: row.account_holder_name ?? null,
            account_last4: row.account_last4 ?? null,
            is_default: Boolean(row.is_default),
            is_verified: Boolean(row.is_verified),
            created_at: toIso(row.created_at),
          };
        },
        deps.dbClient
      );

      try {
        revalidatePath("/profile");
        revalidatePath("/admin");
      } catch {
        // Ignore outside Next request store
      }

      return NextResponse.json(
        { account },
        {
          status: 201,
          headers: { "Cache-Control": "no-store" },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}
