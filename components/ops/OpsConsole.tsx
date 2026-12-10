"use client";

import React, { useMemo, useState } from "react";
import { formatRupees } from "@/lib/format";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
import { KpiCard } from "@/components/ui/KpiCard";
import { WhatsAppLinkerPanel } from "@/components/ops/WhatsAppLinkerPanel";
import type {
  OpsClaimDto,
  OpsDisputeDto,
  OpsIncidentDto,
} from "@/lib/api/handlers/ops";

type ActiveTab = "claims" | "disputes" | "incidents" | "whatsapp";

export function OpsConsole({
  initialClaims,
  initialDisputes,
  initialIncidents,
}: {
  initialClaims: OpsClaimDto[];
  initialDisputes: OpsDisputeDto[];
  initialIncidents: OpsIncidentDto[];
}) {
  const [activeTab, setActiveTab] = useState<ActiveTab>("claims");
  const [claims, setClaims] = useState<OpsClaimDto[]>(initialClaims);
  const [disputes, setDisputes] = useState<OpsDisputeDto[]>(initialDisputes);
  const [incidents, setIncidents] = useState<OpsIncidentDto[]>(initialIncidents);

  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [selectedWorkerByClaim, setSelectedWorkerByClaim] = useState<
    Record<string, string>
  >({});
  const [reworkCostByClaim, setReworkCostByClaim] = useState<
    Record<string, string>
  >({});
  const [resolutionByDispute, setResolutionByDispute] = useState<
    Record<string, string>
  >({});
  const [refundByDispute, setRefundByDispute] = useState<
    Record<string, string>
  >({});
  const [signedImages, setSignedImages] = useState<Record<string, string>>({});

  const kpis = useMemo(() => {
    const openClaims = claims.filter(
      (c) => c.status === "under_review" || c.status === "approved"
    ).length;
    const openDisputes = disputes.filter(
      (d) => d.status === "open" || d.status === "under_review"
    ).length;
    const activeIncidents = incidents.filter(
      (i) => i.status !== "resolved"
    ).length;
    const resolvedTotal =
      claims.filter(
        (c) => c.status === "rejected" || c.job_status === "closed"
      ).length +
      disputes.filter((d) => d.status === "resolved").length +
      incidents.filter((i) => i.status === "resolved").length;
    return { openClaims, openDisputes, activeIncidents, resolvedTotal };
  }, [claims, disputes, incidents]);

  async function refreshAllQueues() {
    const [cRes, dRes, iRes] = await Promise.all([
      fetch("/api/ops/claims", { method: "GET", cache: "no-store" }),
      fetch("/api/ops/disputes", { method: "GET", cache: "no-store" }),
      fetch("/api/ops/incidents", { method: "GET", cache: "no-store" }),
    ]);
    if (cRes.ok) setClaims((await cRes.json()) as OpsClaimDto[]);
    if (dRes.ok) setDisputes((await dRes.json()) as OpsDisputeDto[]);
    if (iRes.ok) setIncidents((await iRes.json()) as OpsIncidentDto[]);
  }

  async function handlePreviewEvidence(objectKey: string) {
    setActionError(null);
    try {
      const res = await fetch("/api/files/sign-read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ object_key: objectKey }),
      });
      const data = (await res.json()) as {
        url?: string;
        error?: { message?: string };
      };
      if (!res.ok || !data.url) {
        setActionError(
          data.error?.message ?? "Unable to generate signed preview link."
        );
        return;
      }
      setSignedImages((prev) => ({ ...prev, [objectKey]: data.url! }));
    } catch {
      setActionError("Network error while signing photo preview.");
    }
  }

  async function handleClaimDecision(
    claimId: string,
    decision: "approve" | "reject"
  ) {
    if (busyId) return;
    setBusyId(claimId);
    setActionError(null);
    setActionSuccess(null);

    try {
      const res = await fetch(`/api/ops/claims/${claimId}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      const data = (await res.json()) as {
        error?: { message?: string };
      };
      if (!res.ok) {
        setActionError(data.error?.message ?? "Failed to decide claim.");
        setBusyId(null);
        return;
      }
      await refreshAllQueues();
      setActionSuccess(
        decision === "approve"
          ? "Claim approved. Select a verified worker below to assign rework."
          : "Claim rejected. Warranty hold released to the original worker."
      );
    } catch {
      setActionError("Network error while deciding claim.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleAssignRework(claim: OpsClaimDto) {
    if (busyId) return;
    const workerId =
      selectedWorkerByClaim[claim.id] ||
      claim.eligible_workers[0]?.worker_id ||
      "";
    if (!workerId) {
      setActionError("No KYC-verified worker with required skill is available.");
      return;
    }

    setBusyId(claim.id);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(`/api/ops/claims/${claim.id}/assign-rework`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ worker_id: workerId }),
      });
      const data = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setActionError(data.error?.message ?? "Could not assign rework worker.");
        setBusyId(null);
        return;
      }
      await refreshAllQueues();
      setActionSuccess("Rework worker assigned and hold forfeited for rework.");
    } catch {
      setActionError("Network error while assigning rework.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleCompleteRework(claim: OpsClaimDto) {
    if (busyId) return;
    const rawCost = reworkCostByClaim[claim.id]?.trim();
    const parsedCost = rawCost ? Number(rawCost) : undefined;
    if (
      rawCost &&
      (parsedCost === undefined || !Number.isFinite(parsedCost) || parsedCost <= 0)
    ) {
      setActionError("Enter a valid positive rework cost in rupees.");
      return;
    }

    setBusyId(claim.id);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(`/api/ops/claims/${claim.id}/complete-rework`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          parsedCost !== undefined ? { rework_cost: parsedCost } : {}
        ),
      });
      const data = (await res.json()) as {
        rework_cost?: number;
        platform_topup?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        setActionError(data.error?.message ?? "Could not complete rework.");
        setBusyId(null);
        return;
      }
      await refreshAllQueues();
      setActionSuccess(
        `Rework closed (payout queued: ${formatRupees(data.rework_cost ?? 0)}, top-up: ${formatRupees(data.platform_topup ?? 0)}).`
      );
    } catch {
      setActionError("Network error while completing rework.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleResolveDispute(dispute: OpsDisputeDto) {
    if (busyId) return;
    const cleanResolution = (resolutionByDispute[dispute.id] ?? "").trim();
    if (!cleanResolution) {
      setActionError("Enter a resolution note before closing the dispute.");
      return;
    }

    const rawRefund = refundByDispute[dispute.id]?.trim();
    const parsedRefund = rawRefund ? Number(rawRefund) : undefined;
    if (
      rawRefund &&
      (parsedRefund === undefined ||
        !Number.isFinite(parsedRefund) ||
        parsedRefund <= 0)
    ) {
      setActionError("Refund amount must be positive in rupees.");
      return;
    }

    setBusyId(dispute.id);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(`/api/ops/disputes/${dispute.id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resolution: cleanResolution,
          ...(parsedRefund !== undefined ? { refund_amount: parsedRefund } : {}),
        }),
      });
      const data = (await res.json()) as {
        refund_id?: string | null;
        error?: { message?: string };
      };
      if (!res.ok) {
        setActionError(data.error?.message ?? "Could not resolve dispute.");
        setBusyId(null);
        return;
      }
      await refreshAllQueues();
      setActionSuccess(
        data.refund_id
          ? "Dispute resolved, customer refund queued, and job closed."
          : "Dispute resolved and job closed."
      );
    } catch {
      setActionError("Network error while resolving dispute.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleResolveIncident(
    incidentId: string,
    targetStatus: "investigating" | "resolved"
  ) {
    if (busyId) return;
    setBusyId(incidentId);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await fetch(`/api/ops/incidents/${incidentId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: targetStatus }),
      });
      const data = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setActionError(data.error?.message ?? "Failed to update incident.");
        setBusyId(null);
        return;
      }
      await refreshAllQueues();
      setActionSuccess(`Incident marked as ${targetStatus}.`);
    } catch {
      setActionError("Network error while updating incident.");
    } finally {
      setBusyId(null);
    }
  }

  function renderEvidencePreview(objectKey: string, label: string) {
    const signed = signedImages[objectKey];
    return (
      <div key={objectKey} className="flex flex-col gap-xs mt-xs">
        {signed ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={signed}
            alt={label}
            width={320}
            height={200}
            loading="lazy"
            className="rounded-sm border border-border w-full h-auto"
          />
        ) : (
          <button
            type="button"
            onClick={() => void handlePreviewEvidence(objectKey)}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-xs rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle w-full sm:w-auto"
          >
            Preview Photo Evidence
          </button>
        )}
      </div>
    );
  }

  function renderClaimActions(claim: OpsClaimDto) {
    if (claim.status === "under_review") {
      return (
        <div className="flex flex-wrap gap-sm">
          <button
            type="button"
            disabled={busyId === claim.id}
            onClick={() => void handleClaimDecision(claim.id, "approve")}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled w-full sm:w-auto"
          >
            Approve Claim
          </button>
          <button
            type="button"
            disabled={busyId === claim.id}
            onClick={() => void handleClaimDecision(claim.id, "reject")}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold disabled:bg-disabled disabled:text-on-disabled w-full sm:w-auto"
          >
            Reject Claim
          </button>
        </div>
      );
    }

    if (claim.status === "approved" && !claim.rework_worker_id) {
      const selected =
        selectedWorkerByClaim[claim.id] ||
        claim.eligible_workers[0]?.worker_id ||
        "";
      return (
        <div className="flex flex-col gap-sm">
          <label
            htmlFor={`rework-worker-${claim.id}`}
            className="text-label-sm font-semibold text-primary"
          >
            Assign Eligible Worker
          </label>
          <select
            id={`rework-worker-${claim.id}`}
            value={selected}
            onChange={(e) =>
              setSelectedWorkerByClaim((prev) => ({
                ...prev,
                [claim.id]: e.target.value,
              }))
            }
            className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
          >
            {claim.eligible_workers.length === 0 ? (
              <option value="">No eligible workers found</option>
            ) : (
              claim.eligible_workers.map((w) => (
                <option key={w.worker_id} value={w.worker_id}>
                  {w.full_name} ({w.skill_level})
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            disabled={busyId === claim.id || !selected}
            onClick={() => void handleAssignRework(claim)}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled w-full sm:w-auto"
          >
            Assign Rework
          </button>
        </div>
      );
    }

    if (
      claim.status === "approved" &&
      claim.rework_worker_id &&
      claim.job_status === "rework_in_progress"
    ) {
      const holdAmt = Number(claim.hold_amount ?? 0);
      const rawCost = reworkCostByClaim[claim.id]?.trim();
      const previewCost =
        rawCost && Number.isFinite(Number(rawCost)) && Number(rawCost) > 0
          ? Number(rawCost)
          : holdAmt;
      const previewTopup = Math.max(0, previewCost - holdAmt);
      const previewRetained = Math.max(0, holdAmt - previewCost);

      return (
        <div className="flex flex-col gap-sm">
          <label
            htmlFor={`rework-cost-${claim.id}`}
            className="text-label-sm font-semibold text-primary"
          >
            Rework Cost ₹ (default hold {formatRupees(holdAmt)})
          </label>
          <input
            id={`rework-cost-${claim.id}`}
            type="number"
            min="1"
            step="0.01"
            value={reworkCostByClaim[claim.id] ?? ""}
            onChange={(e) =>
              setReworkCostByClaim((prev) => ({
                ...prev,
                [claim.id]: e.target.value,
              }))
            }
            className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
          />
          <div className="rounded-md bg-subtle border border-border p-xs text-label-sm text-secondary tabular-nums flex flex-wrap gap-sm">
            <span>Hold: {formatRupees(holdAmt)}</span>
            <span>Top-up: {formatRupees(previewTopup)}</span>
            <span>Retained: {formatRupees(previewRetained)}</span>
          </div>
          <button
            type="button"
            disabled={busyId === claim.id}
            onClick={() => void handleCompleteRework(claim)}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled w-full sm:w-auto"
          >
            Confirm Rework Complete
          </button>
        </div>
      );
    }

    return (
      <span className="inline-flex items-center gap-xs text-body-sm font-semibold text-secondary tabular-nums">
        <CheckIcon aria-hidden="true" />
        <span>
          {claim.rework_cost !== null
            ? `Settled (${formatRupees(claim.rework_cost)} / top-up ${formatRupees(claim.platform_topup)})`
            : `Finalized (${claim.status})`}
        </span>
      </span>
    );
  }

  function renderDisputeActions(dispute: OpsDisputeDto) {
    if (dispute.status === "open" || dispute.status === "under_review") {
      return (
        <div className="flex flex-col gap-sm">
          <label
            htmlFor={`dispute-resolution-${dispute.id}`}
            className="text-label-sm font-semibold text-primary"
          >
            Resolution decision note
          </label>
          <input
            id={`dispute-resolution-${dispute.id}`}
            type="text"
            value={resolutionByDispute[dispute.id] ?? ""}
            onChange={(e) =>
              setResolutionByDispute((prev) => ({
                ...prev,
                [dispute.id]: e.target.value,
              }))
            }
            className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
          />
          {dispute.paid_total !== null ? (
            <div className="flex flex-col gap-xs">
              <label
                htmlFor={`dispute-refund-${dispute.id}`}
                className="text-label-sm font-semibold text-primary"
              >
                Optional Refund ₹ (max {formatRupees(dispute.paid_total)})
              </label>
              <input
                id={`dispute-refund-${dispute.id}`}
                type="number"
                min="1"
                step="0.01"
                value={refundByDispute[dispute.id] ?? ""}
                onChange={(e) =>
                  setRefundByDispute((prev) => ({
                    ...prev,
                    [dispute.id]: e.target.value,
                  }))
                }
                className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
              />
            </div>
          ) : null}
          <button
            type="button"
            disabled={busyId === dispute.id}
            onClick={() => void handleResolveDispute(dispute)}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled w-full sm:w-auto"
          >
            Resolve Dispute
          </button>
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-xs text-body-sm text-secondary tabular-nums">
        <span className="font-semibold text-primary">
          {dispute.resolution ?? "Resolved"}
        </span>
        {dispute.refund_amount !== null ? (
          <span>Refund queued: {formatRupees(dispute.refund_amount)}</span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-lg">
      {/* Unresolved SOS Alert Banner */}
      {kpis.activeIncidents > 0 ? (
        <section
          role="region"
          aria-label="Active SOS alert"
          className="rounded-lg bg-danger-container text-on-danger-container border border-danger p-md flex flex-col sm:flex-row sm:items-center justify-between gap-sm"
        >
          <div className="flex items-center gap-sm">
            <AlertIcon aria-hidden="true" />
            <p className="text-body-sm font-semibold tabular-nums">
              {kpis.activeIncidents} active safety / SOS{" "}
              {kpis.activeIncidents === 1 ? "incident requires" : "incidents require"}{" "}
              immediate review.
            </p>
          </div>
          {activeTab !== "incidents" ? (
            <button
              type="button"
              onClick={() => setActiveTab("incidents")}
              className="inline-flex items-center justify-center min-h-tap-min px-md rounded-md bg-danger text-on-danger text-label-sm font-semibold shrink-0"
            >
              Jump to Incidents / SOS
            </button>
          ) : null}
        </section>
      ) : null}

      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div>
          <div className="flex items-center gap-xs text-primary">
            <ShieldIcon aria-hidden="true" />
            <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
              Operations Console
            </h1>
          </div>
          <p className="text-body-md text-secondary mt-xs">
            Review 48-hour warranty claims, assign manual rework, resolve disputes, and triage SOS incidents.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void refreshAllQueues()}
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto shrink-0"
        >
          Refresh Queues
        </button>
      </div>

      {/* 4-Card KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-md">
        <KpiCard
          label="Open Claims"
          value={String(kpis.openClaims)}
          accent={kpis.openClaims > 0 ? "warning" : "default"}
        />
        <KpiCard
          label="Open Disputes"
          value={String(kpis.openDisputes)}
          accent={kpis.openDisputes > 0 ? "warning" : "default"}
        />
        <KpiCard label="Active SOS" value={String(kpis.activeIncidents)} />
        <KpiCard
          label="Resolved Total"
          value={String(kpis.resolvedTotal)}
          accent={kpis.resolvedTotal > 0 ? "success" : "default"}
        />
      </div>

      {/* Queue Tabs */}
      <div
        role="tablist"
        aria-label="Operations queues"
        className="flex flex-wrap gap-sm"
      >
        {(
          [
            { id: "claims", label: `Warranty Claims (${claims.length})` },
            { id: "disputes", label: `Disputes (${disputes.length})` },
            { id: "incidents", label: `Incidents / SOS (${incidents.length})` },
            { id: "whatsapp", label: "WhatsApp OTP Linker" },
          ] as const
        ).map((tab) => {
          const isSelected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md border text-label-lg font-semibold tabular-nums transition-colors ${
                isSelected
                  ? "bg-tertiary text-on-tertiary border-tertiary"
                  : "bg-surface text-primary border-border hover:bg-subtle"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {actionError ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-md border border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {actionSuccess ? (
        <div
          role="status"
          className="rounded-md bg-success-container text-on-success-container p-md border border-success text-body-sm font-semibold flex items-center gap-xs"
        >
          <CheckIcon aria-hidden="true" />
          <span>{actionSuccess}</span>
        </div>
      ) : null}

      {/* CLAIMS QUEUE */}
      {activeTab === "claims" ? (
        claims.length === 0 ? (
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border">
            <p className="text-body-md text-secondary">No warranty claims found.</p>
          </section>
        ) : (
          <>
            {/* Mobile stacked cards (< md) */}
            <ul className="md:hidden flex flex-col gap-md list-none p-0 m-0">
              {claims.map((claim) => (
                <li key={claim.id}>
                  <article className="rounded-lg bg-surface p-md border border-border flex flex-col gap-sm">
                    <div className="flex flex-wrap items-center justify-between gap-xs">
                      <span className="text-h3 font-semibold text-primary">
                        {claim.service} · {claim.box_code}
                      </span>
                      <span className="rounded-full bg-warning-container text-on-warning-container border border-warning px-sm py-xs text-label-sm font-semibold uppercase">
                        {claim.status}
                      </span>
                    </div>
                    <p className="text-body-sm text-secondary tabular-nums">
                      Customer: {claim.customer_name} · Worker:{" "}
                      {claim.original_worker_name ?? "N/A"} · Hold:{" "}
                      {formatRupees(claim.hold_amount ?? 0)}
                    </p>
                    <p className="text-body-md text-primary">{claim.reason}</p>
                    {claim.claim_photo_path
                      ? renderEvidencePreview(
                          claim.claim_photo_path,
                          `Claim evidence for ${claim.box_code}`
                        )
                      : null}
                    {renderClaimActions(claim)}
                  </article>
                </li>
              ))}
            </ul>

            {/* Desktop/Tablet table (>= md) */}
            <div className="hidden md:block rounded-lg bg-surface border border-border overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border bg-subtle">
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Job / Service
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Reason &amp; Evidence
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Hold &amp; Status
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {claims.map((claim) => (
                    <tr key={claim.id} className="border-b border-border align-top">
                      <td className="p-md text-body-sm text-primary">
                        <div className="font-semibold">{claim.service}</div>
                        <div className="text-secondary tabular-nums">
                          Box {claim.box_code}
                        </div>
                        <div className="text-secondary mt-xs">
                          Cust: {claim.customer_name}
                        </div>
                        <div className="text-secondary">
                          Orig: {claim.original_worker_name ?? "N/A"}
                        </div>
                        {claim.rework_worker_name ? (
                          <div className="text-primary font-semibold">
                            Rework: {claim.rework_worker_name}
                          </div>
                        ) : null}
                      </td>
                      <td className="p-md text-body-sm text-primary">
                        <p className="m-0">{claim.reason}</p>
                        {claim.claim_photo_path
                          ? renderEvidencePreview(
                              claim.claim_photo_path,
                              `Claim evidence for ${claim.box_code}`
                            )
                          : null}
                      </td>
                      <td className="p-md text-body-sm text-primary tabular-nums">
                        <div className="font-semibold uppercase">
                          {claim.status}
                        </div>
                        <div className="text-secondary mt-xs">
                          Hold: {formatRupees(claim.hold_amount ?? 0)} (
                          {claim.hold_status ?? "none"})
                        </div>
                        <div className="text-secondary">
                          Job: {claim.job_status}
                        </div>
                      </td>
                      <td className="p-md">{renderClaimActions(claim)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )
      ) : null}

      {/* DISPUTES QUEUE */}
      {activeTab === "disputes" ? (
        disputes.length === 0 ? (
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border">
            <p className="text-body-md text-secondary">No disputes recorded.</p>
          </section>
        ) : (
          <>
            <ul className="md:hidden flex flex-col gap-md list-none p-0 m-0">
              {disputes.map((d) => (
                <li key={d.id}>
                  <article className="rounded-lg bg-surface p-md border border-border flex flex-col gap-sm">
                    <div className="flex flex-wrap items-center justify-between gap-xs">
                      <span className="text-h3 font-semibold text-primary">
                        {d.service} · {d.box_code}
                      </span>
                      <span className="rounded-full bg-danger-container text-on-danger-container border border-danger px-sm py-xs text-label-sm font-semibold uppercase">
                        {d.status}
                      </span>
                    </div>
                    <p className="text-body-sm text-secondary">
                      Opened by {d.opened_by_name} · Cust: {d.customer_name}
                    </p>
                    <p className="text-body-md text-primary">{d.reason}</p>
                    {d.evidence_paths.map((k) =>
                      renderEvidencePreview(k, `Dispute evidence for ${d.box_code}`)
                    )}
                    {renderDisputeActions(d)}
                  </article>
                </li>
              ))}
            </ul>

            <div className="hidden md:block rounded-lg bg-surface border border-border overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border bg-subtle">
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Job / Parties
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Reason &amp; Evidence
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Status
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Resolution
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {disputes.map((d) => (
                    <tr key={d.id} className="border-b border-border align-top">
                      <td className="p-md text-body-sm text-primary">
                        <div className="font-semibold">{d.service}</div>
                        <div className="text-secondary tabular-nums">
                          Box {d.box_code}
                        </div>
                        <div className="text-secondary mt-xs">
                          By: {d.opened_by_name}
                        </div>
                        <div className="text-secondary">
                          Cust: {d.customer_name}
                        </div>
                      </td>
                      <td className="p-md text-body-sm text-primary">
                        <p className="m-0">{d.reason}</p>
                        {d.evidence_paths.map((k) =>
                          renderEvidencePreview(
                            k,
                            `Dispute evidence for ${d.box_code}`
                          )
                        )}
                      </td>
                      <td className="p-md text-body-sm text-primary">
                        <span className="font-semibold uppercase">
                          {d.status}
                        </span>
                        <div className="text-secondary mt-xs">
                          Job: {d.job_status}
                        </div>
                      </td>
                      <td className="p-md">{renderDisputeActions(d)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )
      ) : null}

      {/* INCIDENTS QUEUE */}
      {activeTab === "incidents" ? (
        incidents.length === 0 ? (
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border">
            <p className="text-body-md text-secondary">No incidents logged.</p>
          </section>
        ) : (
          <>
            <ul className="md:hidden flex flex-col gap-md list-none p-0 m-0">
              {incidents.map((inc) => (
                <li key={inc.id}>
                  <article className="rounded-lg bg-surface p-md border border-border flex flex-col gap-sm">
                    <div className="flex flex-wrap items-center justify-between gap-xs">
                      <span className="text-h3 font-semibold text-primary uppercase">
                        {inc.incident_type}
                      </span>
                      <span className="rounded-full bg-warning-container text-on-warning-container border border-warning px-sm py-xs text-label-sm font-semibold uppercase">
                        {inc.status}
                      </span>
                    </div>
                    <p className="text-body-sm text-secondary">
                      Reporter: {inc.reporter_name}
                      {inc.box_code ? ` · Box ${inc.box_code}` : ""}
                    </p>
                    {inc.description ? (
                      <p className="text-body-md text-primary">
                        {inc.description}
                      </p>
                    ) : null}
                    {inc.status !== "resolved" ? (
                      <div className="flex flex-wrap gap-sm">
                        {inc.status === "open" ? (
                          <button
                            type="button"
                            disabled={busyId === inc.id}
                            onClick={() =>
                              void handleResolveIncident(inc.id, "investigating")
                            }
                            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full sm:w-auto"
                          >
                            Mark Investigating
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busyId === inc.id}
                          onClick={() =>
                            void handleResolveIncident(inc.id, "resolved")
                          }
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
                        >
                          Resolve Incident
                        </button>
                      </div>
                    ) : null}
                  </article>
                </li>
              ))}
            </ul>

            <div className="hidden md:block rounded-lg bg-surface border border-border overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border bg-subtle">
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Type &amp; Reporter
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Description &amp; Coordinates
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Status
                    </th>
                    <th className="p-md text-label-sm font-semibold text-secondary">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {incidents.map((inc) => (
                    <tr key={inc.id} className="border-b border-border align-top">
                      <td className="p-md text-body-sm text-primary">
                        <div className="font-semibold uppercase">
                          {inc.incident_type}
                        </div>
                        <div className="text-secondary mt-xs">
                          By: {inc.reporter_name}
                        </div>
                        {inc.box_code ? (
                          <div className="text-secondary tabular-nums">
                            Box {inc.box_code}
                          </div>
                        ) : null}
                      </td>
                      <td className="p-md text-body-sm text-primary">
                        <p className="m-0">
                          {inc.description ?? "No details provided"}
                        </p>
                        {inc.location ? (
                          <div className="text-secondary mt-xs tabular-nums">
                            Location: {inc.location.lat.toFixed(4)},{" "}
                            {inc.location.lng.toFixed(4)}
                          </div>
                        ) : null}
                      </td>
                      <td className="p-md text-body-sm text-primary uppercase font-semibold">
                        {inc.status}
                      </td>
                      <td className="p-md">
                        {inc.status !== "resolved" ? (
                          <div className="flex flex-wrap gap-sm">
                            {inc.status === "open" ? (
                              <button
                                type="button"
                                disabled={busyId === inc.id}
                                onClick={() =>
                                  void handleResolveIncident(
                                    inc.id,
                                    "investigating"
                                  )
                                }
                                className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle"
                              >
                                Mark Investigating
                              </button>
                            ) : null}
                            <button
                              type="button"
                              disabled={busyId === inc.id}
                              onClick={() =>
                                void handleResolveIncident(inc.id, "resolved")
                              }
                              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-sm font-semibold hover:bg-tertiary-container"
                            >
                              Resolve Incident
                            </button>
                          </div>
                        ) : (
                          <span className="text-body-sm text-secondary">
                            Resolved
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )
      ) : null}

      {activeTab === "whatsapp" ? <WhatsAppLinkerPanel /> : null}
    </div>
  );
}
