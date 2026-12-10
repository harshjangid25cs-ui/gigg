import { NextResponse } from "next/server";
import { sql, type Transaction } from "kysely";
import * as z from "zod";
import type { DB } from "@/types/database";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, withSystem, type DbClient } from "@/lib/db";
import {
  getPublicPlatformSettings,
  getSystemRuntimeSettingsFromTrx,
} from "@/lib/platform-settings";
import {
  apiErrorResponse,
  extractPgError,
  HttpApiError,
} from "@/lib/api/errors";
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
import { getRazorpayCheckoutKeyId } from "@/lib/env";
import { paiseToDecimalString, rupeesToPaise } from "@/lib/format";
import type { PaymentGateway } from "@/lib/payments/gateway";
import { defaultPaymentGateway } from "@/lib/payments/razorpay";
import {
  buildUpiPaymentUri,
  computeUpiAdjustedPaise,
  generateUpiQrDataUrl,
  UPI_UTR_REGEX,
  UPI_VPA_REGEX,
  type PaymentGatewayMode,
} from "@/lib/payments/upi-qr";
import type { JobStatus, PaymentStatus } from "@/types/database";

export type PaymentHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  gateway?: PaymentGateway;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: RateLimiter;
};

export type RouteContextWithId = {
  params: Promise<{ id: string }>;
};

export type RouteContextWithProvider = {
  params: Promise<{ provider: string }>;
};

const providerParamSchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
});

type SqlPaymentRow = {
  id: string;
  job_id: string;
  attempt_number: number;
  total_amount: string;
  gateway_order_id: string | null;
  status: PaymentStatus;
};

type WebhookRecordRow = {
  event_row_id: string;
  is_new: boolean;
  already_processed: boolean;
};

type PaymentApplyRow = {
  outcome: string;
  payment_id: string;
  job_id: string;
  job_status: JobStatus;
};

type PayoutApplyRow = {
  outcome: string;
  payout_id: string;
  status: string;
  provider_ref: string | null;
};

async function runWebhookApplyWithSavepoint(
  trx: Transaction<DB>,
  notFoundPattern: RegExp,
  ignoredOutcome: string,
  applyFn: () => Promise<string>
): Promise<string> {
  await sql`SAVEPOINT sp_webhook_apply`.execute(trx);
  try {
    return await applyFn();
  } catch (applyErr) {
    const pgErr = extractPgError(applyErr);
    if (pgErr?.code === "P0001" && notFoundPattern.test(pgErr.message)) {
      await sql`ROLLBACK TO SAVEPOINT sp_webhook_apply`.execute(trx);
      return ignoredOutcome;
    }
    throw applyErr;
  }
}

export type DirectUpiCheckoutInfo = {
  merchant_vpa: string;
  payee_name: string;
  upi_uri: string;
  qr_data_url: string;
  base_job_amount: number;
  upi_adjustment_amount: number;
  upi_adjustment_bps: number;
  amount: number;
  upi_auto_confirm: boolean;
};

async function buildDirectUpiCheckoutInfo(params: {
  attemptId: string;
  jobId: string;
  amountPaise: number;
  settings: {
    merchant_upi_vpa: string;
    merchant_payee_name: string;
    active_payment_gateway: PaymentGatewayMode;
    upi_auto_confirm: boolean;
    upi_adjustment_bps: number;
  };
}): Promise<DirectUpiCheckoutInfo | null> {
  if (params.settings.active_payment_gateway === "razorpay") {
    return null;
  }

  const { basePaise, adjustmentPaise, adjustedTotalPaise } = computeUpiAdjustedPaise(
    params.amountPaise,
    params.settings.upi_adjustment_bps
  );
  const upiUri = buildUpiPaymentUri({
    merchantVpa: params.settings.merchant_upi_vpa,
    payeeName: params.settings.merchant_payee_name,
    amountPaise: adjustedTotalPaise,
    transactionRef: params.attemptId.replace(/-/g, "").slice(0, 20),
    transactionNote: `Giggs Job ${params.jobId.slice(0, 8)}`,
  });
  const qrDataUrl = await generateUpiQrDataUrl(upiUri);

  return {
    merchant_vpa: params.settings.merchant_upi_vpa,
    payee_name: params.settings.merchant_payee_name,
    upi_uri: upiUri,
    qr_data_url: qrDataUrl,
    base_job_amount: Number(paiseToDecimalString(basePaise)),
    upi_adjustment_amount: adjustmentPaise / 100,
    upi_adjustment_bps: params.settings.upi_adjustment_bps,
    amount: Number(paiseToDecimalString(adjustedTotalPaise)),
    upi_auto_confirm: params.settings.upi_auto_confirm,
  };
}

/**
 * Factory for `POST /api/jobs/[id]/pay` (Customer initiates or retries payment for a completed job).
 * - Server derives agreed price (`COALESCE(final_price, base_price)`) and split in `create_payment_attempt()`.
 * - Reuses active `pending` attempt on repeated taps; creates `attempt_number + 1` after `payment_failed`.
 * - Returns 201 `{ payment_id, gateway_mode, gateway_order, direct_upi }` per docs/API_CONTRACTS.md.
 */
export function createPayJobHandler(deps: PaymentHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;
  const gateway = deps.gateway ?? defaultPaymentGateway;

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
          "Only the job customer can initiate payment"
        );
      }

      const [attempt, settings] = await Promise.all([
        withActor(
          actor,
          async (trx) => {
            const result = await sql<SqlPaymentRow>`
              SELECT
                id,
                job_id,
                attempt_number,
                total_amount::text AS total_amount,
                gateway_order_id,
                status
              FROM public.create_payment_attempt(${jobId}::uuid)
            `.execute(trx);

            const row = result.rows[0];
            if (!row) {
              throw new Error("create_payment_attempt returned no row");
            }
            return row;
          },
          deps.dbClient
        ),
        getPublicPlatformSettings(deps.dbClient, { failClosed: true }),
      ]);

      const amountPaise = rupeesToPaise(attempt.total_amount);
      const checkoutKeyId = getRazorpayCheckoutKeyId(deps.envSource);
      const directUpi = await buildDirectUpiCheckoutInfo({
        attemptId: attempt.id,
        jobId: attempt.job_id,
        amountPaise,
        settings,
      });

      if (settings.active_payment_gateway === "direct_upi_utr") {
        return NextResponse.json(
          {
            payment_id: attempt.id,
            gateway_mode: settings.active_payment_gateway,
            gateway_order: null,
            checkout_key_id: null,
            direct_upi: directUpi,
          },
          {
            status: 201,
            headers: {
              "Cache-Control": "no-store",
            },
          }
        );
      }

      if (attempt.gateway_order_id) {
        const existingOrder = gateway.buildOrderFromExisting({
          orderId: attempt.gateway_order_id,
          paymentId: attempt.id,
          jobId: attempt.job_id,
          attemptNumber: attempt.attempt_number,
          amountPaise,
          envSource: deps.envSource,
        });

        return NextResponse.json(
          {
            payment_id: attempt.id,
            gateway_mode: settings.active_payment_gateway,
            gateway_order: existingOrder,
            checkout_key_id: checkoutKeyId,
            direct_upi: directUpi,
          },
          {
            status: 201,
            headers: {
              "Cache-Control": "no-store",
            },
          }
        );
      }

      const createdOrder = await gateway.createOrder({
        paymentId: attempt.id,
        jobId: attempt.job_id,
        attemptNumber: attempt.attempt_number,
        amountPaise,
        currency: "INR",
        envSource: deps.envSource,
      });

      const persisted = await withActor(
        actor,
        async (trx) => {
          const result = await sql<SqlPaymentRow>`
            SELECT
              id,
              job_id,
              attempt_number,
              total_amount::text AS total_amount,
              gateway_order_id,
              status
            FROM public.set_payment_gateway_order_id(
              ${attempt.id}::uuid,
              ${createdOrder.id}::text
            )
          `.execute(trx);

          const row = result.rows[0];
          if (!row) {
            throw new Error("set_payment_gateway_order_id returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      const finalOrder =
        persisted.gateway_order_id && persisted.gateway_order_id !== createdOrder.id
          ? gateway.buildOrderFromExisting({
              orderId: persisted.gateway_order_id,
              paymentId: persisted.id,
              jobId: persisted.job_id,
              attemptNumber: persisted.attempt_number,
              amountPaise,
              envSource: deps.envSource,
            })
          : createdOrder;

      return NextResponse.json(
        {
          payment_id: persisted.id,
          gateway_mode: settings.active_payment_gateway,
          gateway_order: finalOrder,
          checkout_key_id: checkoutKeyId,
          direct_upi: directUpi,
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

export const submitDirectUpiBodySchema = z.strictObject({
  utr_number: z
    .string()
    .trim()
    .regex(UPI_UTR_REGEX, "UTR / Ref number must be exactly 12 numeric digits"),
  payer_vpa: z
    .string()
    .trim()
    .regex(UPI_VPA_REGEX, "Enter a valid UPI ID (e.g. name@bank)")
    .optional()
    .nullable(),
});

type SubmitDirectUpiRow = {
  payment_id: string;
  job_id: string;
  status: PaymentStatus;
  job_status: JobStatus;
  utr_number: string;
  upi_verification_status: string;
  total_amount: string;
  upi_adjustment_amount: string;
  auto_confirmed: boolean;
};

/**
 * Factory for `POST /api/jobs/[id]/pay-upi`.
 * Customer submits a 12-digit NPCI UTR reference for Direct UPI verification/settlement.
 */
export function createPayUpiHandler(deps: PaymentHandlerDeps = {}) {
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
          "Only the job customer can submit a UPI UTR"
        );
      }

      const body = await parseStrictJsonBody(submitDirectUpiBodySchema, request);

      const limiter =
        deps.rateLimiter ?? createPgRateLimiter(deps.dbClient, deps.envSource);
      await enforceRateLimit(limiter, [
        {
          bucket: `pay-upi:user:${actor.userId}`,
          limit: 20,
          windowSeconds: 600,
        },
      ]);

      const submitted = await withActor(
        actor,
        async (trx) => {
          const res = await sql<SubmitDirectUpiRow>`
            SELECT
              payment_id,
              job_id,
              status,
              job_status,
              utr_number,
              upi_verification_status,
              total_amount::text AS total_amount,
              upi_adjustment_amount::text AS upi_adjustment_amount,
              auto_confirmed
            FROM public.submit_direct_upi_payment(
              ${jobId}::uuid,
              ${body.utr_number}::text,
              ${body.payer_vpa ?? null}::text
            )
          `.execute(trx);

          const row = res.rows[0];
          if (!row) {
            throw new Error("submit_direct_upi_payment returned no row");
          }
          return row;
        },
        deps.dbClient
      );

      return NextResponse.json(
        {
          payment_id: submitted.payment_id,
          job_id: submitted.job_id,
          status: submitted.status,
          job_status: submitted.job_status,
          utr_number: submitted.utr_number,
          upi_verification_status: submitted.upi_verification_status,
          total_amount: Number(submitted.total_amount),
          upi_adjustment_amount: Number(submitted.upi_adjustment_amount),
          auto_confirmed: Boolean(submitted.auto_confirmed),
        },
        {
          status: 200,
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

/**
 * Factory for `POST /api/webhooks/[provider]`.
 * - Verifies HMAC-SHA256 signature over raw body bytes (`await request.text()`) via `crypto.timingSafeEqual`
 *   BEFORE touching Postgres; fails closed (400 bad signature) on missing header, tamper, or unset secret.
 * - Deduplicates on `(provider, external_event_id)` and executes state transition + warranty hold + payout queueing
 *   inside one `withSystem()` transaction (`processed_at` set only on success).
 */
export function createWebhookHandler(deps: PaymentHandlerDeps = {}) {
  const gateway = deps.gateway ?? defaultPaymentGateway;

  return async function POST(
    request: Request,
    context: RouteContextWithProvider
  ): Promise<Response> {
    try {
      const { provider } = await parseParams(providerParamSchema, context.params);
      if (provider !== gateway.provider) {
        throw new HttpApiError(
          404,
          "not_found",
          `Unsupported payment provider: ${provider}`
        );
      }

      const rawBody = await request.text();
      const signatureValid = gateway.verifyWebhookSignature({
        rawBody,
        headers: request.headers,
        envSource: deps.envSource,
      });

      if (!signatureValid) {
        throw new HttpApiError(400, "validation_failed", "bad signature");
      }

      const verifiedEvent = gateway.parseVerifiedWebhook({
        rawBody,
        headers: request.headers,
      });

      const result = await withSystem(async (trx) => {
        const recRes = await sql<WebhookRecordRow>`
          SELECT event_row_id, is_new, already_processed
          FROM public.record_webhook_event(
            ${verifiedEvent.provider}::text,
            ${verifiedEvent.externalEventId}::text,
            ${verifiedEvent.eventType}::text,
            ${JSON.stringify(verifiedEvent.rawPayload)}::jsonb
          )
        `.execute(trx);

        const rec = recRes.rows[0];
        if (!rec) {
          throw new Error("record_webhook_event returned no row");
        }

        if (!rec.is_new) {
          return {
            deduplicated: true,
            outcome: rec.already_processed ? "already_processed" : "deduplicated",
          };
        }

        let outcome = "ignored";

        if (verifiedEvent.kind === "payment_captured") {
          const runtime = await getSystemRuntimeSettingsFromTrx(trx);
          outcome = await runWebhookApplyWithSavepoint(
            trx,
            /payment not found/i,
            "ignored_unknown_payment",
            async () => {
              const applyRes = await sql<PaymentApplyRow>`
                SELECT outcome, payment_id, job_id, job_status
                FROM public.apply_payment_success(
                  ${verifiedEvent.paymentId}::uuid,
                  ${verifiedEvent.gatewayTxnId}::text,
                  ${runtime.warranty_hours}::int,
                  ${verifiedEvent.gatewayOrderId}::text
                )
              `.execute(trx);
              return applyRes.rows[0]?.outcome ?? "applied";
            }
          );
        } else if (verifiedEvent.kind === "payment_failed") {
          outcome = await runWebhookApplyWithSavepoint(
            trx,
            /payment not found/i,
            "ignored_unknown_payment",
            async () => {
              const failRes = await sql<PaymentApplyRow>`
                SELECT outcome, payment_id, job_id, job_status
                FROM public.apply_payment_failure(
                  ${verifiedEvent.paymentId}::uuid,
                  ${verifiedEvent.gatewayTxnId}::text,
                  ${verifiedEvent.gatewayOrderId}::text
                )
              `.execute(trx);
              return failRes.rows[0]?.outcome ?? "failed";
            }
          );
        } else if (verifiedEvent.kind === "payout_processed") {
          outcome = await runWebhookApplyWithSavepoint(
            trx,
            /payout not found/i,
            "ignored_unknown_payout",
            async () => {
              const settleRes = await sql<PayoutApplyRow>`
                SELECT outcome, payout_id, status::text, provider_ref
                FROM public.apply_payout_webhook(
                  ${verifiedEvent.payoutId}::uuid,
                  ${verifiedEvent.providerRef}::text,
                  'paid'::public.payout_status,
                  ${verifiedEvent.idempotencyKey}::text
                )
              `.execute(trx);
              return settleRes.rows[0]?.outcome ?? "settled_paid";
            }
          );
        } else if (verifiedEvent.kind === "payout_failed") {
          outcome = await runWebhookApplyWithSavepoint(
            trx,
            /payout not found/i,
            "ignored_unknown_payout",
            async () => {
              const settleRes = await sql<PayoutApplyRow>`
                SELECT outcome, payout_id, status::text, provider_ref
                FROM public.apply_payout_webhook(
                  ${verifiedEvent.payoutId}::uuid,
                  ${verifiedEvent.providerRef}::text,
                  'failed'::public.payout_status,
                  ${verifiedEvent.idempotencyKey}::text
                )
              `.execute(trx);
              return settleRes.rows[0]?.outcome ?? "settled_failed";
            }
          );
        }

        await sql`
          SELECT public.mark_webhook_event_processed(${rec.event_row_id}::uuid)
        `.execute(trx);

        return {
          deduplicated: false,
          outcome,
        };
      }, deps.dbClient);

      return NextResponse.json(
        {
          status: "ok",
          deduplicated: result.deduplicated,
          outcome: result.outcome,
        },
        {
          status: 200,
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
