"use client";

import React, { useEffect, useMemo, useState } from "react";
import { formatRupees, formatRupeesFromPaise, rupeesToPaise } from "@/lib/format";
import {
  buildUpiPaymentUri,
  computeUpiAdjustedPaise,
  generateUpiQrDataUrl,
  isValidUpiVpa,
  type PaymentGatewayMode,
} from "@/lib/payments/upi-qr";
import { Badge } from "@/components/ui/Badge";
import { Card, SectionHeader } from "@/components/ui/Card";
import { AlertIcon, CheckIcon } from "@/components/shell/Icons";
import type { AdminJobDto, AdminPaymentDto } from "@/lib/api/handlers/admin";
import type { PlatformSettingsDto } from "@/lib/platform-settings-types";

const PAYABLE_OR_EDITABLE_STATUSES = new Set([
  "open",
  "assigned",
  "arrived_on_site",
  "in_progress",
  "price_revision_pending",
  "work_completed",
  "payment_failed",
]);

function upiVerificationBadgeVariant(
  status: string | null
): "success" | "warning" | "danger" | "neutral" {
  switch (status) {
    case "verified":
      return "success";
    case "pending_verification":
      return "warning";
    case "rejected":
      return "danger";
    default:
      return "neutral";
  }
}

export function AdminUpiPanel({
  settings,
  payments,
  jobs,
  busyKey,
  onBusyChange,
  onStatusMessage,
  onRefreshOverview,
}: {
  settings: PlatformSettingsDto;
  payments: AdminPaymentDto[];
  jobs: AdminJobDto[];
  busyKey: string | null;
  onBusyChange: (key: string | null) => void;
  onStatusMessage: (error: string | null, success: string | null) => void;
  onRefreshOverview: () => Promise<void>;
}) {
  // Merchant UPI & QR pricing draft
  const [merchantVpa, setMerchantVpa] = useState(settings.merchant_upi_vpa);
  const [payeeName, setPayeeName] = useState(settings.merchant_payee_name);
  const [gatewayMode, setGatewayMode] = useState<PaymentGatewayMode>(
    settings.active_payment_gateway
  );
  const [upiAdjustmentBps, setUpiAdjustmentBps] = useState(
    String(settings.upi_adjustment_bps)
  );

  // Live QR preview state
  const [previewBaseRupees, setPreviewBaseRupees] = useState("500");
  const [previewQrUrl, setPreviewQrUrl] = useState<string | null>(null);

  // UTR verification queue state
  const [utrFilter, setUtrFilter] = useState<
    "all" | "pending_verification" | "verified" | "rejected"
  >("pending_verification");
  const [notesByPayment, setNotesByPayment] = useState<Record<string, string>>(
    {}
  );

  // Per-job QR price override unsaved edits only (defaults derive from refreshed jobs prop)
  const [priceByJob, setPriceByJob] = useState<Record<string, string>>({});
  const [reasonByJob, setReasonByJob] = useState<Record<string, string>>({});

  const parsedBps = useMemo(() => {
    const n = Number.parseInt(upiAdjustmentBps, 10);
    if (!Number.isInteger(n)) return 0;
    return Math.max(-5000, Math.min(5000, n));
  }, [upiAdjustmentBps]);

  const previewCalc = useMemo(() => {
    try {
      const basePaise = rupeesToPaise(previewBaseRupees);
      if (basePaise <= 0) return null;
      const calc = computeUpiAdjustedPaise(basePaise, parsedBps);
      if (!isValidUpiVpa(merchantVpa) || !payeeName.trim()) {
        return { ...calc, upiUri: null };
      }
      const upiUri = buildUpiPaymentUri({
        merchantVpa: merchantVpa.trim(),
        payeeName: payeeName.trim(),
        amountPaise: calc.adjustedTotalPaise,
        transactionRef: "ADMINPREVIEW01",
        transactionNote: "Giggs UPI QR Preview",
      });
      return { ...calc, upiUri };
    } catch {
      return null;
    }
  }, [previewBaseRupees, parsedBps, merchantVpa, payeeName]);

  useEffect(() => {
    let cancelled = false;
    const uri = previewCalc?.upiUri;
    if (!uri) {
      return;
    }
    void generateUpiQrDataUrl(uri)
      .then((url) => {
        if (!cancelled) {
          setPreviewQrUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewQrUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [previewCalc?.upiUri]);

  const upiPayments = useMemo(() => {
    return payments.filter((p) => {
      const isUpi = p.payment_method === "direct_upi_utr" || p.utr_number !== null;
      if (!isUpi) return false;
      if (utrFilter === "all") return true;
      return p.upi_verification_status === utrFilter;
    });
  }, [payments, utrFilter]);

  const editableJobs = useMemo(
    () => jobs.filter((j) => PAYABLE_OR_EDITABLE_STATUSES.has(j.status)),
    [jobs]
  );

  async function handleSaveUpiSettings(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;

    if (!isValidUpiVpa(merchantVpa)) {
      onStatusMessage(
        "Enter a valid Merchant UPI ID (e.g. giggs@okaxis).",
        null
      );
      return;
    }
    if (!payeeName.trim()) {
      onStatusMessage("Merchant Payee Name cannot be empty.", null);
      return;
    }
    const bpsInt = Number.parseInt(upiAdjustmentBps, 10);
    if (!Number.isInteger(bpsInt) || bpsInt < -5000 || bpsInt > 5000) {
      onStatusMessage(
        "UPI QR price adjustment must be an integer between -5000 bps (-50%) and 5000 bps (+50%).",
        null
      );
      return;
    }

    onBusyChange("save-upi");
    onStatusMessage(null, null);
    try {
      const res = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchant_upi_vpa: merchantVpa.trim(),
          merchant_payee_name: payeeName.trim(),
          active_payment_gateway: gatewayMode,
          upi_auto_confirm: false,
          upi_adjustment_bps: bpsInt,
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        onStatusMessage(
          body.error?.message ?? "Failed to update UPI gateway settings.",
          null
        );
        return;
      }
      await onRefreshOverview();
      onStatusMessage(
        null,
        `Saved UPI settings (${merchantVpa.trim()}, gateway: ${gatewayMode}).`
      );
    } catch {
      onStatusMessage("Network error while updating UPI gateway settings.", null);
    } finally {
      onBusyChange(null);
    }
  }

  async function handleVerifyUtr(
    paymentId: string,
    decision: "verified" | "rejected"
  ) {
    if (busyKey) return;
    onBusyChange(`utr-${paymentId}`);
    onStatusMessage(null, null);
    try {
      const res = await fetch(`/api/admin/payments/${paymentId}/verify-upi`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision,
          notes: notesByPayment[paymentId]?.trim() || null,
        }),
      });
      const body = (await res.json()) as {
        error?: { message?: string };
        job_status?: string;
      };
      if (!res.ok) {
        onStatusMessage(
          body.error?.message ?? `Could not mark payment as ${decision}.`,
          null
        );
        return;
      }
      await onRefreshOverview();
      onStatusMessage(
        null,
        `UPI payment marked ${decision} (job status: ${body.job_status ?? "updated"}).`
      );
    } catch {
      onStatusMessage("Network error while verifying UPI payment.", null);
    } finally {
      onBusyChange(null);
    }
  }

  async function handleUpdateJobPrice(jobId: string) {
    if (busyKey) return;
    const targetJob = jobs.find((j) => j.id === jobId);
    const raw =
      priceByJob[jobId] ??
      (targetJob ? String(targetJob.final_price ?? targetJob.base_price) : "");
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) {
      onStatusMessage("Enter a positive rupee amount for the job QR price.", null);
      return;
    }

    onBusyChange(`job-price-${jobId}`);
    onStatusMessage(null, null);
    try {
      const res = await fetch(`/api/admin/jobs/${jobId}/price`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          final_price: num,
          reason: reasonByJob[jobId]?.trim() || null,
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        onStatusMessage(
          body.error?.message ?? "Could not update job QR price.",
          null
        );
        return;
      }
      await onRefreshOverview();
      setPriceByJob((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
      setReasonByJob((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
      onStatusMessage(null, `Updated job QR price to ${formatRupees(num)}.`);
    } catch {
      onStatusMessage("Network error while updating job QR price.", null);
    } finally {
      onBusyChange(null);
    }
  }

  return (
    <div className="flex flex-col gap-lg">
      {/* Row 1: Merchant UPI Config + Live QR Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start">
        <Card className="lg:col-span-7 flex flex-col gap-md">
          <SectionHeader
            eyebrow="Direct UPI Gateway"
            title="Merchant UPI ID, Gateway Mode & QR Pricing"
            description="Change the receiving Merchant UPI VPA, Payee Name, gateway mode, auto-confirm behavior, and global UPI discount or surcharge anytime."
          />

          <form
            onSubmit={(e) => void handleSaveUpiSettings(e)}
            className="flex flex-col gap-md"
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="admin-merchant-upi-vpa"
                  className="text-label-sm font-semibold text-primary"
                >
                  Merchant UPI ID (VPA)
                </label>
                <input
                  id="admin-merchant-upi-vpa"
                  data-testid="admin-merchant-upi-vpa"
                  type="text"
                  required
                  value={merchantVpa}
                  onChange={(e) => setMerchantVpa(e.target.value)}
                  placeholder="giggs@okaxis"
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="admin-merchant-payee-name"
                  className="text-label-sm font-semibold text-primary"
                >
                  Merchant Payee Name
                </label>
                <input
                  id="admin-merchant-payee-name"
                  data-testid="admin-merchant-payee-name"
                  type="text"
                  required
                  value={payeeName}
                  onChange={(e) => setPayeeName(e.target.value)}
                  placeholder="Giggs Home Services"
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="admin-payment-gateway"
                  className="text-label-sm font-semibold text-primary"
                >
                  Active Customer Payment Gateway
                </label>
                <select
                  id="admin-payment-gateway"
                  data-testid="admin-payment-gateway"
                  value={gatewayMode}
                  onChange={(e) =>
                    setGatewayMode(e.target.value as PaymentGatewayMode)
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                >
                  <option value="auto">Auto (Direct UPI QR + Razorpay)</option>
                  <option value="direct_upi_utr">
                    Direct UPI QR &amp; UTR Only (0% Fee)
                  </option>
                  <option value="razorpay">Razorpay Checkout Only</option>
                </select>
              </div>

              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="admin-upi-adj-bps"
                  className="text-label-sm font-semibold text-primary"
                >
                  UPI QR Price Adjustment (bps, -5000 to +5000)
                </label>
                <input
                  id="admin-upi-adj-bps"
                  data-testid="admin-upi-adj-bps"
                  type="number"
                  min={-5000}
                  max={5000}
                  step={50}
                  value={upiAdjustmentBps}
                  onChange={(e) => setUpiAdjustmentBps(e.target.value)}
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
                <div className="flex flex-wrap gap-xs">
                  {[
                    { label: "-5% Off", val: "-500" },
                    { label: "-2% Off", val: "-200" },
                    { label: "0% Exact", val: "0" },
                    { label: "+2% Fee", val: "200" },
                    { label: "+5% Fee", val: "500" },
                  ].map((preset) => (
                    <button
                      key={preset.val}
                      type="button"
                      onClick={() => setUpiAdjustmentBps(preset.val)}
                      className="px-sm py-xs rounded-md bg-subtle border border-border text-label-sm font-semibold text-primary hover:bg-neutral"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div
              data-testid="admin-upi-manual-policy"
              className="p-md rounded-md bg-subtle border border-border flex flex-wrap items-center justify-between gap-sm"
            >
              <div className="flex flex-col gap-xs">
                <span className="text-body-sm font-semibold text-primary">
                  Manual / Admin UTR Verification Enforced
                </span>
                <span className="text-label-sm text-secondary">
                  All 12-digit Direct UPI UTR submissions remain pending until verified by a company admin or reconciled webhook before settlement.
                </span>
              </div>
              <Badge variant="success">Fail-Closed</Badge>
            </div>

            <div>
              <button
                type="submit"
                data-testid="admin-save-upi-settings"
                disabled={busyKey !== null}
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
              >
                {busyKey === "save-upi"
                  ? "Saving UPI Config..."
                  : "Save UPI & QR Pricing"}
              </button>
            </div>
          </form>
        </Card>

        <Card className="lg:col-span-5 flex flex-col gap-md">
          <SectionHeader
            eyebrow="Live Preview"
            title="Live Customer QR Preview"
            description="Test exactly what customers see on checkout with your current UPI ID and adjustment bps."
          />

          <div className="flex flex-col gap-xs">
            <label
              htmlFor="admin-qr-preview-amount"
              className="text-label-sm font-semibold text-primary"
            >
              Sample Job Amount (₹)
            </label>
            <input
              id="admin-qr-preview-amount"
              type="number"
              min={1}
              step="1"
              value={previewBaseRupees}
              onChange={(e) => setPreviewBaseRupees(e.target.value)}
              className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
            />
          </div>

          <div className="rounded-lg bg-subtle border border-border p-md flex flex-col items-center gap-sm text-center">
            {previewCalc && previewCalc.upiUri && previewQrUrl ? (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={previewQrUrl}
                  alt="Admin live UPI QR preview"
                  width={180}
                  height={180}
                  className="rounded-md bg-surface border border-border p-xs"
                />
                <span className="text-money font-bold text-primary tabular-nums">
                  {formatRupeesFromPaise(previewCalc.adjustedTotalPaise)}
                </span>
                {previewCalc.adjustmentPaise !== 0 ? (
                  <span className="text-body-sm text-secondary tabular-nums">
                    Base {formatRupeesFromPaise(previewCalc.basePaise)}{" "}
                    {previewCalc.adjustmentPaise > 0 ? "+" : "-"}{" "}
                    {formatRupeesFromPaise(Math.abs(previewCalc.adjustmentPaise))}{" "}
                    ({parsedBps > 0 ? `+${parsedBps}` : parsedBps} bps)
                  </span>
                ) : null}
                <span className="text-label-sm font-semibold text-primary break-all">
                  {merchantVpa} · {payeeName}
                </span>
              </>
            ) : (
              <div className="flex items-center gap-xs text-warning text-body-sm font-semibold">
                <AlertIcon aria-hidden="true" />
                <span>Enter a valid VPA, payee name, and positive rupee amount.</span>
              </div>
            )}
          </div>
        </Card>
      </div>

      {/* Row 2: Direct UPI UTR Verification & Audit Queue */}
      <Card className="flex flex-col gap-md">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-sm">
          <SectionHeader
            eyebrow="Bank Reconciliation"
            title="Direct UPI UTR Verification Queue"
            description="Audit 12-digit UTR references submitted by customers. Rejecting a fraudulent UTR cancels queued payouts and reverts the job to payment_failed."
          />
          <div className="flex flex-wrap gap-xs shrink-0">
            {(
              [
                { id: "pending_verification", label: "Pending Audit" },
                { id: "verified", label: "Verified" },
                { id: "rejected", label: "Rejected" },
                { id: "all", label: "All UPI" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setUtrFilter(opt.id)}
                className={`min-h-tap-min px-md py-xs rounded-md text-label-sm font-semibold border ${
                  utrFilter === opt.id
                    ? "bg-primary text-on-primary border-primary"
                    : "bg-surface text-primary border-border hover:bg-subtle"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {upiPayments.length === 0 ? (
          <p className="text-body-md text-secondary">
            No Direct UPI payments match this filter.
          </p>
        ) : (
          <div className="flex flex-col gap-sm">
            {upiPayments.map((p) => {
              const status = p.upi_verification_status ?? "pending_verification";
              const isRejected = status === "rejected";
              const isVerified = status === "verified";
              return (
                <div
                  key={p.id}
                  data-testid={`admin-upi-row-${p.id}`}
                  className="rounded-md bg-subtle border border-border p-md flex flex-col gap-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-sm">
                    <div className="flex flex-wrap items-center gap-xs">
                      <Badge variant="neutral">{p.box_code}</Badge>
                      <span className="text-h3 font-semibold text-primary">
                        {p.customer_name}
                      </span>
                      <span className="text-money font-bold text-primary tabular-nums">
                        {formatRupees(p.total_amount)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-xs">
                      <Badge variant={upiVerificationBadgeVariant(status)}>
                        {status}
                      </Badge>
                      <Badge variant={p.status === "paid" ? "success" : "warning"}>
                        payment: {p.status}
                      </Badge>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-md text-body-sm text-secondary">
                    <span>
                      UTR:{" "}
                      <strong className="text-primary tabular-nums">
                        {p.utr_number ?? "—"}
                      </strong>
                    </span>
                    <span>Payer VPA: {p.payer_vpa ?? "Not provided"}</span>
                    {p.upi_adjustment_amount !== 0 ? (
                      <span>
                        UPI Adjustment: {formatRupees(p.upi_adjustment_amount)}
                      </span>
                    ) : null}
                  </div>

                  {p.upi_rejection_reason ? (
                    <p className="text-body-sm text-danger font-semibold">
                      Rejection reason: {p.upi_rejection_reason}
                    </p>
                  ) : null}

                  {!isRejected ? (
                    <div className="flex flex-col sm:flex-row gap-sm items-stretch sm:items-center pt-xs">
                      <input
                        type="text"
                        placeholder="Verification or rejection note (optional)"
                        value={notesByPayment[p.id] ?? ""}
                        onChange={(e) =>
                          setNotesByPayment((prev) => ({
                            ...prev,
                            [p.id]: e.target.value,
                          }))
                        }
                        className="flex-1 min-h-tap-min px-md rounded-md bg-surface border border-border text-body-sm text-primary"
                      />
                      {!isVerified ? (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleVerifyUtr(p.id, "verified")}
                          className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-success text-on-success text-label-sm font-semibold"
                        >
                          <CheckIcon aria-hidden="true" />
                          <span>Verify UTR</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => void handleVerifyUtr(p.id, "rejected")}
                        className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-sm font-semibold"
                      >
                        Reject UTR
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Row 3: Per-Job Pre-Payment QR Price Override */}
      <Card className="flex flex-col gap-md">
        <SectionHeader
          eyebrow="Per-Job QR Pricing"
          title="Modify Individual Job Final / QR Price"
          description="Override any unpaid active or completed job price before the customer pays. UPI discount/surcharge bps applies on top when paying via UPI QR."
        />

        {editableJobs.length === 0 ? (
          <p className="text-body-md text-secondary">
            No active or awaiting-payment jobs found.
          </p>
        ) : (
          <div className="flex flex-col gap-sm">
            {editableJobs.map((j) => {
              const currentPrice = j.final_price ?? j.base_price;
              const upiPreview = computeUpiAdjustedPaise(
                rupeesToPaise(currentPrice),
                parsedBps
              );
              return (
                <div
                  key={j.id}
                  data-testid={`admin-job-price-row-${j.id}`}
                  className="rounded-md bg-subtle border border-border p-md flex flex-col gap-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-sm">
                    <div className="flex flex-wrap items-center gap-xs">
                      <Badge variant="neutral">{j.box_code}</Badge>
                      <span className="text-h3 font-semibold text-primary">
                        {j.service_name}
                      </span>
                      <Badge variant="brand">{j.status}</Badge>
                    </div>
                    <div className="text-body-sm text-secondary tabular-nums">
                      Current: <strong className="text-primary">{formatRupees(currentPrice)}</strong>
                      {" · "}
                      QR Total:{" "}
                      <strong className="text-primary">
                        {formatRupeesFromPaise(upiPreview.adjustedTotalPaise)}
                      </strong>
                    </div>
                  </div>
                  <p className="text-body-sm text-secondary">
                    Customer: {j.customer_name} · Worker: {j.worker_name ?? "Unassigned"}
                  </p>
                  <div className="flex flex-col sm:flex-row gap-sm items-stretch sm:items-center">
                    <input
                      type="number"
                      min={1}
                      step="1"
                      aria-label={`Custom price for ${j.box_code}`}
                      value={priceByJob[j.id] ?? String(currentPrice)}
                      onChange={(e) =>
                        setPriceByJob((prev) => ({
                          ...prev,
                          [j.id]: e.target.value,
                        }))
                      }
                      className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums w-full sm:w-auto"
                    />
                    <input
                      type="text"
                      placeholder="Price override reason (optional)"
                      value={reasonByJob[j.id] ?? ""}
                      onChange={(e) =>
                        setReasonByJob((prev) => ({
                          ...prev,
                          [j.id]: e.target.value,
                        }))
                      }
                      className="flex-1 min-h-tap-min px-md rounded-md bg-surface border border-border text-body-sm text-primary"
                    />
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void handleUpdateJobPrice(j.id)}
                      className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-sm font-semibold hover:bg-tertiary-container"
                    >
                      {busyKey === `job-price-${j.id}`
                        ? "Updating..."
                        : "Set QR Price"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
