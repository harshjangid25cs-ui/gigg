"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertIcon, CheckIcon, DrivesIcon } from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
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
      <Badge
        variant="success"
        icon={
          <CheckIcon
            className="w-[var(--spacing-md)] h-[var(--spacing-md)]"
            aria-hidden="true"
          />
        }
      >
        Approved
      </Badge>
    );
  }
  if (status === "rejected" || status === "removed") {
    return (
      <Badge
        variant="danger"
        icon={
          <AlertIcon
            className="w-[var(--spacing-md)] h-[var(--spacing-md)]"
            aria-hidden="true"
          />
        }
      >
        {status === "rejected" ? "Rejected" : "Removed"}
      </Badge>
    );
  }
  return (
    <Badge
      variant="warning"
      icon={
        <AlertIcon
          className="w-[var(--spacing-md)] h-[var(--spacing-md)]"
          aria-hidden="true"
        />
      }
    >
      Pending approval
    </Badge>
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
      <div className="flex flex-col gap-xs">
        <div className="flex items-center gap-sm">
          <Badge variant="brand" icon={<DrivesIcon aria-hidden="true" />}>
            RWA Batched Drives
          </Badge>
        </div>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Society Drives
        </h1>
        <p className="text-body-md text-secondary">
          Join your building&apos;s resident group to book shared society maintenance drives.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start">
        {/* Left: Flat Membership Form + List */}
        <div className="lg:col-span-5 flex flex-col gap-lg">
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
            <h2 className="text-h2 font-semibold text-primary">
              Request Flat Membership
            </h2>

            <form
              onSubmit={handleRequestMembership}
              className="flex flex-col gap-md"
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
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md placeholder:text-secondary"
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
                  className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md placeholder:text-secondary"
                  placeholder="Paste Flat UUID"
                />
              </div>

              {reqError ? (
                <p
                  role="alert"
                  className="flex items-center gap-xs text-body-sm font-semibold text-danger"
                >
                  <AlertIcon
                    className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                    aria-hidden="true"
                  />
                  <span>{reqError}</span>
                </p>
              ) : null}
              {reqSuccess ? (
                <p className="flex items-center gap-xs text-body-sm font-semibold text-success">
                  <CheckIcon
                    className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                    aria-hidden="true"
                  />
                  <span>{reqSuccess}</span>
                </p>
              ) : null}

              <button
                type="submit"
                disabled={reqLoading}
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full"
              >
                {reqLoading ? "Sending request..." : "Request Membership"}
              </button>
            </form>
          </section>

          <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
            <h2 className="text-h2 font-semibold text-primary">
              Your Memberships
            </h2>
            {memberships.length === 0 ? (
              <p className="text-body-md text-secondary">
                You have no society membership requests yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-sm list-none p-0 m-0">
                {memberships.map((m) => (
                  <li
                    key={m.id}
                    className="rounded-md bg-subtle p-md border border-border flex flex-wrap items-center justify-between gap-sm"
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
        </div>

        {/* Right: Active Collecting Drives */}
        <section className="lg:col-span-7 flex flex-col gap-md">
          <h2 className="text-h2 font-semibold text-primary">
            Open Society Drives to Join
          </h2>
          {bookError ? (
            <p
              role="alert"
              className="flex items-center gap-xs rounded-md bg-danger-container text-on-danger-container border border-danger p-sm text-body-sm font-semibold"
            >
              <AlertIcon
                className="w-[var(--spacing-md)] h-[var(--spacing-md)] shrink-0"
                aria-hidden="true"
              />
              <span>{bookError}</span>
            </p>
          ) : null}
          {collectingDrives.length === 0 ? (
            <EmptyState
              icon={<DrivesIcon aria-hidden="true" />}
              title="No active collecting drives"
              description="No active collecting drives in your approved societies yet. Approved residents will see active building drives here."
            />
          ) : (
            <ul className="grid grid-cols-1 gap-md list-none p-0 m-0">
              {collectingDrives.map((drive) => {
                const selectedSvcId =
                  selectedServiceByDrive[drive.id] ?? drive.services[0]?.id ?? "";
                const selectedSvc = drive.services.find(
                  (s) => s.id === selectedSvcId
                );
                return (
                  <li key={drive.id}>
                    <article className="rounded-lg bg-surface border border-brand overflow-hidden flex flex-col">
                      <div className="p-md md:p-lg flex flex-col gap-md">
                        <div className="flex flex-wrap items-center justify-between gap-sm">
                          <div className="flex items-center gap-sm">
                            <span className="inline-flex items-center justify-center w-xl h-xl rounded-md bg-brand-container text-brand">
                              <DrivesIcon aria-hidden="true" />
                            </span>
                            <h3 className="text-h3 font-semibold text-primary capitalize">
                              {drive.skill_name}
                            </h3>
                          </div>
                          <Badge variant="brand">Collecting</Badge>
                        </div>

                        <p className="text-body-sm text-secondary tabular-nums">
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
                            className="w-full min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md"
                          >
                            {drive.services.map((svc) => (
                              <option key={svc.id} value={svc.id}>
                                {svc.name} ({formatRupees(svc.base_rate)})
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="bg-subtle border-t border-border px-md md:px-lg py-sm flex flex-wrap items-center justify-between gap-md">
                        <span className="text-money font-bold text-primary tabular-nums">
                          {selectedSvc ? formatRupees(selectedSvc.base_rate) : "—"}
                        </span>
                        <button
                          type="button"
                          disabled={
                            bookingDriveId === drive.id || !selectedSvcId
                          }
                          onClick={() => void handleJoinDrive(drive)}
                          className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full sm:w-auto"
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
    </div>
  );
}
