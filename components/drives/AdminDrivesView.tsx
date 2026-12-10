"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertIcon, CheckIcon, DrivesIcon } from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { KpiCard } from "@/components/ui/KpiCard";
import type {
  AdminSocietyWorkspaceDto,
  SocietyDriveDto,
} from "@/lib/api/handlers/societies";

export function AdminDrivesView({
  initialData,
  pollIntervalMs,
}: {
  initialData: AdminSocietyWorkspaceDto;
  pollIntervalMs: number;
}) {
  const router = useRouter();
  const [memberships, setMemberships] = useState(initialData.memberships);
  const [drives, setDrives] = useState<SocietyDriveDto[]>(initialData.drives);

  const [selectedSocietyId, setSelectedSocietyId] = useState<string>(
    initialData.societies[0]?.id ?? ""
  );
  const [selectedSkillId, setSelectedSkillId] = useState<string>(
    initialData.skills[0]?.id ?? ""
  );
  const [scheduledDate, setScheduledDate] = useState<string>(() => {
    const tomorrow = new Date(Date.now() + 86_400_000);
    return tomorrow.toISOString().slice(0, 10);
  });
  const [expiresAtInput, setExpiresAtInput] = useState<string>(() => {
    const twoDays = new Date(Date.now() + 2 * 86_400_000);
    return twoDays.toISOString().slice(0, 16);
  });

  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [creatingDrive, setCreatingDrive] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [openingDriveId, setOpeningDriveId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    const socId = selectedSocietyId;
    if (!socId) return;

    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    async function pollSocietyDrives() {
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
        const res = await fetch(`/api/societies/${socId}/drives`, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) return;
        const fresh = (await res.json()) as SocietyDriveDto[];
        setDrives(fresh);
      } catch {
        // Ignore transient poll aborts
      }
    }

    timerId = setInterval(() => {
      void pollSocietyDrives();
    }, pollIntervalMs);

    return () => {
      activeController?.abort();
      if (timerId !== null) clearInterval(timerId);
    };
  }, [selectedSocietyId, pollIntervalMs]);

  const stats = useMemo(() => {
    const pendingRequests = memberships.filter(
      (m) => m.status === "pending"
    ).length;
    const activeDrives = drives.filter(
      (d) => d.status === "collecting" || d.status === "open"
    ).length;
    const queuedFlats = drives.reduce(
      (sum, d) => sum + (d.queued_jobs_count ?? 0),
      0
    );
    return { pendingRequests, activeDrives, queuedFlats };
  }, [memberships, drives]);

  async function handleMemberDecision(
    memberId: string,
    decision: "approve" | "reject"
  ) {
    if (decidingId) return;
    setDecisionError(null);
    setDecidingId(memberId);

    try {
      const res = await fetch(`/api/members/${memberId}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        status?: "approved" | "rejected";
        error?: { message?: string };
      };
      if (!res.ok || !payload.status) {
        setDecisionError(
          payload.error?.message ?? "Could not save membership decision."
        );
        return;
      }
      setMemberships((prev) =>
        prev.map((m) =>
          m.id === memberId ? { ...m, status: payload.status! } : m
        )
      );
    } catch {
      setDecisionError("Network error while deciding membership.");
    } finally {
      setDecidingId(null);
    }
  }

  async function handleCreateDrive(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (creatingDrive) return;
    setCreateError(null);
    setCreatedToken(null);

    const expiresDate = new Date(expiresAtInput);
    if (!selectedSkillId || !scheduledDate || Number.isNaN(expiresDate.getTime())) {
      setCreateError("Select a skill, scheduled date, and valid cutoff time.");
      return;
    }

    setCreatingDrive(true);
    try {
      const res = await fetch("/api/drives", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          skill_id: selectedSkillId,
          scheduled_date: scheduledDate,
          expires_at: expiresDate.toISOString(),
          ...(initialData.societies.length > 1 && selectedSocietyId
            ? { society_id: selectedSocietyId }
            : {}),
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        drive_id?: string;
        share_link_token?: string;
        error?: { message?: string };
      };
      if (!res.ok || !payload.drive_id) {
        setCreateError(
          payload.error?.message ?? "Could not create society drive."
        );
        return;
      }
      setCreatedToken(payload.share_link_token ?? null);

      const listRes = await fetch(
        `/api/societies/${selectedSocietyId}/drives`,
        { method: "GET", cache: "no-store" }
      );
      if (listRes.ok) {
        setDrives((await listRes.json()) as SocietyDriveDto[]);
      } else {
        router.refresh();
      }
    } catch {
      setCreateError("Network error while creating society drive.");
    } finally {
      setCreatingDrive(false);
    }
  }

  async function handleOpenDrive(driveId: string) {
    if (openingDriveId) return;
    setOpenError(null);
    setOpeningDriveId(driveId);

    try {
      const res = await fetch(`/api/drives/${driveId}/open`, {
        method: "POST",
      });
      const payload = (await res.json().catch(() => ({}))) as {
        status?: "open";
        queued_jobs_count?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        setOpenError(
          payload.error?.message ?? "Could not open drive for workers."
        );
        return;
      }
      setDrives((prev) =>
        prev.map((d) =>
          d.id === driveId
            ? {
                ...d,
                status: payload.status ?? "open",
                queued_jobs_count:
                  payload.queued_jobs_count ?? d.queued_jobs_count,
              }
            : d
        )
      );
    } catch {
      setOpenError("Network error while opening drive.");
    } finally {
      setOpeningDriveId(null);
    }
  }

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex flex-col gap-xs">
        <div>
          <Badge variant="brand" icon={<DrivesIcon aria-hidden="true" />}>
            Society Admin Portal
          </Badge>
        </div>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Society Admin Console
        </h1>
        <p className="text-body-md text-secondary">
          Approve resident flat requests, create society drives, and open batched demand to verified workers.
        </p>
      </div>

      {/* 3-Card KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-md">
        <KpiCard
          label="Pending Approvals"
          value={String(stats.pendingRequests)}
          accent={stats.pendingRequests > 0 ? "warning" : "default"}
        />
        <KpiCard
          label="Active Drives"
          value={String(stats.activeDrives)}
          accent={stats.activeDrives > 0 ? "brand" : "default"}
        />
        <KpiCard label="Queued Flats" value={String(stats.queuedFlats)} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start">
        {/* Left: Create Society Drive */}
        <section className="lg:col-span-5 rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <h2 className="text-h2 font-semibold text-primary">
            Create Society Drive
          </h2>

          <form onSubmit={handleCreateDrive} className="flex flex-col gap-md">
            {initialData.societies.length > 1 ? (
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="admin-drive-society"
                  className="text-label-lg font-semibold text-primary"
                >
                  Society
                </label>
                <select
                  id="admin-drive-society"
                  value={selectedSocietyId}
                  onChange={(e) => setSelectedSocietyId(e.target.value)}
                  className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                >
                  {initialData.societies.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="flex flex-col gap-xs">
              <label
                htmlFor="admin-drive-skill"
                className="text-label-lg font-semibold text-primary"
              >
                Trade Skill
              </label>
              <select
                id="admin-drive-skill"
                value={selectedSkillId}
                onChange={(e) => setSelectedSkillId(e.target.value)}
                className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
              >
                {initialData.skills.map((sk) => (
                  <option key={sk.id} value={sk.id}>
                    {sk.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col gap-xs">
              <label
                htmlFor="admin-drive-date"
                className="text-label-lg font-semibold text-primary"
              >
                Scheduled Date
              </label>
              <input
                id="admin-drive-date"
                type="date"
                value={scheduledDate}
                onChange={(e) => setScheduledDate(e.target.value)}
                className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
              />
            </div>

            <div className="flex flex-col gap-xs">
              <label
                htmlFor="admin-drive-expires"
                className="text-label-lg font-semibold text-primary"
              >
                Drive Expiry
              </label>
              <input
                id="admin-drive-expires"
                type="datetime-local"
                value={expiresAtInput}
                onChange={(e) => setExpiresAtInput(e.target.value)}
                className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
              />
            </div>

            {createError ? (
              <p
                role="alert"
                className="flex items-center gap-xs text-body-sm font-semibold text-danger"
              >
                <AlertIcon
                  className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                  aria-hidden="true"
                />
                <span>{createError}</span>
              </p>
            ) : null}
            {createdToken ? (
              <p className="flex items-center gap-xs text-body-sm font-semibold text-success">
                <CheckIcon
                  className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                  aria-hidden="true"
                />
                <span>Drive created. Share token: {createdToken}</span>
              </p>
            ) : null}

            <button
              type="submit"
              disabled={creatingDrive}
              className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full"
            >
              {creatingDrive ? "Creating drive..." : "Create Drive"}
            </button>
          </form>
        </section>

        {/* Right: Resident Approvals & Drives */}
        <div className="lg:col-span-7 flex flex-col gap-lg">
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
            <h2 className="text-h2 font-semibold text-primary">
              Membership Approvals
            </h2>
            {decisionError ? (
              <p
                role="alert"
                className="flex items-center gap-xs text-body-sm font-semibold text-danger"
              >
                <AlertIcon
                  className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                  aria-hidden="true"
                />
                <span>{decisionError}</span>
              </p>
            ) : null}

            {memberships.length === 0 ? (
              <p className="text-body-md text-secondary">
                No resident membership requests yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-sm list-none p-0 m-0">
                {memberships.map((m) => (
                  <li
                    key={m.id}
                    className="rounded-md bg-subtle p-md border border-border flex flex-wrap items-center justify-between gap-md"
                  >
                    <div>
                      <p className="text-body-md font-semibold text-primary">
                        {m.full_name}
                      </p>
                      <p className="text-body-sm text-secondary">
                        {m.society_name} · Flat {m.block}-{m.flat_number}
                      </p>
                    </div>

                    {m.status === "pending" ? (
                      <div className="flex items-center gap-sm">
                        <button
                          type="button"
                          disabled={decidingId === m.id}
                          onClick={() =>
                            void handleMemberDecision(m.id, "approve")
                          }
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          disabled={decidingId === m.id}
                          onClick={() =>
                            void handleMemberDecision(m.id, "reject")
                          }
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-danger border border-border text-label-lg font-semibold hover:bg-danger-container disabled:bg-disabled disabled:text-on-disabled transition-colors"
                        >
                          Reject
                        </button>
                      </div>
                    ) : (
                      <span className="inline-flex items-center gap-xs rounded-full bg-surface border border-border px-sm py-xs text-label-sm font-semibold text-primary">
                        {m.status}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="flex flex-col gap-md">
            <h2 className="text-h2 font-semibold text-primary">
              Society Drives
            </h2>
            {openError ? (
              <p
                role="alert"
                className="flex items-center gap-xs rounded-md bg-danger-container text-on-danger-container border border-danger p-sm text-body-sm font-semibold"
              >
                <AlertIcon
                  className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                  aria-hidden="true"
                />
                <span>{openError}</span>
              </p>
            ) : null}

            {drives.length === 0 ? (
              <div className="rounded-lg bg-surface p-md md:p-lg border border-border">
                <p className="text-body-md text-secondary">
                  No drives created yet.
                </p>
              </div>
            ) : (
              <ul className="grid grid-cols-1 gap-md list-none p-0 m-0">
                {drives.map((d) => (
                  <li key={d.id}>
                    <article className="rounded-lg bg-surface border border-border overflow-hidden flex flex-col">
                      <div className="p-md md:p-lg flex flex-col gap-sm">
                        <div className="flex flex-wrap items-center justify-between gap-sm">
                          <h3 className="text-h3 font-semibold text-primary capitalize">
                            {d.skill_name}
                          </h3>
                          <span className="inline-flex items-center rounded-full bg-brand-container text-on-brand-container border border-brand px-sm py-xs text-label-sm font-semibold">
                            {d.status}
                          </span>
                        </div>

                        <p className="text-body-sm text-secondary tabular-nums">
                          Date: {d.scheduled_date} · Share token:{" "}
                          {d.share_link_token}
                        </p>

                        <p className="text-body-md font-semibold text-primary tabular-nums">
                          Queued flats: {d.queued_jobs_count ?? 0} · Assigned:{" "}
                          {d.assigned_jobs_count ?? 0}
                        </p>
                      </div>

                      {d.status === "collecting" ? (
                        <div className="bg-subtle border-t border-border p-md">
                          <button
                            type="button"
                            disabled={openingDriveId === d.id}
                            onClick={() => void handleOpenDrive(d.id)}
                            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full sm:w-auto"
                          >
                            {openingDriveId === d.id
                              ? "Opening drive..."
                              : "Open Drive for Workers"}
                          </button>
                        </div>
                      ) : null}
                    </article>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
