"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { AlertIcon, CheckIcon, DrivesIcon } from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { formatRupees } from "@/lib/format";
import type { RedactedOpenDriveDto } from "@/lib/api/handlers/drives";

export function WorkerDrivesView({
  initialOpenDrives,
  pollIntervalMs,
}: {
  initialOpenDrives: RedactedOpenDriveDto[];
  pollIntervalMs: number;
}) {
  const [openDrives, setOpenDrives] =
    useState<RedactedOpenDriveDto[]>(initialOpenDrives);
  const [takenIds, setTakenIds] = useState<Record<string, boolean>>({});
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [claimSuccess, setClaimSuccess] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);

  useEffect(() => {
    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    async function pollDrives() {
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
        const res = await fetch("/api/drives/open", {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) return;
        const fresh = (await res.json()) as RedactedOpenDriveDto[];
        setOpenDrives(fresh);
      } catch {
        // Ignore transient poll aborts
      }
    }

    timerId = setInterval(() => {
      void pollDrives();
    }, pollIntervalMs);

    return () => {
      activeController?.abort();
      if (timerId !== null) clearInterval(timerId);
    };
  }, [pollIntervalMs]);

  async function handleClaimDrive(driveId: string) {
    if (claimingId) return;
    setClaimError(null);
    setClaimSuccess(null);
    setClaimingId(driveId);

    try {
      const res = await fetch(`/api/drives/${driveId}/claim`, {
        method: "POST",
      });
      const payload = (await res.json().catch(() => ({}))) as {
        id?: string;
        assigned_jobs_count?: number;
        error?: { code?: string; message?: string };
      };
      if (!res.ok) {
        if (payload.error?.code === "already_taken" || res.status === 409) {
          setTakenIds((prev) => ({ ...prev, [driveId]: true }));
        }
        setClaimError(
          payload.error?.message ?? "Could not claim this society drive."
        );
        return;
      }
      setClaimSuccess(
        `Drive claimed! ${payload.assigned_jobs_count ?? 1} jobs assigned to you.`
      );
      setOpenDrives((prev) => prev.filter((d) => d.drive_id !== driveId));
    } catch {
      setClaimError("Network error while claiming drive. Please retry.");
    } finally {
      setClaimingId(null);
    }
  }

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div className="flex flex-col gap-xs">
          <div>
            <Badge variant="brand" icon={<DrivesIcon aria-hidden="true" />}>
              Redacted Batch Dispatch
            </Badge>
          </div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Open Society Drives
          </h1>
          <p className="text-body-md text-secondary">
            Claim batched building jobs together. Flat numbers and resident details unlock once claimed.
          </p>
        </div>

        <Link
          href="/jobs"
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full md:w-auto shrink-0"
        >
          View Assigned Jobs
        </Link>
      </div>

      {claimSuccess ? (
        <div
          role="status"
          className="rounded-md bg-success-container text-on-success-container border border-success p-md flex flex-wrap items-center justify-between gap-sm"
        >
          <span className="flex items-center gap-xs text-body-md font-semibold">
            <CheckIcon
              className="w-[var(--spacing-md)] h-[var(--spacing-md)]"
              aria-hidden="true"
            />
            <span>{claimSuccess}</span>
          </span>
          <Link
            href="/jobs"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle"
          >
            Open Jobs List
          </Link>
        </div>
      ) : null}

      {claimError ? (
        <p
          role="alert"
          className="flex items-center gap-xs rounded-md bg-danger-container text-on-danger-container border border-danger p-md text-body-sm font-semibold"
        >
          <AlertIcon
            className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
            aria-hidden="true"
          />
          <span>{claimError}</span>
        </p>
      ) : null}

      {openDrives.length === 0 ? (
        <EmptyState
          icon={<DrivesIcon aria-hidden="true" />}
          title="No nearby open drives right now"
          description="No nearby open drives match your verified availability and skill level right now. Make sure you are marked online on the Worker dashboard."
          action={
            <Link
              href="/worker"
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle"
            >
              Open Worker Dashboard
            </Link>
          }
        />
      ) : (
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
          {openDrives.map((drive) => {
            const isTaken = takenIds[drive.drive_id] === true;
            return (
              <li key={drive.drive_id}>
                <article className="rounded-lg bg-surface border border-brand overflow-hidden flex flex-col justify-between h-full">
                  <div className="p-md md:p-lg flex flex-col gap-sm">
                    <div className="flex flex-wrap items-center justify-between gap-sm">
                      <div className="flex items-center gap-sm">
                        <span className="inline-flex items-center justify-center w-xl h-xl rounded-md bg-brand-container text-brand">
                          <DrivesIcon aria-hidden="true" />
                        </span>
                        <h2 className="text-h3 font-semibold text-primary capitalize">
                          {drive.skill_name}
                        </h2>
                      </div>
                      <span className="inline-flex items-center rounded-full bg-neutral border border-border px-sm py-xs text-label-sm font-semibold text-primary capitalize">
                        {drive.max_required_level}
                      </span>
                    </div>

                    <p className="text-body-sm text-secondary tabular-nums">
                      {drive.approx_distance_km} km away ·{" "}
                      {drive.queued_jobs_count}{" "}
                      {drive.queued_jobs_count === 1 ? "job" : "jobs"} ·
                      Scheduled {drive.scheduled_date}
                    </p>
                  </div>

                  <div className="bg-subtle border-t border-border px-md md:px-lg py-sm flex flex-wrap items-center justify-between gap-md">
                    <span className="text-money font-bold text-primary tabular-nums">
                      {formatRupees(drive.total_offered_price)}
                    </span>

                    {isTaken ? (
                      <span className="text-body-sm font-semibold text-danger">
                        Already taken
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={claimingId === drive.drive_id}
                        onClick={() => void handleClaimDrive(drive.drive_id)}
                        className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors"
                      >
                        {claimingId === drive.drive_id
                          ? "Claiming..."
                          : "Claim Whole Drive"}
                      </button>
                    )}
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
