"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { TERMINAL_JOB_STATUSES } from "@/lib/config";
import { formatRupees } from "@/lib/format";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { JobSafetyControls } from "@/components/jobs/JobSafetyControls";
import {
  AlertIcon,
  CheckIcon,
  MessagesIcon,
  ShieldIcon,
} from "@/components/shell/Icons";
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

  const [revisionSubmitting, setRevisionSubmitting] = useState(false);
  const [revisionError, setRevisionError] = useState<string | null>(null);
  const [rejectSheetOpen, setRejectSheetOpen] = useState(false);
  const [signedPhoto, setSignedPhoto] = useState<{
    key: string;
    url: string;
  } | null>(null);

  const [selectedScore, setSelectedScore] = useState<number>(5);
  const [ratingComment, setRatingComment] = useState("");
  const [ratingSubmitting, setRatingSubmitting] = useState(false);
  const [ratingError, setRatingError] = useState<string | null>(null);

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

  useEffect(() => {
    if (!rejectSheetOpen) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setRejectSheetOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [rejectSheetOpen]);

  const revisionPhotoPath = job.price_revision?.photo_path ?? null;
  useEffect(() => {
    if (!revisionPhotoPath) return;
    const keyToSign = revisionPhotoPath;
    const controller = new AbortController();

    async function loadSignedPhoto() {
      try {
        const res = await fetch("/api/files/sign-read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ object_key: keyToSign }),
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = (await res.json()) as { url?: string };
        if (data.url) {
          setSignedPhoto({ key: keyToSign, url: data.url });
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
    }

    void loadSignedPhoto();
    return () => controller.abort();
  }, [revisionPhotoPath]);

  async function handleRespondRevision(decision: "approve" | "reject") {
    const rev = job.price_revision;
    if (!rev || revisionSubmitting) return;

    setRevisionSubmitting(true);
    setRevisionError(null);

    try {
      const res = await fetch(`/api/revisions/${rev.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });

      const body = (await res.json()) as {
        status?: JobStatus;
        revision_status?: "approved" | "rejected";
        final_price?: number;
        error?: { message?: string };
      };

      if (!res.ok || !body.status || typeof body.final_price !== "number") {
        setRevisionError(
          body.error?.message ?? "Unable to submit price revision decision."
        );
        setRevisionSubmitting(false);
        return;
      }

      setJob((prev) => ({
        ...prev,
        status: body.status!,
        final_price: body.final_price!,
        price_revision: prev.price_revision
          ? {
              ...prev.price_revision,
              status:
                body.revision_status ??
                (decision === "approve" ? "approved" : "rejected"),
              responded_at: new Date().toISOString(),
            }
          : null,
      }));
      setRejectSheetOpen(false);
      setRevisionSubmitting(false);
    } catch {
      setRevisionError("Network error while responding to quote. Please retry.");
      setRevisionSubmitting(false);
    }
  }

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

  async function handleSubmitRating(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (ratingSubmitting) return;

    setRatingSubmitting(true);
    setRatingError(null);

    try {
      const trimmedComment = ratingComment.trim();
      const res = await fetch(`/api/jobs/${job.id}/ratings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          score: selectedScore,
          ...(trimmedComment ? { comment: trimmedComment } : {}),
        }),
      });

      const body = (await res.json()) as {
        rating_id?: string;
        score?: number;
        comment?: string | null;
        created_at?: string;
        error?: { message?: string };
      };

      if (!res.ok || !body.rating_id || typeof body.score !== "number") {
        setRatingError(
          body.error?.message ?? "Unable to submit rating right now."
        );
        setRatingSubmitting(false);
        return;
      }

      setJob((prev) => ({
        ...prev,
        rating: {
          id: body.rating_id!,
          score: body.score!,
          comment: body.comment ?? null,
          created_at: body.created_at ?? new Date().toISOString(),
        },
      }));
      setRatingComment("");
      setRatingSubmitting(false);

      // Refresh worker rating summary in the background (best-effort)
      void fetch(`/api/jobs/${job.id}`, { method: "GET", cache: "no-store" })
        .then(async (r) => {
          if (!r.ok) return;
          const refreshed = (await r.json()) as SafeJobDto;
          setJob(refreshed);
        })
        .catch(() => {});
    } catch {
      setRatingError("Network error while submitting rating. Please retry.");
      setRatingSubmitting(false);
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

        <div className="flex flex-col sm:flex-row gap-sm w-full md:w-auto">
          {job.worker_id ? (
            <Link
              href={`/messages?jobId=${job.id}`}
              className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors w-full md:w-auto"
            >
              <MessagesIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0" aria-hidden="true" />
              <span>Messages</span>
            </Link>
          ) : null}
          <Link
            href="/jobs"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors w-full md:w-auto"
          >
            Back to Jobs
          </Link>
        </div>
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

      {/* Price Revision Approval Card (Customer) */}
      {isCustomer &&
      job.status === "price_revision_pending" &&
      job.price_revision ? (
        <section
          data-testid="customer-price-revision-card"
          className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-tertiary flex flex-col gap-md"
        >
          <div className="flex items-center gap-xs text-tertiary">
            <AlertIcon aria-hidden="true" />
            <h2 className="text-h2 font-semibold text-primary">
              Price Revision Requested
            </h2>
          </div>

          <p className="text-body-sm text-secondary">
            {job.price_revision.reason}
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-sm">
            <div className="rounded-md bg-neutral p-sm border-[1px] border-border flex flex-col gap-xs">
              <span className="text-label-sm font-semibold text-secondary">
                ORIGINAL RATE CARD
              </span>
              <span className="text-h3 font-semibold text-primary tabular-nums">
                {formatRupees(job.base_price)}
              </span>
            </div>
            <div className="rounded-md bg-warning-container text-on-warning-container p-sm border-[1px] border-border flex flex-col gap-xs">
              <span className="text-label-sm font-semibold">
                PROPOSED NEW TOTAL
              </span>
              <span
                data-testid="revision-proposed-amount"
                className="text-money font-bold tabular-nums"
              >
                {formatRupees(job.price_revision.proposed_amount)}
              </span>
            </div>
          </div>

          {signedPhoto &&
          job.price_revision.photo_path &&
          signedPhoto.key === job.price_revision.photo_path ? (
            <div className="flex flex-col gap-xs">
              <span className="text-label-sm font-semibold text-secondary">
                SUPPORTING PHOTO
              </span>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={signedPhoto.url}
                alt="Revision supporting evidence"
                width={640}
                height={360}
                loading="lazy"
                className="rounded-md border-[1px] border-border w-full h-auto"
              />
            </div>
          ) : null}

          {revisionError ? (
            <div
              role="alert"
              className="rounded-md bg-danger-container text-on-danger-container p-sm border-[1px] border-danger text-body-sm font-semibold"
            >
              {revisionError}
            </div>
          ) : null}

          <div className="flex flex-col md:flex-row gap-sm justify-end">
            <button
              type="button"
              disabled={revisionSubmitting}
              onClick={() => setRejectSheetOpen(true)}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold disabled:bg-disabled disabled:text-on-disabled w-full md:w-auto"
            >
              Reject & Pay Visit Fee
            </button>
            <button
              type="button"
              disabled={revisionSubmitting}
              onClick={() => void handleRespondRevision("approve")}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
            >
              {revisionSubmitting ? "Submitting..." : "Approve New Price"}
            </button>
          </div>
        </section>
      ) : null}

      {/* Customer Rating Card (paid_initial or closed) */}
      {isCustomer && (job.status === "paid_initial" || job.status === "closed") ? (
        job.rating ? (
          <section
            data-testid="customer-rating-summary"
            className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-sm">
              <h2 className="text-h2 font-semibold text-primary">Your Rating</h2>
              <span className="inline-flex items-center gap-xs rounded-full bg-success-container text-on-success-container px-sm py-xs text-label-sm font-semibold">
                <CheckIcon aria-hidden="true" />
                <span>{job.rating.score} / 5</span>
              </span>
            </div>
            {job.rating.comment ? (
              <p className="text-body-md text-secondary">{job.rating.comment}</p>
            ) : (
              <p className="text-body-sm text-secondary">
                Rating submitted. Thank you for reviewing your worker.
              </p>
            )}
          </section>
        ) : (
          <section
            data-testid="customer-rating-card"
            className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md"
          >
            <div>
              <h2 className="text-h2 font-semibold text-primary">
                Rate Your Worker
              </h2>
              <p className="text-body-sm text-secondary mt-xs">
                Share a 1 to 5 score for this completed job. Ratings can only be submitted once.
              </p>
            </div>

            <form
              onSubmit={(e) => void handleSubmitRating(e)}
              className="flex flex-col gap-md"
            >
              <div className="flex flex-col gap-xs">
                <span className="text-label-lg font-semibold text-primary">
                  Score (1 = poor, 5 = excellent)
                </span>
                <div
                  role="radiogroup"
                  aria-label="Worker rating score"
                  className="flex flex-wrap gap-sm"
                >
                  {[1, 2, 3, 4, 5].map((value) => {
                    const selected = selectedScore === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={`${value} ${value === 1 ? "star" : "stars"}`}
                        onClick={() => setSelectedScore(value)}
                        className={`inline-flex items-center justify-center min-h-tap-min min-w-tap-min px-md py-sm rounded-md border-[1px] text-label-lg font-semibold transition-colors ${
                          selected
                            ? "bg-tertiary text-on-tertiary border-tertiary"
                            : "bg-surface text-primary border-border hover:bg-neutral"
                        }`}
                      >
                        {value}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="job-rating-comment"
                  className="text-label-lg font-semibold text-primary"
                >
                  Review comment (optional)
                </label>
                <textarea
                  id="job-rating-comment"
                  rows={3}
                  value={ratingComment}
                  onChange={(e) => setRatingComment(e.target.value)}
                  maxLength={1000}
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-body-md"
                />
              </div>

              {ratingError ? (
                <div
                  role="alert"
                  className="rounded-md bg-danger-container text-on-danger-container p-sm border-[1px] border-danger text-body-sm font-semibold flex items-center gap-xs"
                >
                  <AlertIcon aria-hidden="true" />
                  <span>{ratingError}</span>
                </div>
              ) : null}

              <div>
                <button
                  type="submit"
                  disabled={ratingSubmitting}
                  className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
                >
                  {ratingSubmitting ? "Submitting rating..." : "Submit Rating"}
                </button>
              </div>
            </form>
          </section>
        )
      ) : null}

      {/* Safety, Warranty Claims, Disputes & SOS */}
      <JobSafetyControls
        job={job}
        role={isCustomer ? "customer" : "worker"}
        onJobUpdated={async () => {
          const r = await fetch(`/api/jobs/${job.id}`, {
            method: "GET",
            cache: "no-store",
          });
          if (r.ok) {
            setJob((await r.json()) as SafeJobDto);
          }
        }}
      />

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

      {/* Accessible Reject Quote Confirmation Sheet */}
      {rejectSheetOpen && job.price_revision ? (
        <div
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-primary/50 p-md"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setRejectSheetOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="reject-revision-dialog-title"
            className="w-full md:max-w-[var(--dialog-max-width)] rounded-lg bg-surface p-lg border-[1px] border-border flex flex-col gap-md"
          >
            <h2
              id="reject-revision-dialog-title"
              className="text-h2 font-semibold text-primary"
            >
              Reject revised quote?
            </h2>
            <p className="text-body-sm text-secondary">
              Rejecting ends this visit now and sets the final price to the flat visit fee of{" "}
              <span className="font-semibold text-primary tabular-nums">
                {formatRupees(job.visit_fee ?? 0)}
              </span>
              .
            </p>

            {revisionError ? (
              <div
                role="alert"
                className="rounded-md bg-danger-container text-on-danger-container p-sm border-[1px] border-danger text-body-sm font-semibold"
              >
                {revisionError}
              </div>
            ) : null}

            <div className="flex flex-col-reverse md:flex-row gap-sm justify-end">
              <button
                type="button"
                onClick={() => setRejectSheetOpen(false)}
                className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold w-full md:w-auto"
              >
                Keep reviewing
              </button>
              <button
                type="button"
                disabled={revisionSubmitting}
                onClick={() => void handleRespondRevision("reject")}
                className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold w-full md:w-auto ${
                  revisionSubmitting
                    ? "bg-disabled text-on-disabled cursor-not-allowed"
                    : "bg-danger text-on-danger"
                }`}
              >
                {revisionSubmitting ? "Rejecting..." : "Confirm Rejection"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
