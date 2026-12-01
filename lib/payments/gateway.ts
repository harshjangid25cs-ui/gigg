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
