export type GatewayOrder = {
  id: string;
  provider: "razorpay";
  amount: number; // integer paise
  currency: "INR";
  receipt: string; // payment_id UUID
  status: "created";
  mode: "offline" | "live";
  notes: {
    payment_id: string;
    job_id: string;
    attempt_number: string;
  };
};

export type CreateGatewayOrderInput = {
  paymentId: string;
  jobId: string;
  attemptNumber: number;
  amountPaise: number;
  currency: "INR";
  envSource?: Record<string, string | undefined>;
};

export type ExistingGatewayOrderInput = {
  orderId: string;
  paymentId: string;
  jobId: string;
  attemptNumber: number;
  amountPaise: number;
  envSource?: Record<string, string | undefined>;
};

export type PayoutKind =
  | "worker_initial"
  | "warranty_hold_release"
  | "rework_worker"
  | "society_admin_commission";

export type CreateGatewayPayoutInput = {
  payoutId: string;
  jobId: string;
  payoutType: PayoutKind;
  idempotencyKey: string;
  fundAccountId: string | null;
  accountType: "upi" | "bank_account";
  amountPaise: number;
  currency: "INR";
  envSource?: Record<string, string | undefined>;
};

export type GatewayPayout = {
  id: string;
  provider: "razorpay";
  status: "processing" | "paid" | "failed";
  idempotencyKey: string;
  mode: "offline" | "live";
};

export type VerifiedWebhookEvent =
  | {
      kind: "payment_captured";
      provider: "razorpay";
      externalEventId: string;
      eventType: string;
      paymentId: string | null;
      gatewayOrderId: string | null;
      gatewayTxnId: string;
      rawPayload: Record<string, unknown>;
    }
  | {
      kind: "payment_failed";
      provider: "razorpay";
      externalEventId: string;
      eventType: string;
      paymentId: string | null;
      gatewayOrderId: string | null;
      gatewayTxnId: string | null;
      rawPayload: Record<string, unknown>;
    }
  | {
      kind: "payout_processed";
      provider: "razorpay";
      externalEventId: string;
      eventType: string;
      payoutId: string | null;
      providerRef: string;
      idempotencyKey: string | null;
      rawPayload: Record<string, unknown>;
    }
  | {
      kind: "payout_failed";
      provider: "razorpay";
      externalEventId: string;
      eventType: string;
      payoutId: string | null;
      providerRef: string | null;
      idempotencyKey: string | null;
      rawPayload: Record<string, unknown>;
    }
  | {
      kind: "ignored";
      provider: "razorpay";
      externalEventId: string;
      eventType: string;
      rawPayload: Record<string, unknown>;
    };

export interface PaymentGateway {
  readonly provider: "razorpay";
  createOrder(input: CreateGatewayOrderInput): Promise<GatewayOrder>;
  buildOrderFromExisting(input: ExistingGatewayOrderInput): GatewayOrder;
  createPayout(input: CreateGatewayPayoutInput): Promise<GatewayPayout>;
  verifyWebhookSignature(args: {
    rawBody: string;
    headers: Headers;
    envSource?: Record<string, string | undefined>;
  }): boolean;
  parseVerifiedWebhook(args: {
    rawBody: string;
    headers: Headers;
  }): VerifiedWebhookEvent;
}
