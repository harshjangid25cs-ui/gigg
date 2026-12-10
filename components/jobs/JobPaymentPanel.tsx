"use client";

import React, { useMemo, useState } from "react";
import { formatRupees, formatRupeesFromPaise, rupeesToPaise } from "@/lib/format";
import { computeUpiAdjustedPaise, UPI_UTR_REGEX } from "@/lib/payments/upi-qr";
import { Badge } from "@/components/ui/Badge";
import { AlertIcon, CheckIcon } from "@/components/shell/Icons";
import type { SafeJobDto } from "@/lib/api/handlers/jobs";
import type { DirectUpiCheckoutInfo } from "@/lib/api/handlers/payments";
import type { PublicPlatformSettingsDto } from "@/lib/platform-settings-types";

type PayInitResponse = {
  payment_id: string;
  gateway_mode: "auto" | "direct_upi_utr" | "razorpay";
  gateway_order: {
    id: string;
    amount: number;
    currency?: string;
    mode: "offline" | "live";
  } | null;
  checkout_key_id: string | null;
  direct_upi: DirectUpiCheckoutInfo | null;
  error?: { message?: string };
};

type RazorpayInstance = {
  open: () => void;
};

type RazorpayWindow = Window & {
  Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
};

async function loadRazorpayCheckoutScript(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if ((window as RazorpayWindow).Razorpay) return true;

  return new Promise((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://checkout.razorpay.com/v1/checkout.js"]'
    );
    if (existing) {
      existing.addEventListener("load", () => resolve(Boolean((window as RazorpayWindow).Razorpay)), { once: true });
      existing.addEventListener("error", () => resolve(false), { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(Boolean((window as RazorpayWindow).Razorpay));
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export function JobPaymentPanel({
  job,
  publicSettings,
  onJobRefreshed,
}: {
  job: SafeJobDto;
  publicSettings: PublicPlatformSettingsDto;
  onJobRefreshed: (updated: SafeJobDto) => void;
}) {
  const [selectedTab, setSelectedTab] = useState<"direct_upi_utr" | "razorpay">(
    publicSettings.active_payment_gateway === "razorpay"
      ? "razorpay"
      : "direct_upi_utr"
  );
  const [loadingInit, setLoadingInit] = useState(false);
  const [initData, setInitData] = useState<PayInitResponse | null>(null);
  const [copiedVpa, setCopiedVpa] = useState(false);

  const [utrNumber, setUtrNumber] = useState("");
  const [payerVpa, setPayerVpa] = useState("");
  const [submittingUtr, setSubmittingUtr] = useState(false);
  const [openingCheckout, setOpeningCheckout] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const baseAmountRupees = job.final_price ?? job.base_price;
  const previewUpiCalc = useMemo(() => {
    try {
      const basePaise = rupeesToPaise(baseAmountRupees);
      return computeUpiAdjustedPaise(basePaise, publicSettings.upi_adjustment_bps);
    } catch {
      return null;
    }
  }, [baseAmountRupees, publicSettings.upi_adjustment_bps]);

  const razorpayEnabled = Boolean(
    publicSettings.razorpay_checkout_enabled || initData?.checkout_key_id
  );

  const effectiveTab =
    publicSettings.active_payment_gateway === "razorpay"
      ? "razorpay"
      : publicSettings.active_payment_gateway === "direct_upi_utr" || !razorpayEnabled
        ? "direct_upi_utr"
        : selectedTab;

  async function handleOpenRazorpayCheckout() {
    if (openingCheckout || !initData?.gateway_order || !initData.checkout_key_id) {
      return;
    }
    setOpeningCheckout(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const loaded = await loadRazorpayCheckoutScript();
      const RazorpayCtor = (window as RazorpayWindow).Razorpay;
      if (!loaded || !RazorpayCtor) {
        setErrorMsg("Unable to load Razorpay Checkout. Check your network or use Direct UPI QR.");
        return;
      }

      const rzp = new RazorpayCtor({
        key: initData.checkout_key_id,
        amount: initData.gateway_order.amount,
        currency: initData.gateway_order.currency ?? "INR",
        name: publicSettings.app_name,
        description: `Giggs Job ${job.box_code}`,
        order_id: initData.gateway_order.id,
        handler: () => {
          setSuccessMsg("Payment submitted. Confirming webhook settlement...");
          void refreshJob();
        },
        modal: {
          ondismiss: () => {
            setErrorMsg("Payment modal closed before completion. Click Pay Now to retry.");
          },
        },
      });
      rzp.open();
    } catch {
      setErrorMsg("Could not launch Razorpay Checkout.");
    } finally {
      setOpeningCheckout(false);
    }
  }

  async function refreshJob() {
    const res = await fetch(`/api/jobs/${job.id}`, {
      method: "GET",
      cache: "no-store",
    });
    if (res.ok) {
      onJobRefreshed((await res.json()) as SafeJobDto);
    }
  }

  async function handlePrepareCheckout() {
    if (loadingInit) return;
    setLoadingInit(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/jobs/${job.id}/pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const json = (await res.json()) as PayInitResponse;
      if (!res.ok) {
        setErrorMsg(json.error?.message ?? "Could not initialize payment.");
        return;
      }
      setInitData(json);
    } catch {
      setErrorMsg("Network error while preparing payment QR.");
    } finally {
      setLoadingInit(false);
    }
  }

  async function handleCopyVpa(vpa: string) {
    try {
      await navigator.clipboard.writeText(vpa);
      setCopiedVpa(true);
      setTimeout(() => setCopiedVpa(false), 2000);
    } catch {
      setErrorMsg("Could not copy UPI ID automatically. Copy manually from above.");
    }
  }

  async function handleSubmitUtr(e: React.FormEvent) {
    e.preventDefault();
    if (submittingUtr) return;

    const cleanUtr = utrNumber.trim();
    if (!UPI_UTR_REGEX.test(cleanUtr)) {
      setErrorMsg("Enter a valid 12-digit numeric UTR / UPI Ref number.");
      return;
    }

    setSubmittingUtr(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/jobs/${job.id}/pay-upi`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          utr_number: cleanUtr,
          payer_vpa: payerVpa.trim() || null,
        }),
      });
      const json = (await res.json()) as {
        error?: { message?: string };
        auto_confirmed?: boolean;
        utr_number?: string;
      };
      if (!res.ok) {
        setErrorMsg(
          json.error?.message ?? "Could not submit UPI UTR reference."
        );
        return;
      }

      setSuccessMsg(
        json.auto_confirmed
          ? `Payment confirmed via Direct UPI (UTR ${json.utr_number ?? cleanUtr}). Warranty protection is now active.`
          : `UTR ${json.utr_number ?? cleanUtr} submitted and queued for admin verification.`
      );
      setInitData(null);
      await refreshJob();
    } catch {
      setErrorMsg("Network error while submitting UPI UTR reference.");
    } finally {
      setSubmittingUtr(false);
    }
  }

  // 1. Show settled Direct UPI receipt summary on paid_initial / closed
  if (job.status === "paid_initial" || job.status === "closed") {
    if (job.latest_payment?.payment_method !== "direct_upi_utr") {
      return null;
    }
    const verStatus = job.latest_payment.upi_verification_status ?? "pending_verification";
    return (
      <section
        data-testid="customer-upi-receipt-card"
        className="rounded-lg bg-surface p-md md:p-lg border border-success flex flex-col gap-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <div className="flex items-center gap-xs text-success">
            <CheckIcon aria-hidden="true" />
            <h2 className="text-h2 font-semibold text-primary">
              Paid via Direct UPI
            </h2>
          </div>
          <Badge variant={verStatus === "verified" ? "success" : "warning"}>
            {verStatus === "verified" ? "Verified by Admin" : "Pending Admin Audit"}
          </Badge>
        </div>
        <p className="text-body-sm text-secondary tabular-nums">
          Amount paid:{" "}
          <strong className="text-primary">
            {formatRupees(job.latest_payment.total_amount)}
          </strong>{" "}
          · UTR:{" "}
          <strong className="text-primary">
            {job.latest_payment.utr_number ?? "—"}
          </strong>
        </p>
      </section>
    );
  }

  // Only render payment workflow when work_completed or payment_failed
  if (job.status !== "work_completed" && job.status !== "payment_failed") {
    return null;
  }

  // 2. Manual UTR verification awaiting admin decision
  if (
    job.status === "work_completed" &&
    job.latest_payment?.payment_method === "direct_upi_utr" &&
    job.latest_payment.status === "pending" &&
    job.latest_payment.upi_verification_status === "pending_verification"
  ) {
    return (
      <section
        data-testid="customer-upi-pending-card"
        className="rounded-lg bg-warning-container text-on-warning-container p-md md:p-lg border border-warning flex flex-col gap-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <h2 className="text-h2 font-semibold">
            UPI Payment Under Verification
          </h2>
          <Badge variant="warning">Pending Admin Review</Badge>
        </div>
        <p className="text-body-sm">
          We received your 12-digit UTR{" "}
          <strong className="tabular-nums">{job.latest_payment.utr_number}</strong>{" "}
          for{" "}
          <strong className="tabular-nums">
            {formatRupees(job.latest_payment.total_amount)}
          </strong>
          . This page refreshes automatically once our team verifies the transfer.
        </p>
      </section>
    );
  }

  const activeDirectUpi = initData?.direct_upi ?? null;

  return (
    <section
      data-testid="customer-payment-card"
      className="rounded-lg bg-surface p-md md:p-lg border border-primary flex flex-col gap-md"
    >
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <div className="flex flex-col gap-xs">
          <h2 className="text-h2 font-semibold text-primary">
            Complete Job Payment
          </h2>
          <p className="text-body-sm text-secondary">
            Pay safely after inspection to start your warranty hold window.
          </p>
        </div>
        <div className="text-right">
          <span className="text-label-sm font-semibold text-secondary block">
            AGREED JOB TOTAL
          </span>
          <span className="text-money font-bold text-primary tabular-nums">
            {formatRupees(baseAmountRupees)}
          </span>
        </div>
      </div>

      {job.status === "payment_failed" ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>
            {job.latest_payment?.upi_rejection_reason
              ? `Previous UPI UTR rejected: ${job.latest_payment.upi_rejection_reason}. Please submit a fresh payment.`
              : "Previous payment failed. Please retry payment below."}
          </span>
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {successMsg ? (
        <div className="rounded-md bg-success-container text-on-success-container p-sm border border-success text-body-sm font-semibold flex items-center gap-xs">
          <CheckIcon aria-hidden="true" />
          <span>{successMsg}</span>
        </div>
      ) : null}

      {/* Gateway tabs when both Direct UPI and Razorpay Checkout are enabled */}
      {publicSettings.active_payment_gateway === "auto" && razorpayEnabled ? (
        <div className="flex flex-wrap gap-sm">
          <button
            type="button"
            onClick={() => setSelectedTab("direct_upi_utr")}
            className={`min-h-tap-min px-md py-sm rounded-md border text-label-lg font-semibold ${
              effectiveTab === "direct_upi_utr"
                ? "bg-primary text-on-primary border-primary"
                : "bg-surface text-primary border-border hover:bg-subtle"
            }`}
          >
            Pay via UPI QR &amp; UTR (0% Fee)
          </button>
          <button
            type="button"
            onClick={() => setSelectedTab("razorpay")}
            className={`min-h-tap-min px-md py-sm rounded-md border text-label-lg font-semibold ${
              effectiveTab === "razorpay"
                ? "bg-primary text-on-primary border-primary"
                : "bg-surface text-primary border-border hover:bg-subtle"
            }`}
          >
            Pay Online (Razorpay)
          </button>
        </div>
      ) : null}

      {effectiveTab === "direct_upi_utr" ? (
        <div className="flex flex-col gap-md">
          {/* Merchant VPA & UPI adjustment summary before/after generating QR */}
          <div className="rounded-md bg-subtle border border-border p-md flex flex-col sm:flex-row sm:items-center justify-between gap-sm">
            <div className="flex flex-col gap-xs min-w-0">
              <span className="text-label-sm font-semibold text-secondary">
                PAY TO MERCHANT UPI ID
              </span>
              <span
                data-testid="customer-merchant-upi-vpa"
                className="text-body-md font-bold text-primary break-all"
              >
                {activeDirectUpi?.merchant_vpa ?? publicSettings.merchant_upi_vpa}
              </span>
              <span className="text-body-sm text-secondary">
                Payee:{" "}
                {activeDirectUpi?.payee_name ?? publicSettings.merchant_payee_name}
                {previewUpiCalc && previewUpiCalc.adjustmentPaise !== 0
                  ? ` · QR Payable: ${formatRupeesFromPaise(previewUpiCalc.adjustedTotalPaise)} (${
                      previewUpiCalc.adjustmentPaise > 0 ? "+" : "-"
                    }${formatRupeesFromPaise(Math.abs(previewUpiCalc.adjustmentPaise))})`
                  : previewUpiCalc
                    ? ` · QR Payable: ${formatRupeesFromPaise(previewUpiCalc.adjustedTotalPaise)}`
                    : ""}
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                void handleCopyVpa(
                  activeDirectUpi?.merchant_vpa ?? publicSettings.merchant_upi_vpa
                )
              }
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral shrink-0"
            >
              {copiedVpa ? "Copied VPA" : "Copy UPI ID"}
            </button>
          </div>

          {!activeDirectUpi ? (
            <button
              type="button"
              data-testid="generate-upi-qr-btn"
              disabled={loadingInit}
              onClick={() => void handlePrepareCheckout()}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full sm:w-auto"
            >
              {loadingInit
                ? "Generating Scannable UPI QR..."
                : "Generate Scannable UPI QR & Pay"}
            </button>
          ) : (
            <div className="flex flex-col gap-md">
              {/* QR Display Card */}
              <div className="rounded-lg bg-subtle border border-border p-md flex flex-col items-center gap-sm text-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  data-testid="upi-qr-image"
                  src={activeDirectUpi.qr_data_url}
                  alt="Direct UPI Payment QR Code"
                  width={200}
                  height={200}
                  className="rounded-md bg-surface border border-border p-xs"
                />
                <span className="text-money font-bold text-primary tabular-nums">
                  {formatRupees(activeDirectUpi.amount)}
                </span>
                {activeDirectUpi.upi_adjustment_amount !== 0 ? (
                  <span className="text-body-sm text-secondary tabular-nums">
                    Job total {formatRupees(activeDirectUpi.base_job_amount)}{" "}
                    {activeDirectUpi.upi_adjustment_amount > 0 ? "+" : "-"}{" "}
                    {formatRupees(Math.abs(activeDirectUpi.upi_adjustment_amount))}{" "}
                    UPI adjustment
                  </span>
                ) : null}
                <span className="text-body-sm text-secondary">
                  Scan with Google Pay, PhonePe, Paytm, or BHIM
                </span>
                <a
                  data-testid="upi-deep-link"
                  href={activeDirectUpi.upi_uri}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-neutral w-full sm:w-auto"
                >
                  Open UPI App to Pay
                </a>
              </div>

              <div className="rounded-md bg-subtle border border-border p-sm text-body-sm text-secondary">
                Manual verification enforced: submitting your 12-digit UTR queues your payment for admin verification before unlocking payouts and warranty protection.
              </div>

              {/* 12-digit UTR Form */}
              <form
                onSubmit={(e) => void handleSubmitUtr(e)}
                className="flex flex-col gap-sm"
              >
                <div className="flex flex-col gap-xs">
                  <label
                    htmlFor="upi-utr-input"
                    className="text-label-sm font-semibold text-primary"
                  >
                    Enter 12-Digit UPI Ref / UTR Number *
                  </label>
                  <input
                    id="upi-utr-input"
                    data-testid="upi-utr-input"
                    type="text"
                    inputMode="numeric"
                    maxLength={12}
                    required
                    value={utrNumber}
                    onChange={(e) =>
                      setUtrNumber(e.target.value.replace(/\D/g, ""))
                    }
                    placeholder="e.g. 429183746512"
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md font-semibold text-primary tabular-nums"
                  />
                </div>

                <div className="flex flex-col gap-xs">
                  <label
                    htmlFor="upi-payer-vpa-input"
                    className="text-label-sm font-semibold text-primary"
                  >
                    Your UPI ID / Payer VPA (optional)
                  </label>
                  <input
                    id="upi-payer-vpa-input"
                    data-testid="upi-payer-vpa-input"
                    type="text"
                    value={payerVpa}
                    onChange={(e) => setPayerVpa(e.target.value)}
                    placeholder="yourname@okaxis"
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                  />
                </div>

                <button
                  type="submit"
                  data-testid="submit-upi-utr-btn"
                  disabled={submittingUtr || utrNumber.trim().length !== 12}
                  className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full sm:w-auto"
                >
                  {submittingUtr
                    ? "Verifying & Submitting UTR..."
                    : "Submit 12-Digit UTR & Confirm"}
                </button>
              </form>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-sm">
          {!razorpayEnabled ? (
            <div
              data-testid="razorpay-unavailable-banner"
              className="rounded-md bg-warning-container text-on-warning-container border border-warning p-md text-body-sm font-semibold"
            >
              Online Razorpay checkout is disabled until live checkout keys are configured. Ask Company Admin to enable Direct UPI QR or configure Razorpay keys.
            </div>
          ) : !initData?.gateway_order ? (
            <button
              type="button"
              disabled={loadingInit}
              onClick={() => void handlePrepareCheckout()}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
            >
              {loadingInit
                ? "Initializing Checkout..."
                : "Continue to Razorpay Checkout"}
            </button>
          ) : (
            <div className="rounded-md bg-subtle border border-border p-md flex flex-col gap-sm">
              <div className="flex flex-col gap-xs">
                <span className="text-label-sm font-semibold text-secondary">
                  RAZORPAY CHECKOUT READY
                </span>
                <span className="text-body-md font-semibold text-primary tabular-nums">
                  Order ID: {initData.gateway_order.id} ·{" "}
                  {formatRupeesFromPaise(initData.gateway_order.amount)}
                </span>
              </div>
              <button
                type="button"
                data-testid="razorpay-checkout-launch-btn"
                disabled={openingCheckout}
                onClick={() => void handleOpenRazorpayCheckout()}
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
              >
                {openingCheckout
                  ? "Opening Razorpay..."
                  : `Pay ${formatRupeesFromPaise(initData.gateway_order.amount)} with Razorpay`}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
