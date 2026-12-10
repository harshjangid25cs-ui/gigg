import crypto from "node:crypto";
import * as z from "zod";
import { HttpApiError } from "@/lib/api/errors";
import { getRazorpayWebhookSecret } from "@/lib/env";
import type {
  CreateGatewayOrderInput,
  CreateGatewayPayoutInput,
  ExistingGatewayOrderInput,
  GatewayOrder,
  GatewayPayout,
  PaymentGateway,
  VerifiedWebhookEvent,
} from "@/lib/payments/gateway";

const uuidSchema = z.uuid();
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const RAZORPAY_ORDERS_URL = "https://api.razorpay.com/v1/orders";
const RAZORPAYX_PAYOUTS_URL = "https://api.razorpay.com/v1/payouts";

export const RAZORPAY_SIGNATURE_HEADER = "x-razorpay-signature";
export const RAZORPAY_EVENT_ID_HEADER = "x-razorpay-event-id";

export class PaymentGatewayUnavailableError extends HttpApiError {
  constructor(message = "Payment gateway credentials are not configured for production") {
    super(503, "internal_error", message);
    this.name = "PaymentGatewayUnavailableError";
  }
}

export function isOfflinePaymentsAllowed(
  envSource: Record<string, string | undefined> = process.env
): boolean {
  const nodeEnv = envSource.NODE_ENV ?? process.env.NODE_ENV;
  if (nodeEnv === "test") {
    return true;
  }
  return nodeEnv !== "production" && envSource.ALLOW_OFFLINE_PAYMENTS_DEV === "true";
}

export function isRazorpayPayoutConfigured(
  envSource: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(
    readOptionalNonEmptyString(envSource.RAZORPAY_KEY_ID) &&
      readOptionalNonEmptyString(envSource.RAZORPAY_KEY_SECRET) &&
      readOptionalNonEmptyString(envSource.RAZORPAYX_ACCOUNT_NUMBER)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOptionalUuid(value: unknown): string | null {
  const raw = readOptionalNonEmptyString(value);
  if (!raw) {
    return null;
  }
  const parsed = uuidSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Computes canonical Razorpay HMAC-SHA256 hex digest over exact raw body bytes.
 */
export function computeRazorpayWebhookSignature(rawBody: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function deriveDeterministicOfflineOrderId(input: CreateGatewayOrderInput): string {
  const digest = crypto
    .createHmac("sha256", "giggs:razorpay:offline-order:v1")
    .update(
      `${input.paymentId}:${input.jobId}:${input.attemptNumber}:${input.amountPaise}:${input.currency}`
    )
    .digest("hex")
    .slice(0, 14);
  return `order_${digest}`;
}

function deriveDeterministicOfflinePayoutId(input: CreateGatewayPayoutInput): string {
  const digest = crypto
    .createHmac("sha256", "giggs:razorpayx:offline-payout:v1")
    .update(
      `${input.payoutId}:${input.idempotencyKey}:${input.amountPaise}:${input.currency}`
    )
    .digest("hex")
    .slice(0, 14);
  return `pout_${digest}`;
}

function mapRazorpayPayoutStatus(rawStatus: unknown): GatewayPayout["status"] {
  const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : "";
  if (status === "processed") {
    return "paid";
  }
  if (
    status === "failed" ||
    status === "rejected" ||
    status === "cancelled" ||
    status === "reversed"
  ) {
    return "failed";
  }
  return "processing";
}

/**
 * Razorpay adapter behind provider-agnostic PaymentGateway (D-08 / O-01).
 * - Uses deterministic offline orders when live RAZORPAY_KEY_ID/SECRET are unset.
 * - Strictly fails closed on webhooks whenever RAZORPAY_WEBHOOK_SECRET is unset or mismatches.
 */
export class RazorpayPaymentGateway implements PaymentGateway {
  readonly provider = "razorpay" as const;

  async createOrder(input: CreateGatewayOrderInput): Promise<GatewayOrder> {
    if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
      throw new HttpApiError(
        400,
        "validation_failed",
        "Gateway order amount must be a positive integer in paise"
      );
    }

    const env = input.envSource ?? process.env;
    const keyId = readOptionalNonEmptyString(env.RAZORPAY_KEY_ID);
    const keySecret = readOptionalNonEmptyString(env.RAZORPAY_KEY_SECRET);

    if ((keyId && !keySecret) || (!keyId && keySecret)) {
      throw new Error("Incomplete Razorpay API credentials configuration");
    }

    const notes = {
      payment_id: input.paymentId,
      job_id: input.jobId,
      attempt_number: String(input.attemptNumber),
    };

    if (!keyId || !keySecret) {
      if (!isOfflinePaymentsAllowed(env)) {
        throw new PaymentGatewayUnavailableError(
          "Razorpay order credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured"
        );
      }
      return {
        id: deriveDeterministicOfflineOrderId(input),
        provider: "razorpay",
        amount: input.amountPaise,
        currency: "INR",
        receipt: input.paymentId,
        status: "created",
        mode: "offline",
        notes,
      };
    }

    const basicAuth = Buffer.from(`${keyId}:${keySecret}`, "utf8").toString("base64");
    const response = await fetch(RAZORPAY_ORDERS_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: input.amountPaise,
        currency: input.currency,
        receipt: input.paymentId,
        notes,
      }),
    });

    if (!response.ok) {
      throw new Error(`Payment gateway order creation failed (${response.status})`);
    }

    const body = (await response.json()) as { id?: unknown };
    const orderId = readOptionalNonEmptyString(body?.id);
    if (!orderId) {
      throw new Error("Payment gateway returned an invalid order payload");
    }

    return {
      id: orderId,
      provider: "razorpay",
      amount: input.amountPaise,
      currency: "INR",
      receipt: input.paymentId,
      status: "created",
      mode: "live",
      notes,
    };
  }

  buildOrderFromExisting(input: ExistingGatewayOrderInput): GatewayOrder {
    const env = input.envSource ?? process.env;
    const keyId = readOptionalNonEmptyString(env.RAZORPAY_KEY_ID);
    const keySecret = readOptionalNonEmptyString(env.RAZORPAY_KEY_SECRET);

    return {
      id: input.orderId,
      provider: "razorpay",
      amount: input.amountPaise,
      currency: "INR",
      receipt: input.paymentId,
      status: "created",
      mode: keyId && keySecret ? "live" : "offline",
      notes: {
        payment_id: input.paymentId,
        job_id: input.jobId,
        attempt_number: String(input.attemptNumber),
      },
    };
  }

  async createPayout(input: CreateGatewayPayoutInput): Promise<GatewayPayout> {
    if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
      throw new HttpApiError(
        400,
        "validation_failed",
        "Gateway payout amount must be a positive integer in paise"
      );
    }

    const idempotencyKey = readOptionalNonEmptyString(input.idempotencyKey);
    if (!idempotencyKey) {
      throw new HttpApiError(
        400,
        "validation_failed",
        "Payout idempotencyKey is required"
      );
    }

    const env = input.envSource ?? process.env;
    const keyId = readOptionalNonEmptyString(env.RAZORPAY_KEY_ID);
    const keySecret = readOptionalNonEmptyString(env.RAZORPAY_KEY_SECRET);
    const accountNumber = readOptionalNonEmptyString(env.RAZORPAYX_ACCOUNT_NUMBER);

    const credCount = [keyId, keySecret, accountNumber].filter(Boolean).length;
    if (credCount > 0 && credCount < 3) {
      throw new Error("Incomplete RazorpayX API credentials configuration");
    }

    if (credCount === 0) {
      if (!isOfflinePaymentsAllowed(env)) {
        throw new PaymentGatewayUnavailableError(
          "RazorpayX payout credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / RAZORPAYX_ACCOUNT_NUMBER) are not configured"
        );
      }
      return {
        id: deriveDeterministicOfflinePayoutId(input),
        provider: "razorpay",
        status: "processing",
        idempotencyKey,
        mode: "offline",
      };
    }

    const fundAccountId = readOptionalNonEmptyString(input.fundAccountId);
    if (!fundAccountId) {
      throw new Error("Missing provider_fund_account_id for live payout dispatch");
    }

    const basicAuth = Buffer.from(`${keyId}:${keySecret}`, "utf8").toString("base64");
    const response = await fetch(RAZORPAYX_PAYOUTS_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/json",
        "X-Payout-Idempotency": idempotencyKey,
      },
      body: JSON.stringify({
        account_number: accountNumber,
        fund_account_id: fundAccountId,
        amount: input.amountPaise,
        currency: input.currency,
        mode: input.accountType === "upi" ? "UPI" : "IMPS",
        purpose: "payout",
        queue_if_low_balance: true,
        reference_id: input.payoutId,
        notes: {
          payout_id: input.payoutId,
          job_id: input.jobId,
          payout_type: input.payoutType,
          idempotency_key: idempotencyKey,
        },
      }),
    });

    if (!response.ok) {
      throw new Error(`RazorpayX payout creation failed (${response.status})`);
    }

    const body = (await response.json()) as { id?: unknown; status?: unknown };
    const providerRef = readOptionalNonEmptyString(body?.id);
    if (!providerRef) {
      throw new Error("RazorpayX returned an invalid payout payload");
    }

    return {
      id: providerRef,
      provider: "razorpay",
      status: mapRazorpayPayoutStatus(body?.status),
      idempotencyKey,
      mode: "live",
    };
  }

  verifyWebhookSignature(args: {
    rawBody: string;
    headers: Headers;
    envSource?: Record<string, string | undefined>;
  }): boolean {
    const secret = getRazorpayWebhookSecret(args.envSource ?? process.env);
    if (!secret) {
      return false;
    }

    const providedSig = args.headers.get(RAZORPAY_SIGNATURE_HEADER)?.trim();
    if (!providedSig || !SHA256_HEX_RE.test(providedSig)) {
      return false;
    }

    const expectedHex = computeRazorpayWebhookSignature(args.rawBody, secret);
    const providedBuf = Buffer.from(providedSig, "hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");

    if (providedBuf.length !== 32 || expectedBuf.length !== 32) {
      return false;
    }

    return crypto.timingSafeEqual(providedBuf, expectedBuf);
  }

  parseVerifiedWebhook(args: {
    rawBody: string;
    headers: Headers;
  }): VerifiedWebhookEvent {
    const externalEventId = args.headers.get(RAZORPAY_EVENT_ID_HEADER)?.trim();
    if (!externalEventId) {
      throw new HttpApiError(
        400,
        "validation_failed",
        `Missing required ${RAZORPAY_EVENT_ID_HEADER} header`
      );
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(args.rawBody);
    } catch {
      throw new HttpApiError(400, "validation_failed", "Malformed webhook JSON body");
    }

    const rawPayload = asRecord(parsedRaw);
    if (!rawPayload) {
      throw new HttpApiError(400, "validation_failed", "Webhook payload must be a JSON object");
    }

    const eventType = readOptionalNonEmptyString(rawPayload.event);
    if (!eventType) {
      throw new HttpApiError(400, "validation_failed", "Webhook event type is required");
    }

    const payloadWrapper = asRecord(rawPayload.payload);
    const paymentEntity = asRecord(asRecord(payloadWrapper?.payment)?.entity);
    const orderEntity = asRecord(asRecord(payloadWrapper?.order)?.entity);
    const paymentNotes = asRecord(paymentEntity?.notes);
    const orderNotes = asRecord(orderEntity?.notes);

    const paymentId =
      readOptionalUuid(paymentNotes?.payment_id) ??
      readOptionalUuid(orderNotes?.payment_id) ??
      readOptionalUuid(paymentEntity?.receipt) ??
      readOptionalUuid(orderEntity?.receipt);

    const gatewayOrderId =
      readOptionalNonEmptyString(paymentEntity?.order_id) ??
      readOptionalNonEmptyString(orderEntity?.id);

    const gatewayTxnId = readOptionalNonEmptyString(paymentEntity?.id);

    if (eventType === "payment.captured" || eventType === "order.paid") {
      if (!gatewayTxnId || (!paymentId && !gatewayOrderId)) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Capture webhook missing payment txn id or payment/order reference"
        );
      }

      return {
        kind: "payment_captured",
        provider: "razorpay",
        externalEventId,
        eventType,
        paymentId,
        gatewayOrderId,
        gatewayTxnId,
        rawPayload,
      };
    }

    if (eventType === "payment.failed") {
      if (!paymentId && !gatewayOrderId) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Failure webhook missing payment/order reference"
        );
      }

      return {
        kind: "payment_failed",
        provider: "razorpay",
        externalEventId,
        eventType,
        paymentId,
        gatewayOrderId,
        gatewayTxnId,
        rawPayload,
      };
    }

    const payoutEntity = asRecord(asRecord(payloadWrapper?.payout)?.entity);
    const payoutNotes = asRecord(payoutEntity?.notes);
    const payoutId =
      readOptionalUuid(payoutNotes?.payout_id) ??
      readOptionalUuid(payoutEntity?.reference_id);
    const providerRef = readOptionalNonEmptyString(payoutEntity?.id);
    const idempotencyKey =
      readOptionalNonEmptyString(payoutEntity?.idempotency_key) ??
      readOptionalNonEmptyString(payoutNotes?.idempotency_key);

    if (eventType === "payout.processed") {
      if (!providerRef || (!payoutId && !providerRef && !idempotencyKey)) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Payout processed webhook missing payout id or reference"
        );
      }

      return {
        kind: "payout_processed",
        provider: "razorpay",
        externalEventId,
        eventType,
        payoutId,
        providerRef,
        idempotencyKey,
        rawPayload,
      };
    }

    if (
      eventType === "payout.failed" ||
      eventType === "payout.reversed" ||
      eventType === "payout.rejected"
    ) {
      if (!payoutId && !providerRef && !idempotencyKey) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Payout failure webhook missing payout id or reference"
        );
      }

      return {
        kind: "payout_failed",
        provider: "razorpay",
        externalEventId,
        eventType,
        payoutId,
        providerRef,
        idempotencyKey,
        rawPayload,
      };
    }

    return {
      kind: "ignored",
      provider: "razorpay",
      externalEventId,
      eventType,
      rawPayload,
    };
  }
}

export const defaultPaymentGateway = new RazorpayPaymentGateway();
