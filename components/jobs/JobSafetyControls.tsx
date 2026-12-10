"use client";

import React, { useState } from "react";
import { STORAGE_CONFIG } from "@/lib/config";
import { stripImageExifToFile } from "@/lib/client-image";
import { AlertIcon, ShieldIcon } from "@/components/shell/Icons";
import type { SafeJobDto } from "@/lib/api/handlers/jobs";

type ActiveSheet = "none" | "claim" | "dispute" | "sos";

async function uploadJobEvidencePhoto(
  jobId: string,
  purpose: "claim_photo" | "dispute_evidence",
  file: File
): Promise<string> {
  const cleanFile = await stripImageExifToFile(file);
  const mime = cleanFile.type.split(";")[0]?.trim().toLowerCase() ?? "image/jpeg";
  const presignRes = await fetch("/api/uploads/presign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      job_id: jobId,
      purpose,
      content_type: mime,
      size: cleanFile.size,
    }),
  });

  const presignData = (await presignRes.json()) as {
    upload_url?: string;
    object_key?: string;
    error?: { message?: string };
  };

  if (!presignRes.ok || !presignData.upload_url || !presignData.object_key) {
    throw new Error(
      presignData.error?.message ?? "Failed to create upload URL."
    );
  }

  const putRes = await fetch(presignData.upload_url, {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: cleanFile,
  });

  if (!putRes.ok) {
    throw new Error("Photo upload to storage failed.");
  }

  return presignData.object_key;
}

function validateEvidenceFile(file: File): string | null {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    !(STORAGE_CONFIG.allowedMimeTypes as readonly string[]).includes(mime)
  ) {
    return "Select a JPEG, PNG, or WebP photo.";
  }
  if (file.size <= 0 || file.size > STORAGE_CONFIG.uploadMaxBytes) {
    return "Photo must be under 5 MiB.";
  }
  return null;
}

export function JobSafetyControls({
  job,
  role,
  onJobUpdated,
}: {
  job: SafeJobDto;
  role: "customer" | "worker";
  onJobUpdated: () => Promise<void> | void;
}) {
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>("none");

  // Claim state
  const [claimReason, setClaimReason] = useState("");
  const [claimFile, setClaimFile] = useState<File | null>(null);
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);

  // Dispute state
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeFile, setDisputeFile] = useState<File | null>(null);
  const [disputeSubmitting, setDisputeSubmitting] = useState(false);
  const [disputeError, setDisputeError] = useState<string | null>(null);

  // SOS / Incident state
  const [incidentType, setIncidentType] = useState<
    "sos" | "safety" | "misconduct" | "fraud"
  >("sos");
  const [incidentDesc, setIncidentDesc] = useState("");
  const [incidentSubmitting, setIncidentSubmitting] = useState(false);
  const [incidentError, setIncidentError] = useState<string | null>(null);
  const [incidentNotice, setIncidentNotice] = useState<string | null>(null);

  const canFileClaim =
    role === "customer" &&
    job.status === "paid_initial" &&
    !job.warranty_claim;

  const canOpenDispute =
    ((role === "customer" &&
      (job.status === "in_progress" ||
        job.status === "payment_failed" ||
        job.status === "rework_in_progress")) ||
      (role === "worker" &&
        (job.status === "in_progress" ||
          job.status === "rework_in_progress"))) &&
    (!job.dispute ||
      (job.dispute.status !== "open" && job.dispute.status !== "under_review"));

  async function handleSubmitClaim(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (claimSubmitting) return;
    const clean = claimReason.trim();
    if (!clean) {
      setClaimError("Describe the issue covered under your 48-hour warranty.");
      return;
    }

    setClaimSubmitting(true);
    setClaimError(null);
    try {
      let photoPath: string | undefined;
      if (claimFile) {
        photoPath = await uploadJobEvidencePhoto(job.id, "claim_photo", claimFile);
      }

      const res = await fetch(`/api/jobs/${job.id}/warranty-claims`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: clean,
          ...(photoPath ? { claim_photo_path: photoPath } : {}),
        }),
      });
      const payload = (await res.json()) as {
        claim_id?: string;
        error?: { message?: string };
      };
      if (!res.ok || !payload.claim_id) {
        setClaimError(
          payload.error?.message ?? "Unable to file warranty claim right now."
        );
        setClaimSubmitting(false);
        return;
      }

      setClaimReason("");
      setClaimFile(null);
      setActiveSheet("none");
      setClaimSubmitting(false);
      await onJobUpdated();
    } catch (err) {
      setClaimError(
        err instanceof Error ? err.message : "Network error while filing claim."
      );
      setClaimSubmitting(false);
    }
  }

  async function handleSubmitDispute(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (disputeSubmitting) return;
    const clean = disputeReason.trim();
    if (!clean) {
      setDisputeError("Provide a short explanation for this dispute.");
      return;
    }

    setDisputeSubmitting(true);
    setDisputeError(null);
    try {
      let evidencePath: string | undefined;
      if (disputeFile) {
        evidencePath = await uploadJobEvidencePhoto(
          job.id,
          "dispute_evidence",
          disputeFile
        );
      }

      const res = await fetch(`/api/jobs/${job.id}/disputes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: clean,
          ...(evidencePath ? { evidence_paths: [evidencePath] } : {}),
        }),
      });
      const payload = (await res.json()) as {
        dispute_id?: string;
        error?: { message?: string };
      };
      if (!res.ok || !payload.dispute_id) {
        setDisputeError(
          payload.error?.message ?? "Unable to open dispute right now."
        );
        setDisputeSubmitting(false);
        return;
      }

      setDisputeReason("");
      setDisputeFile(null);
      setActiveSheet("none");
      setDisputeSubmitting(false);
      await onJobUpdated();
    } catch (err) {
      setDisputeError(
        err instanceof Error
          ? err.message
          : "Network error while opening dispute."
      );
      setDisputeSubmitting(false);
    }
  }

  async function handleSubmitIncident(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (incidentSubmitting) return;
    setIncidentSubmitting(true);
    setIncidentError(null);

    try {
      const cleanDesc = incidentDesc.trim();
      const res = await fetch("/api/incidents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          incident_type: incidentType,
          job_id: job.id,
          ...(cleanDesc ? { description: cleanDesc } : {}),
          location: job.location,
        }),
      });
      const payload = (await res.json()) as {
        incident_id?: string;
        error?: { message?: string };
      };
      if (!res.ok || !payload.incident_id) {
        setIncidentError(
          payload.error?.message ?? "Unable to submit safety report."
        );
        setIncidentSubmitting(false);
        return;
      }

      setIncidentDesc("");
      setActiveSheet("none");
      setIncidentSubmitting(false);
      setIncidentNotice(
        "Safety incident logged with Operations for priority review."
      );
    } catch {
      setIncidentError("Network error while logging safety incident.");
      setIncidentSubmitting(false);
    }
  }

  return (
    <>
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
        <div className="flex flex-wrap items-center justify-between gap-sm">
          <div>
            <h2 className="text-h2 font-semibold text-primary">
              Warranty, Disputes &amp; Safety
            </h2>
            <p className="text-body-sm text-secondary mt-xs">
              48-hour workmanship warranty claims, dispute escalation, and safety reporting.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setIncidentType("safety");
              setIncidentError(null);
              setActiveSheet("sos");
            }}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
          >
            Report Safety Issue
          </button>
        </div>

        {incidentNotice ? (
          <div
            role="status"
            className="rounded-md bg-success-container text-on-success-container p-sm border border-success text-body-sm font-semibold flex items-center gap-xs"
          >
            <ShieldIcon aria-hidden="true" />
            <span>{incidentNotice}</span>
          </div>
        ) : null}

        {job.warranty_claim ? (
          <div
            data-testid="job-warranty-claim-summary"
            className="rounded-md bg-warning-container text-on-warning-container p-md border border-warning flex flex-col gap-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-xs">
              <span className="text-label-lg font-semibold">
                Warranty Claim
              </span>
              <span className="text-label-sm font-semibold uppercase">
                {job.warranty_claim.status}
              </span>
            </div>
            <p className="text-body-sm">{job.warranty_claim.reason}</p>
          </div>
        ) : null}

        {job.dispute ? (
          <div
            data-testid="job-dispute-summary"
            className="rounded-md bg-danger-container text-on-danger-container p-md border border-danger flex flex-col gap-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-xs">
              <span className="text-label-lg font-semibold">Job Dispute</span>
              <span className="text-label-sm font-semibold uppercase">
                {job.dispute.status}
              </span>
            </div>
            <p className="text-body-sm">{job.dispute.reason}</p>
            {job.dispute.resolution ? (
              <p className="text-body-sm font-semibold">
                Resolution: {job.dispute.resolution}
              </p>
            ) : null}
          </div>
        ) : null}

        {canFileClaim || canOpenDispute ? (
          <div className="flex flex-wrap gap-sm">
            {canFileClaim ? (
              <button
                type="button"
                onClick={() => {
                  setClaimError(null);
                  setActiveSheet("claim");
                }}
                className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
              >
                File Warranty Claim
              </button>
            ) : null}
            {canOpenDispute ? (
              <button
                type="button"
                onClick={() => {
                  setDisputeError(null);
                  setActiveSheet("dispute");
                }}
                className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold transition-colors w-full sm:w-auto"
              >
                Open Dispute
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* Fixed SOS Button per DESIGN.md (56px danger circle above tab bar) */}
      <button
        type="button"
        data-testid="job-sos-button"
        aria-label="Emergency SOS"
        onClick={() => {
          setIncidentType("sos");
          setIncidentError(null);
          setActiveSheet("sos");
        }}
        className="fixed bottom-[var(--sos-bottom-mobile)] md:bottom-[var(--spacing-lg)] right-[var(--spacing-md)] z-30 inline-flex items-center justify-center w-[var(--sos-size)] h-[var(--sos-size)] rounded-full bg-danger text-on-danger text-label-sm font-semibold border border-surface"
      >
        SOS
      </button>

      {/* Warranty Claim Sheet */}
      {activeSheet === "claim" ? (
        <div
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--scrim-backdrop)] p-0 md:p-md"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveSheet("none");
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="claim-dialog-title"
            className="w-full md:max-w-[var(--dialog-max-width)] rounded-t-lg md:rounded-lg bg-surface p-lg border border-border flex flex-col gap-md"
          >
            <h2 id="claim-dialog-title" className="text-h2 font-semibold text-primary">
              File 48-Hour Warranty Claim
            </h2>
            <p className="text-body-sm text-secondary">
              Freezes release of the 8% warranty hold while Operations reviews and schedules rework if approved.
            </p>
            <form
              onSubmit={(e) => void handleSubmitClaim(e)}
              className="flex flex-col gap-md"
            >
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="claim-reason-input"
                  className="text-label-lg font-semibold text-primary"
                >
                  Issue description
                </label>
                <textarea
                  id="claim-reason-input"
                  rows={3}
                  value={claimReason}
                  onChange={(e) => setClaimReason(e.target.value)}
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                  required
                />
              </div>

              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="claim-photo-input"
                  className="text-label-lg font-semibold text-primary"
                >
                  Supporting photo (optional)
                </label>
                <input
                  id="claim-photo-input"
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(e) => {
                    setClaimError(null);
                    const f = e.target.files?.[0] ?? null;
                    if (!f) {
                      setClaimFile(null);
                      return;
                    }
                    const err = validateEvidenceFile(f);
                    if (err) {
                      setClaimError(err);
                      setClaimFile(null);
                      return;
                    }
                    setClaimFile(f);
                  }}
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                />
              </div>

              {claimError ? (
                <div
                  role="alert"
                  className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold"
                >
                  {claimError}
                </div>
              ) : null}

              <div className="flex flex-col-reverse md:flex-row gap-sm justify-end">
                <button
                  type="button"
                  onClick={() => setActiveSheet("none")}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={claimSubmitting}
                  className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled w-full md:w-auto"
                >
                  {claimSubmitting ? "Submitting..." : "Submit Warranty Claim"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Open Dispute Sheet */}
      {activeSheet === "dispute" ? (
        <div
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--scrim-backdrop)] p-0 md:p-md"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveSheet("none");
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="dispute-dialog-title"
            className="w-full md:max-w-[var(--dialog-max-width)] rounded-t-lg md:rounded-lg bg-surface p-lg border border-border flex flex-col gap-md"
          >
            <h2 id="dispute-dialog-title" className="text-h2 font-semibold text-primary">
              Open Job Dispute
            </h2>
            <p className="text-body-sm text-secondary">
              Escalates this job to Operations with any supporting photo evidence for settlement review.
            </p>
            <form
              onSubmit={(e) => void handleSubmitDispute(e)}
              className="flex flex-col gap-md"
            >
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="dispute-reason-input"
                  className="text-label-lg font-semibold text-primary"
                >
                  Dispute reason
                </label>
                <textarea
                  id="dispute-reason-input"
                  rows={3}
                  value={disputeReason}
                  onChange={(e) => setDisputeReason(e.target.value)}
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                  required
                />
              </div>

              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="dispute-photo-input"
                  className="text-label-lg font-semibold text-primary"
                >
                  Evidence photo (optional)
                </label>
                <input
                  id="dispute-photo-input"
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(e) => {
                    setDisputeError(null);
                    const f = e.target.files?.[0] ?? null;
                    if (!f) {
                      setDisputeFile(null);
                      return;
                    }
                    const err = validateEvidenceFile(f);
                    if (err) {
                      setDisputeError(err);
                      setDisputeFile(null);
                      return;
                    }
                    setDisputeFile(f);
                  }}
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                />
              </div>

              {disputeError ? (
                <div
                  role="alert"
                  className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold"
                >
                  {disputeError}
                </div>
              ) : null}

              <div className="flex flex-col-reverse md:flex-row gap-sm justify-end">
                <button
                  type="button"
                  onClick={() => setActiveSheet("none")}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={disputeSubmitting}
                  className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold disabled:bg-disabled disabled:text-on-disabled w-full md:w-auto"
                >
                  {disputeSubmitting ? "Submitting..." : "Submit Dispute"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* SOS / Safety Report Confirmation Sheet */}
      {activeSheet === "sos" ? (
        <div
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--scrim-backdrop)] p-0 md:p-md"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveSheet("none");
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="sos-dialog-title"
            className="w-full md:max-w-[var(--dialog-max-width)] rounded-t-lg md:rounded-lg bg-surface p-lg border border-border flex flex-col gap-md"
          >
            <div className="flex items-center gap-xs text-danger">
              <AlertIcon aria-hidden="true" />
              <h2 id="sos-dialog-title" className="text-h2 font-semibold text-primary">
                Log Emergency SOS / Safety Incident
              </h2>
            </div>
            <p className="text-body-sm text-secondary">
              Logs a high-priority safety incident linked to this booking with Operations. If you are in immediate physical danger, please also call local emergency services (112).
            </p>
            <form
              onSubmit={(e) => void handleSubmitIncident(e)}
              className="flex flex-col gap-md"
            >
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="incident-type-select"
                  className="text-label-lg font-semibold text-primary"
                >
                  Incident category
                </label>
                <select
                  id="incident-type-select"
                  value={incidentType}
                  onChange={(e) =>
                    setIncidentType(
                      e.target.value as "sos" | "safety" | "misconduct" | "fraud"
                    )
                  }
                  className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                >
                  <option value="sos">SOS Emergency</option>
                  <option value="safety">Safety Concern</option>
                  <option value="misconduct">Misconduct</option>
                  <option value="fraud">Suspected Fraud</option>
                </select>
              </div>

              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="incident-desc-input"
                  className="text-label-lg font-semibold text-primary"
                >
                  Details (optional)
                </label>
                <textarea
                  id="incident-desc-input"
                  rows={2}
                  value={incidentDesc}
                  onChange={(e) => setIncidentDesc(e.target.value)}
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                />
              </div>

              {incidentError ? (
                <div
                  role="alert"
                  className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger text-body-sm font-semibold"
                >
                  {incidentError}
                </div>
              ) : null}

              <div className="flex flex-col-reverse md:flex-row gap-sm justify-end">
                <button
                  type="button"
                  onClick={() => setActiveSheet("none")}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
                >
                  Dismiss
                </button>
                <button
                  type="submit"
                  disabled={incidentSubmitting}
                  className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold disabled:bg-disabled disabled:text-on-disabled w-full md:w-auto"
                >
                  {incidentSubmitting ? "Logging..." : "Confirm Incident Report"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </>
  );
}
