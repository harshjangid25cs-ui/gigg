"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { TERMINAL_JOB_STATUSES } from "@/lib/config";
import { formatRupees } from "@/lib/format";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
import type { SafeJobDto } from "@/lib/api/handlers/jobs";
import type { JobStatus } from "@/types/database";

const TERMINAL_SET = new Set<JobStatus>(TERMINAL_JOB_STATUSES);

const STEPPER_STEPS: ReadonlyArray<{
  id: string;
  label: string;
  statuses: readonly JobStatus[];
}> = [
  { id: "open", label: "Request placed", statuses: ["queued_for_drive", "open"] },
  { id: "assigned", label: "Worker assigned", statuses: ["assigned", "auto_assigned"] },
  { id: "arrived", label: "Arrived on site", statuses: ["arrived_on_site"] },
  {
    id: "in_progress",
    label: "Work in progress",
    statuses: ["in_progress", "price_revision_pending"],
  },
  {
    id: "completed",
    label: "Work completed",
    statuses: ["work_completed", "payment_failed", "paid_initial"],
  },
  { id: "closed", label: "Closed", statuses: ["closed"] },
];

const CANCELLABLE_CUSTOMER_STATUSES = new Set<JobStatus>([
  "queued_for_drive",
  "open",
  "assigned",
]);

function stepIndexForStatus(status: JobStatus): number {
  const idx = STEPPER_STEPS.findIndex((s) => s.statuses.includes(status));
  return idx;
}

export function JobTracker({
  initialJob,
  pollIntervalMs,
  isCustomer,
}: {
  initialJob: SafeJobDto;
  pollIntervalMs: number;
  isCustomer: boolean;
}) {
  const [job, setJob] = useState<SafeJobDto>(initialJob);
  const [pollError, setPollError] = useState<string | null>(null);
  const [cancelSheetOpen, setCancelSheetOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("Plans changed");
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const cancelInputRef = useRef<HTMLInputElement | null>(null);

  const isTerminal = TERMINAL_SET.has(job.status);

  // Live polling loop with AbortController, visibility pause, and terminal status stop (Guardrail 2)
  useEffect(() => {
    if (isTerminal) {
      return;
    }

    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    async function fetchLatest() {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }

      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      try {
        const res = await fetch(`/api/jobs/${job.id}`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          setPollError("Could not refresh job status automatically.");
          return;
        }
        const updated = (await res.json()) as SafeJobDto;
        setJob(updated);
        setPollError(null);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setPollError("Connection issue while refreshing job status.");
      }
    }

    function startInterval() {
      if (timerId !== null) return;
      timerId = setInterval(() => {
        void fetchLatest();
      }, pollIntervalMs);
    }

    function stopInterval() {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "hidden") {
        stopInterval();
        activeController?.abort();
      } else {
        void fetchLatest();
        startInterval();
      }
    }

    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      startInterval();
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      stopInterval();
      activeController?.abort();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isTerminal, job.id, pollIntervalMs]);

  // Focus cancel reason input & close on Escape when cancel confirmation sheet opens
  useEffect(() => {
    if (!cancelSheetOpen) return;
    cancelInputRef.current?.focus();

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setCancelSheetOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cancelSheetOpen]);

  async function handleConfirmCancel(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (cancelSubmitting) return;

    const trimmed = cancelReason.trim();
    if (!trimmed) {
      setCancelError("Please provide a short reason for cancellation.");
      return;
    }

    setCancelSubmitting(true);
    setCancelError(null);
    try {
      const res = await fetch(`/api/jobs/${job.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: trimmed }),
      });

      const body = (await res.json()) as {
        status?: JobStatus;
        error?: { message?: string };
      };

      if (!res.ok || !body.status) {
        setCancelError(
          body.error?.message ?? "Unable to cancel booking in its current state."
        );
        setCancelSubmitting(false);
        return;
      }

      const nextStatus = body.status;
      setJob((prev) => ({
        ...prev,
        status: nextStatus,
        cancelled_at: new Date().toISOString(),
      }));
      setCancelSheetOpen(false);
      setCancelSubmitting(false);
    } catch {
      setCancelError("Network error while cancelling. Please try again.");
      setCancelSubmitting(false);
    }
  }

  const currentStepIdx = stepIndexForStatus(job.status);
  const displayPrice = job.final_price ?? job.base_price;
  const canCancel = isCustomer && CANCELLABLE_CUSTOMER_STATUSES.has(job.status);

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <div className="flex flex-wrap items-center gap-sm">
            <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
              {job.service}
            </h1>
            <JobStatusBadge status={job.status} />
          </div>
          <p className="text-body-sm text-secondary">
            Booking code: <span className="font-semibold text-primary">{job.box_code}</span>
            {!isTerminal ? " · Checking for updates every 3 seconds" : " · Updates stopped"}
          </p>
        </div>

        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors w-full md:w-auto"
        >
          Back to Jobs
        </Link>
      </div>

      {pollError ? (
        <div
          role="alert"
          className="rounded-md bg-warning-container text-on-warning-container p-md border-[1px] border-border flex items-center gap-sm"
        >
          <AlertIcon aria-hidden="true" />
          <span className="text-body-sm font-semibold">{pollError}</span>
        </div>
      ) : null}

      {/* Summary & Price Card */}
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border grid grid-cols-1 md:grid-cols-2 gap-md">
        <div className="flex flex-col gap-xs">
          <span className="text-label-sm font-semibold text-secondary">
            SERVICE ADDRESS
          </span>
          <p className="text-body-md text-primary">
            {job.service_address ?? "Society flat drive booking"}
          </p>
        </div>

        <div className="flex flex-col gap-xs md:items-end">
          <span className="text-label-sm font-semibold text-secondary">
            {job.final_price !== null ? "FINAL AGREED PRICE" : "RATE-CARD PRICE"}
          </span>
          <span
            data-testid="job-price"
            className="text-money font-bold text-primary tabular-nums"
          >
            {formatRupees(displayPrice)}
          </span>
        </div>
      </section>

      {/* Progress Stepper */}
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
        <h2 className="text-h2 font-semibold text-primary">Job Progress</h2>
        <ol className="flex flex-col gap-sm list-none p-0 m-0">
          {STEPPER_STEPS.map((step, idx) => {
            const isCurrent = step.statuses.includes(job.status);
            const isDone = currentStepIdx > idx || (job.status === "closed" && step.id === "closed");
            return (
              <li
                key={step.id}
                className={`rounded-md p-sm border-[1px] flex items-center justify-between gap-sm ${
                  isCurrent
                    ? "border-tertiary bg-neutral"
                    : isDone
                      ? "border-success bg-success-container"
                      : "border-border bg-surface"
                }`}
              >
                <div className="flex items-center gap-sm">
                  <span
                    className={`rounded-full p-xs inline-flex items-center justify-center ${
                      isDone
                        ? "bg-success text-on-success"
                        : isCurrent
                          ? "bg-tertiary text-on-tertiary"
                          : "bg-disabled text-on-disabled"
                    }`}
                  >
                    <CheckIcon aria-hidden="true" />
                  </span>
                  <span
                    className={`text-body-md ${
                      isCurrent || isDone
                        ? "font-semibold text-primary"
                        : "text-secondary"
                    }`}
                  >
                    {step.label}
                  </span>
                </div>
                {isCurrent ? (
                  <span className="text-label-sm font-semibold text-tertiary">
                    Current
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </section>

      {/* Assigned Worker Card */}
      {job.worker ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-sm">
          <div className="flex items-center justify-between gap-sm">
            <h2 className="text-h2 font-semibold text-primary">
              Assigned Worker
            </h2>
            <span className="inline-flex items-center gap-xs px-sm py-xs rounded-full bg-success text-on-success text-label-sm font-semibold">
              <ShieldIcon aria-hidden="true" />
              <span>KYC Verified</span>
            </span>
          </div>
          <p className="text-body-md font-semibold text-primary">
            {job.worker.full_name}
          </p>
          <p className="text-body-sm text-secondary">
            Rating: {job.worker.rating_count > 0 ? `${job.worker.avg_rating.toFixed(2)} (${job.worker.rating_count} jobs)` : "New verified worker"}
          </p>
        </section>
      ) : null}

      {/* Customer-only Arrival OTP Card (hidden after arrival) */}
      {isCustomer && job.status === "assigned" && job.arrival_otp ? (
        <section
          data-testid="customer-arrival-otp-card"
          className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-sm"
        >
          <div className="flex items-center gap-xs text-primary">
            <ShieldIcon aria-hidden="true" />
            <h2 className="text-h2 font-semibold text-primary">
              Arrival Verification OTP
            </h2>
          </div>
          <p className="text-body-sm text-secondary">
            Share this 4-digit code with your worker only once they arrive at your doorstep.
          </p>
          <p
            data-testid="customer-arrival-otp"
            className="text-money font-bold text-primary tabular-nums"
          >
            {job.arrival_otp}
          </p>
        </section>
      ) : null}

      {/* Danger Action: Cancel Booking */}
      {canCancel ? (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setCancelSheetOpen(true)}
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold w-full md:w-auto"
          >
            Cancel booking
          </button>
        </div>
      ) : null}

      {/* Accessible Confirmation Sheet / Dialog */}
      {cancelSheetOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-primary/50 p-md"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setCancelSheetOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancel-dialog-title"
            className="w-full md:max-w-[var(--dialog-max-width)] rounded-lg bg-surface p-lg border-[1px] border-border flex flex-col gap-md"
          >
            <h2 id="cancel-dialog-title" className="text-h2 font-semibold text-primary">
              Cancel this booking?
            </h2>
            <p className="text-body-sm text-secondary">
              This will immediately cancel the request and notify any assigned worker.
            </p>

            <form onSubmit={handleConfirmCancel} className="flex flex-col gap-md">
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="cancel-reason-input"
                  className="text-label-lg font-semibold text-primary"
                >
                  Cancellation reason
                </label>
                <input
                  ref={cancelInputRef}
                  id="cancel-reason-input"
                  type="text"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border-[1px] border-border"
                  required
                />
              </div>

              {cancelError ? (
                <div
                  role="alert"
                  className="rounded-md bg-danger-container text-on-danger-container p-sm border-[1px] border-danger text-body-sm font-semibold"
                >
                  {cancelError}
                </div>
              ) : null}

              <div className="flex flex-col-reverse md:flex-row gap-sm justify-end">
                <button
                  type="button"
                  onClick={() => setCancelSheetOpen(false)}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold w-full md:w-auto"
                >
                  Keep booking
                </button>
                <button
                  type="submit"
                  disabled={cancelSubmitting}
                  className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold w-full md:w-auto ${
                    cancelSubmitting
                      ? "bg-disabled text-on-disabled cursor-not-allowed"
                      : "bg-danger text-on-danger"
                  }`}
                >
                  {cancelSubmitting ? "Cancelling..." : "Confirm cancellation"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
