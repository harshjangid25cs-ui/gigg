"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertIcon, CheckIcon, DrivesIcon } from "@/components/shell/Icons";
import { formatRupees } from "@/lib/format";
import type {
  CustomerCollectingDriveDto,
  CustomerMembershipDto,
} from "@/lib/api/handlers/societies";

function formatDateTimeIst(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date);
}

function MembershipBadge({ status }: { status: CustomerMembershipDto["status"] }) {
  if (status === "approved") {
    return (
      <span className="inline-flex items-center gap-xs rounded-full bg-success-container text-on-success-container px-sm py-xs text-label-sm font-semibold">
        <CheckIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)]" aria-hidden="true" />
        Approved
      </span>
    );
  }
  if (status === "rejected" || status === "removed") {
    return (
      <span className="inline-flex items-center gap-xs rounded-full bg-danger-container text-on-danger-container px-sm py-xs text-label-sm font-semibold">
        <AlertIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)]" aria-hidden="true" />
        {status === "rejected" ? "Rejected" : "Removed"}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-xs rounded-full bg-warning-container text-on-warning-container px-sm py-xs text-label-sm font-semibold">
      <AlertIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)]" aria-hidden="true" />
      Pending approval
    </span>
  );
}

export function CustomerDrivesView({
  initialMemberships,
  initialDrives,
  prefillSocietyId,
  prefillFlatId,
  pollIntervalMs,
}: {
  initialMemberships: CustomerMembershipDto[];
  initialDrives: CustomerCollectingDriveDto[];
  prefillSocietyId?: string;
  prefillFlatId?: string;
  pollIntervalMs: number;
}) {
  const router = useRouter();
  const [memberships, setMemberships] =
    useState<CustomerMembershipDto[]>(initialMemberships);
  const [collectingDrives, setCollectingDrives] =
    useState<CustomerCollectingDriveDto[]>(initialDrives);

  const [societyIdInput, setSocietyIdInput] = useState(prefillSocietyId ?? "");
  const [flatIdInput, setFlatIdInput] = useState(prefillFlatId ?? "");
  const [reqLoading, setReqLoading] = useState(false);
  const [reqError, setReqError] = useState<string | null>(null);
  const [reqSuccess, setReqSuccess] = useState<string | null>(null);

  const [selectedServiceByDrive, setSelectedServiceByDrive] = useState<
    Record<string, string>
  >(() => {
    const map: Record<string, string> = {};
    for (const d of initialDrives) {
      if (d.services[0]?.id) {
        map[d.id] = d.services[0].id;
      }
    }
    return map;
  });
  const [bookingDriveId, setBookingDriveId] = useState<string | null>(null);
  const [bookError, setBookError] = useState<string | null>(null);

  const firstApprovedSocietyId = memberships.find(
    (m) => m.status === "approved"
  )?.society_id;

  useEffect(() => {
    if (!firstApprovedSocietyId) {
      return;
    }

    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    async function refreshDrives() {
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
        const res = await fetch(
          `/api/societies/${firstApprovedSocietyId}/drives`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          }
        );
        if (!res.ok) return;
        const list = (await res.json()) as Array<{
          id: string;
          status: string;
        }>;
        const activeIds = new Set(
          list.filter((d) => d.status === "collecting").map((d) => d.id)
        );
        setCollectingDrives((prev) => prev.filter((d) => activeIds.has(d.id)));
      } catch {
        // Silent background refresh fallback
      }
    }

    timerId = setInterval(() => {
      void refreshDrives();
    }, pollIntervalMs);

    return () => {
      activeController?.abort();
      if (timerId !== null) clearInterval(timerId);
    };
  }, [firstApprovedSocietyId, pollIntervalMs]);

  async function handleRequestMembership(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (reqLoading) return;
    setReqError(null);
    setReqSuccess(null);

    const socId = societyIdInput.trim();
    const fltId = flatIdInput.trim();
    if (!socId || !fltId) {
      setReqError("Enter both a valid Society ID and Flat ID to request access.");
      return;
    }

    setReqLoading(true);
    try {
      const res = await fetch(`/api/societies/${socId}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flat_id: fltId }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        member_id?: string;
        status?: string;
        error?: { message?: string };
      };
      if (!res.ok) {
        setReqError(
          payload.error?.message ??
            "Could not submit membership request. Check the Society ID and Flat ID."
        );
        return;
      }
      setReqSuccess(
        "Membership request sent. Your society admin will review and approve it."
      );
      router.refresh();
      setMemberships((prev) => [
        {
          id: payload.member_id ?? socId,
          flat_id: fltId,
          block: "-",
          flat_number: "-",
          society_id: socId,
          society_name: "Requested Society",
          society_lat: 12.9716,
          society_lng: 77.6408,
          status: "pending",
          created_at: new Date().toISOString(),
        },
        ...prev,
      ]);
    } catch {
      setReqError("Network issue while requesting membership. Please retry.");
    } finally {
      setReqLoading(false);
    }
  }

  async function handleJoinDrive(drive: CustomerCollectingDriveDto) {
    if (bookingDriveId) return;
    setBookError(null);

    const approvedFlat = memberships.find(
      (m) => m.society_id === drive.society_id && m.status === "approved"
    );
    const serviceId =
      selectedServiceByDrive[drive.id] ?? drive.services[0]?.id ?? "";

    if (!approvedFlat) {
      setBookError("An approved flat in this society is required to join its drive.");
      return;
    }
    if (!serviceId) {
      setBookError("No active service matches this drive skill right now.");
      return;
    }

    setBookingDriveId(drive.id);
    try {
      const res = await fetch("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: serviceId,
          location: {
            lat: approvedFlat.society_lat,
            lng: approvedFlat.society_lng,
          },
          flat_id: approvedFlat.flat_id,
          drive_id: drive.id,
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        job_id?: string;
        error?: { message?: string };
      };
      if (!res.ok || !payload.job_id) {
        setBookError(
          payload.error?.message ?? "Could not add your booking to this drive."
        );
        return;
      }
      router.push(`/jobs/${payload.job_id}`);
    } catch {
      setBookError("Network error while booking onto the drive. Please retry.");
    } finally {
      setBookingDriveId(null);
    }
  }

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Society Drives
        </h1>
        <p className="text-body-md text-secondary mt-xs">
          Join your building&apos;s resident group to book shared society maintenance drives.
        </p>
      </div>

      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
        <h2 className="text-h2 font-semibold text-primary">
          Request Flat Membership
        </h2>

        <form
          onSubmit={handleRequestMembership}
          className="grid grid-cols-1 md:grid-cols-2 gap-md"
        >
          <div className="flex flex-col gap-xs">
            <label
              htmlFor="membership-society-id"
              className="text-label-lg font-semibold text-primary"
            >
              Society ID
            </label>
            <input
              id="membership-society-id"
              type="text"
              value={societyIdInput}
              onChange={(e) => setSocietyIdInput(e.target.value)}
              className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-body-md"
              placeholder="Paste Society UUID"
            />
          </div>

          <div className="flex flex-col gap-xs">
            <label
              htmlFor="membership-flat-id"
              className="text-label-lg font-semibold text-primary"
            >
              Flat ID
            </label>
            <input
              id="membership-flat-id"
              type="text"
              value={flatIdInput}
              onChange={(e) => setFlatIdInput(e.target.value)}
              className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-body-md"
              placeholder="Paste Flat UUID"
            />
          </div>

          <div className="md:col-span-2 flex flex-col gap-sm">
            {reqError ? (
              <p
                role="alert"
                className="flex items-center gap-xs text-body-sm font-semibold text-danger"
              >
                <AlertIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0" aria-hidden="true" />
                {reqError}
              </p>
            ) : null}
            {reqSuccess ? (
              <p className="flex items-center gap-xs text-body-sm font-semibold text-success">
                <CheckIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0" aria-hidden="true" />
                {reqSuccess}
              </p>
            ) : null}
            <div>
              <button
                type="submit"
                disabled={reqLoading}
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
              >
                {reqLoading ? "Sending request..." : "Request Membership"}
              </button>
            </div>
          </div>
        </form>
      </section>

      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
        <h2 className="text-h2 font-semibold text-primary">Your Memberships</h2>
        {memberships.length === 0 ? (
          <p className="text-body-md text-secondary">
            You have no society membership requests yet.
          </p>
        ) : (
          <ul className="flex flex-col gap-sm list-none p-0 m-0">
            {memberships.map((m) => (
              <li
                key={m.id}
                className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-wrap items-center justify-between gap-sm"
              >
                <div>
                  <p className="text-body-md font-semibold text-primary">
                    {m.society_name}
                  </p>
                  <p className="text-body-sm text-secondary">
                    Flat {m.block}-{m.flat_number}
                  </p>
                </div>
                <MembershipBadge status={m.status} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-md">
        <h2 className="text-h2 font-semibold text-primary">
          Open Society Drives to Join
        </h2>
        {bookError ? (
          <p
            role="alert"
            className="flex items-center gap-xs rounded-md bg-danger-container text-on-danger-container p-sm text-body-sm font-semibold"
          >
            <AlertIcon className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0" aria-hidden="true" />
            {bookError}
          </p>
        ) : null}
        {collectingDrives.length === 0 ? (
          <div className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border">
            <p className="text-body-md text-secondary">
              No active collecting drives in your approved societies yet. Approved residents will see active building drives here.
            </p>
          </div>
        ) : (
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
            {collectingDrives.map((drive) => {
              const selectedSvcId =
                selectedServiceByDrive[drive.id] ?? drive.services[0]?.id ?? "";
              const selectedSvc = drive.services.find(
                (s) => s.id === selectedSvcId
              );
              return (
                <li key={drive.id}>
                  <article className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
                    <div className="flex flex-wrap items-center justify-between gap-sm">
                      <div className="flex items-center gap-sm">
                        <DrivesIcon className="w-[var(--spacing-lg)] h-[var(--spacing-lg)] text-tertiary" aria-hidden="true" />
                        <h3 className="text-h3 font-semibold text-primary capitalize">
                          {drive.skill_name}
                        </h3>
                      </div>
                      <span className="inline-flex items-center gap-xs rounded-full bg-warning-container text-on-warning-container px-sm py-xs text-label-sm font-semibold">
                        Collecting
                      </span>
                    </div>

                    <p className="text-body-sm text-secondary">
                      {drive.society_name} · Date: {drive.scheduled_date} · Cutoff:{" "}
                      {formatDateTimeIst(drive.expires_at)}
                    </p>

                    <div className="flex flex-col gap-xs">
                      <label
                        htmlFor={`drive-svc-${drive.id}`}
                        className="text-label-sm font-semibold text-primary"
                      >
                        Select service
                      </label>
                      <select
                        id={`drive-svc-${drive.id}`}
                        value={selectedSvcId}
                        onChange={(e) =>
                          setSelectedServiceByDrive((prev) => ({
                            ...prev,
                            [drive.id]: e.target.value,
                          }))
                        }
                        className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-body-md"
                      >
                        {drive.services.map((svc) => (
                          <option key={svc.id} value={svc.id}>
                            {svc.name} ({formatRupees(svc.base_rate)})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-md">
                      <span className="text-money font-bold text-primary tabular-nums">
                        {selectedSvc ? formatRupees(selectedSvc.base_rate) : "—"}
                      </span>
                      <button
                        type="button"
                        disabled={
                          bookingDriveId === drive.id || !selectedSvcId
                        }
                        onClick={() => void handleJoinDrive(drive)}
                        className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors"
                      >
                        {bookingDriveId === drive.id
                          ? "Booking..."
                          : "Book onto Drive"}
                      </button>
                    </div>
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
