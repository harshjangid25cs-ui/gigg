import QRCode from "qrcode";
import { paiseToDecimalString } from "@/lib/format";

export type PaymentGatewayMode = "auto" | "direct_upi_utr" | "razorpay";

export const UPI_VPA_REGEX = /^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,40}$/;
export const UPI_UTR_REGEX = /^\d{12}$/;

export function isValidUpiVpa(vpa: string): boolean {
  return UPI_VPA_REGEX.test(vpa.trim());
}

export function isValidUtr(utr: string): boolean {
  return UPI_UTR_REGEX.test(utr.trim());
}

/**
 * Computes integer-paise UPI discount/surcharge matching Postgres
 * `public.compute_upi_adjusted_amount()` (round-half-away-from-zero).
 */
export function computeUpiAdjustedPaise(
  basePaise: number,
  adjustmentBps: number
): {
  basePaise: number;
  adjustmentPaise: number;
  adjustedTotalPaise: number;
} {
  if (!Number.isInteger(basePaise) || basePaise <= 0) {
    throw new Error("basePaise must be a positive integer");
  }
  if (
    !Number.isInteger(adjustmentBps) ||
    adjustmentBps < -5000 ||
    adjustmentBps > 5000
  ) {
    throw new Error("adjustmentBps must be an integer between -5000 and 5000");
  }

  const absAdj = Math.floor((basePaise * Math.abs(adjustmentBps) + 5000) / 10000);
  const adjustmentPaise = adjustmentBps < 0 ? -absAdj : absAdj;
  const adjustedTotalPaise = basePaise + adjustmentPaise;

  if (adjustedTotalPaise <= 0) {
    throw new Error("adjustedTotalPaise must remain strictly positive");
  }

  return {
    basePaise,
    adjustmentPaise,
    adjustedTotalPaise,
  };
}

export type BuildUpiUriParams = {
  merchantVpa: string;
  payeeName: string;
  amountPaise: number;
  transactionRef: string;
  transactionNote: string;
};

/**
 * Builds an NPCI-compliant `upi://pay` deep link for QR encoding and UPI app intents.
 */
export function buildUpiPaymentUri(params: BuildUpiUriParams): string {
  const vpa = params.merchantVpa.trim();
  const payee = params.payeeName.trim();
  if (!isValidUpiVpa(vpa)) {
    throw new Error("Invalid merchant UPI VPA");
  }
  if (payee.length === 0) {
    throw new Error("Merchant payee name is required");
  }

  const amountStr = paiseToDecimalString(params.amountPaise);
  const qs = new URLSearchParams({
    pa: vpa,
    pn: payee,
    am: amountStr,
    cu: "INR",
    tn: params.transactionNote.trim().slice(0, 80) || "Giggs Home Service",
    tr: params.transactionRef.trim().slice(0, 35) || "GIGGS",
  });

  return `upi://pay?${qs.toString()}`;
}

export async function generateUpiQrDataUrl(upiUri: string): Promise<string> {
  return QRCode.toDataURL(upiUri, {
    width: 280,
    margin: 2,
    errorCorrectionLevel: "M",
    color: {
      dark: "#111111",
      light: "#FFFFFF",
    },
  });
}
