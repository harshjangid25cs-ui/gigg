"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { STORAGE_CONFIG, TERMINAL_JOB_STATUSES } from "@/lib/config";
import { stripImageExifToFile } from "@/lib/client-image";
import { formatRupees } from "@/lib/format";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { JobSafetyControls } from "@/components/jobs/JobSafetyControls";
import {
  AlertIcon,
  CameraIcon,
  CheckIcon,
  KeyIcon,
  MapPinIcon,
  MessagesIcon,
  ShieldIcon,
} from "@/components/shell/Icons";
import type { SafeJobDto } from "@/lib/api/handlers/jobs";
import type { JobStatus } from "@/types/database";

const TERMINAL_SET = new Set<JobStatus>(TERMINAL_JOB_STATUSES);

export function WorkerJobExecution({
  initialJob,
  pollIntervalMs,
}: {
  initialJob: SafeJobDto;
  pollIntervalMs: number;
}) {
  const [job, setJob] = useState<SafeJobDto>(initialJob);
  const [pollError, setPollError] = useState<string | null>(null);

  // Arrival OTP verification state
  const [otpInput, setOtpInput] = useState("");
  const [otpSubmitting, setOtpSubmitting] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);

  // Release / Cancel job sheet state
  const [cancelSheetOpen, setCancelSheetOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("Unable to reach site on time");
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const cancelInputRef = useRef<HTMLInputElement | null>(null);

  // Completion photo upload & complete state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadedKey, setUploadedKey] = useState<string | null>(job.after_photo_path);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);

  // Warranty rework after-photo upload state
  const [reworkFile, setReworkFile] = useState<File | null>(null);
  const [reworkUploadedKey, setReworkUploadedKey] = useState<string | null>(null);
  const [reworkUploading, setReworkUploading] = useState(false);
  const [reworkUploadError, setReworkUploadError] = useState<string | null>(null);

  // Price revision proposal state
  const [revisionAmount, setRevisionAmount] = useState("");
  const [revisionReason, setRevisionReason] = useState("");
  const [revisionFile, setRevisionFile] = useState<File | null>(null);
  const [proposingRevision, setProposingRevision] = useState(false);
  const [revisionError, setRevisionError] = useState<string | null>(null);

  const isTerminal = TERMINAL_SET.has(job.status);

  useEffect(() => {
    if (isTerminal) return;

    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    async function fetchLatest() {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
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
          setPollError("Could not refresh job state right now.");
          return;
        }
        const latest = (await res.json()) as SafeJobDto;
        setJob(latest);
        setPollError(null);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setPollError("Connection issue while refreshing job status.");
      }
    }

    function startPolling() {
      if (timerId !== null) return;
      timerId = setInterval(() => {
        void fetchLatest();
      }, pollIntervalMs);
    }

    function stopPolling() {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        stopPolling();
        activeController?.abort();
      } else {
        void fetchLatest();
        startPolling();
      }
    }

    if (
      typeof document === "undefined" ||
      document.visibilityState !== "hidden"
    ) {
      startPolling();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      stopPolling();
      activeController?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isTerminal, job.id, pollIntervalMs]);

  useEffect(() => {
    if (!cancelSheetOpen) return;
    cancelInputRef.current?.focus();

    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setCancelSheetOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancelSheetOpen]);

  async function handleVerifyOtp(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (otpSubmitting) return;

    const cleanOtp = otpInput.trim();
    if (!/^\d{4}$/.test(cleanOtp)) {
      setOtpError("Enter the 4-digit OTP shared by the customer.");
      return;
    }

    setOtpSubmitting(true);
    setOtpError(null);

    try {
      const res = await fetch(`/api/jobs/${job.id}/arrive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: cleanOtp }),
      });

      const body = (await res.json()) as {
        status?: JobStatus;
        error?: { message?: string };
      };

      if (!res.ok || !body.status) {
        setOtpError(
          body.error?.message ?? "Arrival OTP could not be verified."
        );
        setOtpSubmitting(false);
        return;
      }

      setJob((prev) => ({ ...prev, status: body.status ?? "in_progress" }));
      setOtpInput("");
      setOtpSubmitting(false);
    } catch {
      setOtpError("Network error while verifying OTP. Please retry.");
      setOtpSubmitting(false);
    }
  }

  async function handleConfirmCancel(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (cancelSubmitting) return;

    const trimmed = cancelReason.trim();
    if (!trimmed) {
      setCancelError("Please enter a short reason before releasing this job.");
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
          body.error?.message ?? "Unable to cancel or release this job."
        );
        setCancelSubmitting(false);
        return;
      }

      setJob((prev) => ({ ...prev, status: body.status! }));
      setCancelSheetOpen(false);
      setCancelSubmitting(false);
    } catch {
      setCancelError("Network error while cancelling job. Please retry.");
      setCancelSubmitting(false);
    }
  }

  function validateSelectedImage(file: File): string | null {
    const normalizedType = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
    if (
      !(STORAGE_CONFIG.allowedMimeTypes as readonly string[]).includes(
        normalizedType
      )
    ) {
      return "Please choose a JPEG, PNG, or WebP photo.";
    }
    if (file.size <= 0 || file.size > STORAGE_CONFIG.uploadMaxBytes) {
      return "Photo size must be greater than 0 bytes and at most 5 MiB.";
    }
    return null;
  }

  async function uploadPresignedPhoto(
    purpose: "after_photo" | "revision_photo",
    file: File
  ): Promise<string> {
    const cleanFile = await stripImageExifToFile(file);
    const normalizedType =
      cleanFile.type.split(";")[0]?.trim().toLowerCase() ?? "image/jpeg";

    const presignRes = await fetch("/api/uploads/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        job_id: job.id,
        purpose,
        content_type: normalizedType,
        size: cleanFile.size,
      }),
    });

    const presignBody = (await presignRes.json()) as {
      upload_url?: string;
      object_key?: string;
      error?: { message?: string };
    };

    if (!presignRes.ok || !presignBody.upload_url || !presignBody.object_key) {
      throw new Error(
        presignBody.error?.message ?? "Failed to authorize photo upload."
      );
    }

    const putRes = await fetch(presignBody.upload_url, {
      method: "PUT",
      headers: { "Content-Type": normalizedType },
      body: cleanFile,
    });

    if (!putRes.ok) {
      throw new Error("Photo upload failed. Please retry.");
    }

    return presignBody.object_key;
  }

  function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    setCompleteError(null);
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setSelectedFile(null);
      return;
    }

    const err = validateSelectedImage(file);
    if (err) {
      setCompleteError(err);
      setSelectedFile(null);
      return;
    }

    setSelectedFile(file);
    setUploadedKey(null);
  }

  function handleRevisionFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    setRevisionError(null);
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setRevisionFile(null);
      return;
    }

    const err = validateSelectedImage(file);
    if (err) {
      setRevisionError(err);
      setRevisionFile(null);
      return;
    }

    setRevisionFile(file);
  }

  function handleReworkFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    setReworkUploadError(null);
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setReworkFile(null);
      return;
    }

    const err = validateSelectedImage(file);
    if (err) {
      setReworkUploadError(err);
      setReworkFile(null);
      return;
    }

    setReworkFile(file);
    setReworkUploadedKey(null);
  }

  async function handleUploadReworkPhoto(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (reworkUploading) return;
    setReworkUploadError(null);

    if (!reworkFile) {
      setReworkUploadError("Select an after-work rework photo before uploading.");
      return;
    }

    setReworkUploading(true);
    try {
      const key = await uploadPresignedPhoto("after_photo", reworkFile);
      setReworkUploadedKey(key);
      setReworkFile(null);
    } catch (err) {
      setReworkUploadError(
        err instanceof Error
          ? err.message
          : "Network error while uploading rework completion photo."
      );
    } finally {
      setReworkUploading(false);
    }
  }

  async function handleProposeRevision(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (proposingRevision) return;
    setRevisionError(null);

    const parsedAmount = Number(revisionAmount);
    const cleanReason = revisionReason.trim();
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setRevisionError("Enter a valid positive total amount in rupees.");
      return;
    }
    if (!cleanReason) {
      setRevisionError("Describe the extra parts or work needed.");
      return;
    }

    setProposingRevision(true);
    try {
      let photoPath: string | undefined;
      if (revisionFile) {
        photoPath = await uploadPresignedPhoto("revision_photo", revisionFile);
      }

      const res = await fetch(`/api/jobs/${job.id}/revisions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proposed_amount: parsedAmount,
          reason: cleanReason,
          ...(photoPath ? { photo_path: photoPath } : {}),
        }),
      });

      const body = (await res.json()) as {
        revision_id?: string;
        error?: { message?: string };
      };

      if (!res.ok || !body.revision_id) {
        setRevisionError(
          body.error?.message ?? "Unable to submit price revision right now."
        );
        setProposingRevision(false);
        return;
      }

      setJob((prev) => ({
        ...prev,
        status: "price_revision_pending",
        price_revision: {
          id: body.revision_id!,
          proposed_amount: parsedAmount,
          reason: cleanReason,
          photo_path: photoPath ?? null,
          status: "pending",
          created_at: new Date().toISOString(),
          responded_at: null,
        },
      }));
      setRevisionAmount("");
      setRevisionReason("");
      setRevisionFile(null);
      setProposingRevision(false);
    } catch (err) {
      setRevisionError(
        err instanceof Error
          ? err.message
          : "Network error while submitting quote revision."
      );
      setProposingRevision(false);
    }
  }

  async function handleCompleteJob(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (completing) return;
    setCompleteError(null);

    let keyToSave = uploadedKey;
    if (!keyToSave) {
      if (!selectedFile) {
        setCompleteError("Select an after-service photo before completing the job.");
        return;
      }

      setCompleting(true);
      try {
        keyToSave = await uploadPresignedPhoto("after_photo", selectedFile);
        setUploadedKey(keyToSave);
      } catch (err) {
        setCompleteError(
          err instanceof Error
            ? err.message
            : "Network error while uploading completion photo."
        );
        setCompleting(false);
        return;
      }
    } else {
      setCompleting(true);
    }

    try {
      const completeRes = await fetch(`/api/jobs/${job.id}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ after_photo_path: keyToSave }),
      });

      const completeBody = (await completeRes.json()) as {
        status?: JobStatus;
        error?: { message?: string };
      };

      if (!completeRes.ok || !completeBody.status) {
        setCompleteError(
          completeBody.error?.message ?? "Could not complete job in its current state."
        );
        setCompleting(false);
        return;
      }

      setJob((prev) => ({
        ...prev,
        status: completeBody.status!,
        after_photo_path: keyToSave,
        completed_at: new Date().toISOString(),
      }));
      setCompleting(false);
    } catch {
      setCompleteError("Network error while completing job. Please retry.");
      setCompleting(false);
    }
  }

  const displayPrice = job.final_price ?? job.base_price;

  return (
    <div className="flex flex-col gap-lg">
      {/* Top Action Bar */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-sm">
        <div className="flex flex-wrap items-center gap-sm">
          <Link
            href="/worker"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
          >
            Back to Worker Dashboard
          </Link>
          <Link
            href={`/messages?jobId=${job.id}`}
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
          >
            <MessagesIcon
              className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
              aria-hidden="true"
            />
            <span>Open Messages</span>
          </Link>
        </div>
        <span className="text-body-sm text-secondary tabular-nums">
          Code: <strong className="text-primary">{job.box_code}</strong>
        </span>
      </div>

      {pollError ? (
        <div
          role="status"
          className="rounded-md bg-warning-container text-on-warning-container p-sm border border-warning flex items-center gap-xs text-body-sm font-semibold"
        >
          <AlertIcon aria-hidden="true" />
          <span>{pollError}</span>
        </div>
      ) : null}

      {/* 2-Column Execution Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start">
        <div className="lg:col-span-8 flex flex-col gap-lg">
          {/* Revealed Customer Address & Location (Post-Claim Only) */}
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-sm">
            <div className="flex items-center gap-xs text-primary">
              <MapPinIcon aria-hidden="true" />
              <h2 className="text-h2 font-semibold text-primary">
                Service Location
              </h2>
            </div>
            <p data-testid="worker-job-address" className="text-body-md text-primary">
              {job.service_address ?? "Society flat location"}
            </p>
            <p className="text-body-sm text-secondary tabular-nums">
              Coordinates: {job.location.lat.toFixed(5)},{" "}
              {job.location.lng.toFixed(5)}
            </p>
          </section>

          {/* Stage 1: Assigned -> Arrival OTP */}
          {job.status === "assigned" ? (
            <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
              <div className="flex items-center gap-xs text-primary">
                <KeyIcon aria-hidden="true" />
                <h2 className="text-h2 font-semibold text-primary">
                  Enter Arrival OTP
                </h2>
              </div>
              <p className="text-body-sm text-secondary">
                Ask the customer for their 4-digit arrival OTP on arrival to begin work.
              </p>

              <form
                onSubmit={(e) => void handleVerifyOtp(e)}
                className="flex flex-col gap-md"
              >
                <div className="flex flex-col gap-xs">
                  <label
                    htmlFor="arrival-otp-input"
                    className="text-label-lg font-semibold text-primary"
                  >
                    4-digit arrival OTP
                  </label>
                  <input
                    id="arrival-otp-input"
                    type="tel"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={4}
                    pattern="[0-9]{4}"
                    placeholder="0000"
                    value={otpInput}
                    onChange={(e) => setOtpInput(e.target.value)}
                    className="min-h-tap-min w-full md:max-w-[var(--dialog-max-width)] px-md py-sm rounded-md bg-subtle text-primary border border-border text-money font-bold tracking-widest tabular-nums placeholder:text-secondary focus:bg-surface"
                  />
                </div>

                {otpError ? (
                  <p
                    role="alert"
                    className="text-body-sm text-on-danger-container bg-danger-container border border-danger rounded-md p-sm flex items-center gap-xs font-semibold"
                  >
                    <AlertIcon aria-hidden="true" />
                    <span>{otpError}</span>
                  </p>
                ) : null}

                <div className="flex flex-col md:flex-row gap-sm justify-between">
                  <button
                    type="submit"
                    disabled={otpSubmitting}
                    className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
                  >
                    {otpSubmitting
                      ? "Verifying OTP..."
                      : "Verify Arrival & Start Job"}
                  </button>

                  <button
                    type="button"
                    onClick={() => setCancelSheetOpen(true)}
                    className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold w-full md:w-auto"
                  >
                    Release job
                  </button>
                </div>
              </form>
            </section>
          ) : null}

          {/* Stage 2: In Progress -> After Photo & Complete + Propose Revision */}
          {job.status === "in_progress" ? (
            <div className="flex flex-col gap-lg">
              {job.final_price !== null &&
              job.price_revision?.status === "approved" ? (
                <section
                  data-testid="worker-revision-approved-banner"
                  className="rounded-lg bg-success-container text-on-success-container p-md border border-success flex items-center gap-sm"
                >
                  <CheckIcon aria-hidden="true" />
                  <p className="text-body-sm font-semibold tabular-nums">
                    Revised quote approved: new agreed total is{" "}
                    {formatRupees(job.final_price)}. Complete work and upload the after-photo below.
                  </p>
                </section>
              ) : null}

              <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
                <div className="flex items-center gap-xs text-primary">
                  <CameraIcon aria-hidden="true" />
                  <h2 className="text-h2 font-semibold text-primary">
                    Complete Work &amp; Upload Photo
                  </h2>
                </div>
                <p className="text-body-sm text-secondary">
                  Upload a clear photo of the completed repair (JPEG, PNG, or WebP, max 5 MiB) to request customer payment.
                </p>

                <form
                  onSubmit={(e) => void handleCompleteJob(e)}
                  className="flex flex-col gap-md"
                >
                  <div className="flex flex-col gap-xs rounded-md bg-subtle border border-dashed border-border-strong p-md">
                    <label
                      htmlFor="after-photo-input"
                      className="text-label-lg font-semibold text-primary"
                    >
                      Completion photo (after work)
                    </label>
                    <input
                      id="after-photo-input"
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handleFileSelected}
                      className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                    />
                  </div>

                  {selectedFile ? (
                    <p className="text-body-sm text-secondary">
                      Selected: {selectedFile.name}
                    </p>
                  ) : null}

                  {completeError ? (
                    <p
                      role="alert"
                      className="text-body-sm text-on-danger-container bg-danger-container border border-danger rounded-md p-sm flex items-center gap-xs font-semibold"
                    >
                      <AlertIcon aria-hidden="true" />
                      <span>{completeError}</span>
                    </p>
                  ) : null}

                  <button
                    type="submit"
                    disabled={completing}
                    className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
                  >
                    {completing ? "Uploading & completing..." : "Complete Job"}
                  </button>
                </form>
              </section>

              <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
                <div className="flex items-center gap-xs text-primary">
                  <AlertIcon aria-hidden="true" />
                  <h2 className="text-h2 font-semibold text-primary">
                    Propose Price Revision
                  </h2>
                </div>
                <p className="text-body-sm text-secondary">
                  Need extra parts or heavier work? Propose the new total price (not a delta) for customer approval.
                </p>

                <form
                  onSubmit={(e) => void handleProposeRevision(e)}
                  className="flex flex-col gap-md"
                >
                  <div className="flex flex-col gap-xs">
                    <label
                      htmlFor="revision-amount-input"
                      className="text-label-lg font-semibold text-primary"
                    >
                      Proposed new total (₹)
                    </label>
                    <input
                      id="revision-amount-input"
                      type="number"
                      step="0.01"
                      min="0.01"
                      inputMode="decimal"
                      value={revisionAmount}
                      onChange={(e) => setRevisionAmount(e.target.value)}
                      className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
                    />
                  </div>

                  <div className="flex flex-col gap-xs">
                    <label
                      htmlFor="revision-reason-input"
                      className="text-label-lg font-semibold text-primary"
                    >
                      Reason for extra scope or parts
                    </label>
                    <input
                      id="revision-reason-input"
                      type="text"
                      value={revisionReason}
                      onChange={(e) => setRevisionReason(e.target.value)}
                      className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                    />
                  </div>

                  <div className="flex flex-col gap-xs">
                    <label
                      htmlFor="revision-photo-input"
                      className="text-label-lg font-semibold text-primary"
                    >
                      Supporting photo (optional)
                    </label>
                    <input
                      id="revision-photo-input"
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handleRevisionFileSelected}
                      className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                    />
                  </div>

                  {revisionError ? (
                    <p
                      role="alert"
                      className="text-body-sm text-on-danger-container bg-danger-container border border-danger rounded-md p-sm flex items-center gap-xs font-semibold"
                    >
                      <AlertIcon aria-hidden="true" />
                      <span>{revisionError}</span>
                    </p>
                  ) : null}

                  <button
                    type="submit"
                    disabled={proposingRevision}
                    className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
                  >
                    {proposingRevision
                      ? "Submitting quote..."
                      : "Send Price Revision"}
                  </button>
                </form>
              </section>
            </div>
          ) : null}

          {/* Stage 2B: Price Revision Pending -> Waiting for Customer */}
          {job.status === "price_revision_pending" ? (
            <section
              data-testid="worker-revision-pending-card"
              className="rounded-lg bg-warning-container text-on-warning-container p-md md:p-lg border border-warning flex flex-col gap-sm"
            >
              <div className="flex items-center gap-xs font-semibold">
                <AlertIcon aria-hidden="true" />
                <h2 className="text-h2 font-semibold">
                  Waiting for Customer Approval
                </h2>
              </div>
              {job.price_revision ? (
                <p className="text-body-md tabular-nums">
                  Proposed total: {formatRupees(job.price_revision.proposed_amount)}{" "}
                  — {job.price_revision.reason}
                </p>
              ) : (
                <p className="text-body-sm">
                  Your revised quote has been sent to the customer.
                </p>
              )}
            </section>
          ) : null}

          {/* Stage 3: Completed or Rework */}
          {job.status === "work_completed" ? (
            <section className="rounded-lg bg-success-container text-on-success-container p-md md:p-lg border border-success flex flex-col gap-xs">
              <div className="flex items-center gap-xs font-semibold">
                <ShieldIcon aria-hidden="true" />
                <h2 className="text-h2 font-semibold">Work Completed</h2>
              </div>
              <p className="text-body-sm tabular-nums">
                {job.after_photo_path
                  ? `Completion photo verified. Agreed total: ${formatRupees(displayPrice)}. Awaiting customer payment settlement.`
                  : `Quote rejected — settled at flat visit fee (${formatRupees(displayPrice)}). Awaiting customer payment.`}
              </p>
            </section>
          ) : null}

          {job.status === "rework_in_progress" ? (
            <section
              data-testid="worker-rework-card"
              className="rounded-lg bg-surface p-md md:p-lg border border-warning flex flex-col gap-md"
            >
              <div className="flex flex-wrap items-center justify-between gap-sm">
                <div className="flex items-center gap-xs text-primary">
                  <ShieldIcon aria-hidden="true" />
                  <h2 className="text-h2 font-semibold text-primary">
                    Warranty Rework Assigned
                  </h2>
                </div>
                <span className="inline-flex items-center px-sm py-xs rounded-full bg-warning-container text-on-warning-container border border-warning text-label-sm font-semibold">
                  Rework Assigned
                </span>
              </div>

              {job.warranty_claim?.reason ? (
                <div className="rounded-md bg-warning-container text-on-warning-container border border-warning p-md flex flex-col gap-xs">
                  <span className="text-label-sm font-semibold uppercase">
                    Warranty Claim Details
                  </span>
                  <p className="text-body-sm">{job.warranty_claim.reason}</p>
                </div>
              ) : null}

              <p className="text-body-sm text-secondary">
                Upload an after-work rework photo (JPEG, PNG, or WebP, max 5 MiB) once the fix is complete. Operations reviews the repair and completes final rework settlement in Ops.
              </p>

              <form
                onSubmit={(e) => void handleUploadReworkPhoto(e)}
                className="flex flex-col gap-md"
              >
                <div className="flex flex-col gap-xs rounded-md bg-subtle border border-dashed border-border-strong p-md">
                  <label
                    htmlFor="rework-after-photo-input"
                    className="text-label-lg font-semibold text-primary"
                  >
                    After-work rework photo
                  </label>
                  <input
                    id="rework-after-photo-input"
                    data-testid="rework-after-photo-input"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleReworkFileSelected}
                    className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                  />
                </div>

                {reworkFile ? (
                  <p className="text-body-sm text-secondary">
                    Selected: {reworkFile.name}
                  </p>
                ) : null}

                {reworkUploadError ? (
                  <p
                    role="alert"
                    className="text-body-sm text-on-danger-container bg-danger-container border border-danger rounded-md p-sm flex items-center gap-xs font-semibold"
                  >
                    <AlertIcon aria-hidden="true" />
                    <span>{reworkUploadError}</span>
                  </p>
                ) : null}

                {reworkUploadedKey ? (
                  <div
                    data-testid="rework-photo-uploaded"
                    className="rounded-md bg-success-container text-on-success-container border border-success p-sm flex items-center gap-xs text-body-sm font-semibold"
                  >
                    <CheckIcon aria-hidden="true" />
                    <span>
                      Rework photo uploaded to private storage. Ops will verify and complete final settlement.
                    </span>
                  </div>
                ) : null}

                <div className="flex flex-col sm:flex-row gap-sm">
                  <button
                    type="submit"
                    disabled={reworkUploading}
                    data-testid="upload-rework-photo-btn"
                    className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full sm:w-auto"
                  >
                    {reworkUploading
                      ? "Uploading rework photo..."
                      : "Upload Rework Photo"}
                  </button>
                  <Link
                    href={`/messages?jobId=${job.id}`}
                    className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
                  >
                    <MessagesIcon aria-hidden="true" />
                    <span>Message Customer</span>
                  </Link>
                </div>
              </form>
            </section>
          ) : null}

          {/* Safety, Disputes & SOS */}
          <JobSafetyControls
            job={job}
            role="worker"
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
        </div>

        {/* Right Sticky Job Summary */}
        <aside className="lg:col-span-4 flex flex-col gap-md lg:sticky lg:top-[var(--sticky-top-offset)]">
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
            <div className="flex flex-col gap-sm items-start border-b border-border pb-md">
              <JobStatusBadge status={job.status} />
              <h1 className="text-h1 font-bold text-primary">{job.service}</h1>
              <p className="text-body-sm text-secondary">
                Customer: {job.customer?.full_name ?? "Verified Customer"}
              </p>
            </div>

            <div className="flex flex-col gap-xs">
              <span className="text-label-sm font-semibold text-secondary uppercase">
                Job Value
              </span>
              <span
                data-testid="worker-job-price"
                className="text-money font-bold text-primary tabular-nums"
              >
                {formatRupees(displayPrice)}
              </span>
            </div>

            <div className="rounded-md bg-subtle border border-border p-sm flex items-start gap-xs text-body-sm text-secondary">
              <span className="shrink-0 mt-xs text-success">
                <ShieldIcon aria-hidden="true" />
              </span>
              <span>
                On payment, initial payout releases minus platform fee and 8% 48-hour warranty reserve.
              </span>
            </div>
          </section>
        </aside>
      </div>

      {/* Cancel / Release Sheet */}
      {cancelSheetOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-[var(--scrim-backdrop)] p-0 md:p-md"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setCancelSheetOpen(false);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="worker-cancel-dialog-title"
            className="w-full md:max-w-[var(--dialog-max-width)] rounded-t-lg md:rounded-lg bg-surface p-lg border border-border flex flex-col gap-md"
          >
            <div className="flex items-center gap-xs text-danger">
              <AlertIcon aria-hidden="true" />
              <h2
                id="worker-cancel-dialog-title"
                className="text-h2 font-semibold text-primary"
              >
                Release this job?
              </h2>
            </div>
            <p className="text-body-sm text-secondary">
              Releasing returns active on-demand jobs to the open queue so another verified worker can accept.
            </p>
            <form
              onSubmit={(e) => void handleConfirmCancel(e)}
              className="flex flex-col gap-md"
            >
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="worker-cancel-reason"
                  className="text-label-lg font-semibold text-primary"
                >
                  Cancellation reason
                </label>
                <input
                  id="worker-cancel-reason"
                  ref={cancelInputRef}
                  type="text"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                />
              </div>

              {cancelError ? (
                <p
                  role="alert"
                  className="text-body-sm text-on-danger-container bg-danger-container border border-danger rounded-md p-sm flex items-center gap-xs font-semibold"
                >
                  <AlertIcon aria-hidden="true" />
                  <span>{cancelError}</span>
                </p>
              ) : null}

              <div className="flex flex-col-reverse md:flex-row gap-sm md:justify-end">
                <button
                  type="button"
                  onClick={() => setCancelSheetOpen(false)}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
                >
                  Keep job
                </button>
                <button
                  type="submit"
                  disabled={cancelSubmitting}
                  className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold disabled:bg-disabled disabled:text-on-disabled w-full md:w-auto"
                >
                  {cancelSubmitting ? "Releasing..." : "Confirm release"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
