import { describe, expect, it } from "vitest";
import {
  buildUpiPaymentUri,
  computeUpiAdjustedPaise,
  generateUpiQrDataUrl,
  isValidUpiVpa,
  isValidUtr,
} from "@/lib/payments/upi-qr";
import { submitDirectUpiBodySchema } from "@/lib/api/handlers/payments";
import {
  setJobPriceBodySchema,
  updatePlatformSettingsBodySchema,
  verifyUpiPaymentBodySchema,
} from "@/lib/api/handlers/admin";

describe("Direct UPI QR & UTR helpers", () => {
  it("validates UPI VPA and 12-digit UTR rules strictly", () => {
    expect(isValidUpiVpa("giggs@okaxis")).toBe(true);
    expect(isValidUpiVpa("harsh.99_pay@ybl")).toBe(true);
    expect(isValidUpiVpa("not-a-vpa")).toBe(false);
    expect(isValidUpiVpa("has space@okaxis")).toBe(false);

    expect(isValidUtr("429183746512")).toBe(true);
    expect(isValidUtr("42918374651")).toBe(false);
    expect(isValidUtr("42918374651A")).toBe(false);
  });

  it("computes integer-paise UPI discount and surcharge matching Postgres half-up math", () => {
    expect(computeUpiAdjustedPaise(50_000, -200)).toEqual({
      basePaise: 50_000,
      adjustmentPaise: -1_000,
      adjustedTotalPaise: 49_000,
    });
    expect(computeUpiAdjustedPaise(33_333, 150)).toEqual({
      basePaise: 33_333,
      adjustmentPaise: 500,
      adjustedTotalPaise: 33_833,
    });
    expect(computeUpiAdjustedPaise(10_000, 0)).toEqual({
      basePaise: 10_000,
      adjustmentPaise: 0,
      adjustedTotalPaise: 10_000,
    });
    expect(() => computeUpiAdjustedPaise(10_000, 6000)).toThrow();
  });

  it("builds NPCI upi://pay URIs and PNG data-URL QR codes", async () => {
    const uri = buildUpiPaymentUri({
      merchantVpa: "giggs@okicici",
      payeeName: "Giggs Home Services",
      amountPaise: 49_000,
      transactionRef: "PAY123456",
      transactionNote: "Giggs Job ABC",
    });

    expect(uri.startsWith("upi://pay?")).toBe(true);
    const parsed = new URL(uri.replace("upi://", "https://upi.local/"));
    expect(parsed.searchParams.get("pa")).toBe("giggs@okicici");
    expect(parsed.searchParams.get("pn")).toBe("Giggs Home Services");
    expect(parsed.searchParams.get("am")).toBe("490.00");
    expect(parsed.searchParams.get("cu")).toBe("INR");
    expect(parsed.searchParams.get("tr")).toBe("PAY123456");

    const dataUrl = await generateUpiQrDataUrl(uri);
    expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(dataUrl.length).toBeGreaterThan(200);
  });

  it("validates customer UTR & admin UPI request schemas", () => {
    expect(
      submitDirectUpiBodySchema.safeParse({
        utr_number: "429183746512",
        payer_vpa: "cust@ybl",
      }).success
    ).toBe(true);
    expect(
      submitDirectUpiBodySchema.safeParse({ utr_number: "12345" }).success
    ).toBe(false);

    expect(
      updatePlatformSettingsBodySchema.safeParse({
        merchant_upi_vpa: "harsh@okaxis",
        merchant_payee_name: "Harsh Services",
        active_payment_gateway: "direct_upi_utr",
        upi_auto_confirm: false,
        upi_adjustment_bps: -300,
      }).success
    ).toBe(true);
    expect(
      updatePlatformSettingsBodySchema.safeParse({
        merchant_upi_vpa: "bad_vpa",
      }).success
    ).toBe(false);

    expect(
      verifyUpiPaymentBodySchema.safeParse({
        decision: "rejected",
        notes: "No bank credit found",
      }).success
    ).toBe(true);
    expect(
      setJobPriceBodySchema.safeParse({ final_price: 750, reason: "Promo" })
        .success
    ).toBe(true);
    expect(setJobPriceBodySchema.safeParse({ final_price: -5 }).success).toBe(
      false
    );
  });
});
