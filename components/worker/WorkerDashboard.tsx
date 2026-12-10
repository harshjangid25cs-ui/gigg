"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatRupees } from "@/lib/format";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { KpiCard } from "@/components/ui/KpiCard";
import {
  AlertIcon,
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  DrivesIcon,
  JobsIcon,
  MapPinIcon,
  ShieldIcon,
} from "@/components/shell/Icons";
import type { RedactedOfferDto } from "@/lib/api/handlers/offers";
import type { SafeWorkerProfileDto } from "@/lib/api/handlers/workers";
import type { formatSafeJobPayload } from "@/lib/api/handlers/jobs";

type SafeJobListItem = ReturnType<typeof formatSafeJobPayload>;

function formatTimeIst(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return new Intl.DateTimeFormat("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  }).format(date);
}

export function WorkerDashboard({
  initialProfile,
  initialOffers,
  initialJobs,
  pollIntervalMs,
}: {
  initialProfile: SafeWorkerProfileDto;
  initialOffers: RedactedOfferDto[];
  initialJobs: SafeJobListItem[];
  pollIntervalMs: number;
}) {
  const router = useRouter();
  const [profile, setProfile] = useState<SafeWorkerProfileDto>(initialProfile);
  const [offers, setOffers] = useState<RedactedOfferDto[]>(initialOffers);
  const [takenOfferIds, setTakenOfferIds] = useState<Record<string, boolean>>({});
  const [claimingJobId, setClaimingJobId] = useState<string | null>(null);
  const [offerError, setOfferError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  const [latInput, setLatInput] = useState<string>(
    initialProfile.location ? String(initialProfile.location.lat) : "12.9716"
  );
  const [lngInput, setLngInput] = useState<string>(
    initialProfile.location ? String(initialProfile.location.lng) : "77.6408"
  );
  const [availLoading, setAvailLoading] = useState(false);
  const [availError, setAvailError] = useState<string | null>(null);
  const [geoStatus, setGeoStatus] = useState<string | null>(null);

  // Live offer polling loop when online (AbortController + visibility pause)
  useEffect(() => {
    if (!profile.is_available) {
      return;
    }

    let timerId: ReturnType<typeof setInterval> | null = null;
    let activeController: AbortController | null = null;

    async function fetchOffers() {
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
        const res = await fetch("/api/me/offers", {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          setPollError("Could not refresh open offers right now.");
          return;
        }
        const latest = (await res.json()) as RedactedOfferDto[];
        setOffers(latest);
        setPollError(null);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        setPollError("Connection issue while polling for new offers.");
      }
    }

    function startPolling() {
      if (timerId !== null) return;
      timerId = setInterval(() => {
        void fetchOffers();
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
        void fetchOffers();
        startPolling();
      }
    }

    if (
      typeof document === "undefined" ||
      document.visibilityState !== "hidden"
    ) {
      void fetchOffers();
      startPolling();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      stopPolling();
      activeController?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [profile.is_available, pollIntervalMs]);

  async function submitAvailability(nextAvailable: boolean) {
    if (availLoading) return;
    setAvailError(null);

    const lat = Number(latInput);
    const lng = Number(lngInput);
    const hasValidCoords =
      latInput.trim().length > 0 &&
      lngInput.trim().length > 0 &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180;

    if ((latInput.trim().length > 0 || lngInput.trim().length > 0) && !hasValidCoords) {
      setAvailError(
        "Enter valid coordinates: Latitude (-90 to 90) and Longitude (-180 to 180)."
      );
      return;
    }

    setAvailLoading(true);
    try {
      const res = await fetch("/api/workers/me/availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          is_available: nextAvailable,
          ...(hasValidCoords ? { location: { lat, lng } } : {}),
        }),
      });

      const body = (await res.json()) as Partial<SafeWorkerProfileDto> & {
        error?: { message?: string };
      };

      if (!res.ok || typeof body.is_available !== "boolean") {
        setAvailError(
          body.error?.message ?? "Unable to update availability right now."
        );
        setAvailLoading(false);
        return;
      }

      setProfile((prev) => ({
        ...prev,
        is_available: body.is_available ?? prev.is_available,
        kyc_status: body.kyc_status ?? prev.kyc_status,
        location: body.location ?? prev.location,
        last_seen_at: body.last_seen_at ?? prev.last_seen_at,
      }));
      setAvailLoading(false);
    } catch {
      setAvailError("Network error while updating availability. Please retry.");
      setAvailLoading(false);
    }
  }

  function handleUseCurrentLocation() {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGeoStatus("Browser location unavailable; enter coordinates below.");
      return;
    }
    setGeoStatus("Detecting location...");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLatInput(pos.coords.latitude.toFixed(6));
        setLngInput(pos.coords.longitude.toFixed(6));
        setGeoStatus("Location updated.");
      },
      () => {
        setGeoStatus("Location access denied; enter coordinates below.");
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  async function handleClaimOffer(jobId: string) {
    if (claimingJobId) return;
    setClaimingJobId(jobId);
    setOfferError(null);

    try {
      const res = await fetch(`/api/jobs/${jobId}/claim`, {
        method: "POST",
      });

      const body = (await res.json()) as {
        id?: string;
        error?: { code?: string; message?: string };
      };

      if (res.status === 409 && body.error?.code === "already_taken") {
        setTakenOfferIds((prev) => ({ ...prev, [jobId]: true }));
        setClaimingJobId(null);
        return;
      }

      if (!res.ok) {
        setOfferError(
          body.error?.message ?? "Could not claim this job offer."
        );
        setClaimingJobId(null);
        return;
      }

      router.push(`/worker/jobs/${jobId}`);
    } catch {
      setOfferError("Network error while claiming offer. Please retry.");
      setClaimingJobId(null);
    }
  }

  const isKycVerified = profile.kyc_status === "verified";

  return (
    <div className="flex flex-col gap-lg">
      {/* Worker Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-sm">
        <div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Worker Dashboard
          </h1>
          <p className="text-body-md text-secondary mt-xs">
            Go online to claim redacted on-demand offers or manage assigned jobs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-sm">
          {isKycVerified ? (
            <span className="inline-flex items-center gap-xs px-sm py-xs rounded-full bg-success text-on-success text-label-sm font-semibold">
              <ShieldIcon aria-hidden="true" />
              <span>KYC Verified</span>
            </span>
          ) : (
            <Badge variant="warning" icon={<AlertIcon aria-hidden="true" />}>
              KYC {profile.kyc_status}
            </Badge>
          )}
          <span
            data-testid="worker-availability-badge"
            className={`inline-flex items-center gap-xs px-sm py-xs rounded-full text-label-sm font-semibold border ${
              profile.is_available
                ? "bg-success-container text-on-success-container border-success"
                : "bg-neutral text-secondary border-border"
            }`}
          >
            {profile.is_available ? (
              <CheckIcon aria-hidden="true" />
            ) : (
              <AlertIcon aria-hidden="true" />
            )}
            <span>{profile.is_available ? "Online" : "Offline"}</span>
          </span>
        </div>
      </div>

      {!isKycVerified ? (
        <section className="rounded-lg bg-warning-container text-on-warning-container border border-warning p-md flex items-start gap-sm">
          <span className="shrink-0 mt-xs">
            <AlertIcon aria-hidden="true" />
          </span>
          <p className="text-body-sm font-semibold">
            KYC verification pending ({profile.kyc_status}). Claiming offers remains blocked until Operations verifies your account.
          </p>
        </section>
      ) : null}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start">
        {/* Left Control & KPI Column */}
        <aside className="lg:col-span-4 flex flex-col gap-md">
          <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
            <div className="flex items-center justify-between gap-sm border-b border-border pb-sm">
              <h2 className="text-h3 font-semibold text-primary">
                Shift &amp; Location
              </h2>
              <MapPinIcon aria-hidden="true" />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-sm">
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="worker-lat"
                  className="text-label-lg font-semibold text-primary"
                >
                  Worker latitude
                </label>
                <input
                  id="worker-lat"
                  type="number"
                  step="any"
                  inputMode="decimal"
                  value={latInput}
                  onChange={(e) => setLatInput(e.target.value)}
                  className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="worker-lng"
                  className="text-label-lg font-semibold text-primary"
                >
                  Worker longitude
                </label>
                <input
                  id="worker-lng"
                  type="number"
                  step="any"
                  inputMode="decimal"
                  value={lngInput}
                  onChange={(e) => setLngInput(e.target.value)}
                  className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-body-md tabular-nums"
                />
              </div>
            </div>

            {geoStatus ? (
              <p className="text-body-sm text-secondary">{geoStatus}</p>
            ) : null}

            {availError ? (
              <p
                role="alert"
                className="text-body-sm text-on-danger-container bg-danger-container border border-danger rounded-md p-sm flex items-center gap-xs"
              >
                <AlertIcon aria-hidden="true" />
                <span>{availError}</span>
              </p>
            ) : null}

            <div className="flex flex-col gap-sm">
              <button
                type="button"
                disabled={availLoading}
                onClick={() => void submitAvailability(!profile.is_available)}
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full"
              >
                {availLoading
                  ? "Updating..."
                  : profile.is_available
                    ? "Go Offline"
                    : "Go Online"}
              </button>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-sm">
                <button
                  type="button"
                  disabled={availLoading}
                  onClick={() => void submitAvailability(profile.is_available)}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle disabled:bg-disabled disabled:text-on-disabled transition-colors w-full"
                >
                  Save location
                </button>

                <button
                  type="button"
                  onClick={handleUseCurrentLocation}
                  className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full"
                >
                  <MapPinIcon aria-hidden="true" />
                  <span>Use my location</span>
                </button>
              </div>
            </div>
          </section>

          <div className="grid grid-cols-2 gap-sm">
            <KpiCard
              label="Rating"
              value={
                profile.rating_count > 0
                  ? profile.avg_rating.toFixed(2)
                  : "New"
              }
              hint={`${profile.rating_count} reviews`}
            />
            <KpiCard
              label="Open Offers"
              value={String(offers.length)}
              hint={profile.is_available ? "Live feed" : "Offline"}
            />
          </div>

          <section className="rounded-lg bg-brand-container text-on-brand-container border border-brand p-md flex flex-col gap-sm">
            <div className="flex items-center gap-xs">
              <DrivesIcon aria-hidden="true" />
              <h2 className="text-label-lg font-semibold">Society Drives</h2>
            </div>
            <p className="text-body-sm">
              Claim whole apartment maintenance batches once opened by a society admin.
            </p>
            <Link
              href="/drives"
              className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral transition-colors"
            >
              <span>Browse Open Drives</span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
          </section>
        </aside>

        {/* Right Feed & Assigned Jobs Column */}
        <div className="lg:col-span-8 flex flex-col gap-lg">
          {/* Open Offers Feed */}
          <section className="flex flex-col gap-md">
            <div className="flex flex-wrap items-center justify-between gap-sm">
              <h2 className="text-h2 font-semibold text-primary">
                Open Offers
              </h2>
              {profile.is_available ? (
                <span className="inline-flex items-center gap-xs text-body-sm text-secondary">
                  <ClockIcon aria-hidden="true" />
                  <span>Refreshing automatically</span>
                </span>
              ) : null}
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

            {offerError ? (
              <div
                role="alert"
                className="rounded-md bg-danger-container text-on-danger-container p-sm border border-danger flex items-center gap-xs text-body-sm font-semibold"
              >
                <AlertIcon aria-hidden="true" />
                <span>{offerError}</span>
              </div>
            ) : null}

            {!profile.is_available ? (
              <EmptyState
                icon={<JobsIcon aria-hidden="true" />}
                title="You are currently offline"
                description="Tap Go Online to start receiving redacted job offers within your dispatch radius."
              />
            ) : offers.length === 0 ? (
              <EmptyState
                icon={<ClockIcon aria-hidden="true" />}
                title="No active offers right now"
                description="Matching jobs in your skill category will appear here automatically. Keep your coordinates updated."
              />
            ) : (
              <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
                {offers.map((offer) => {
                  const isTaken = Boolean(takenOfferIds[offer.job_id]);
                  const isClaiming = claimingJobId === offer.job_id;
                  return (
                    <li key={offer.offer_id}>
                      <article
                        data-testid="worker-offer-card"
                        className="rounded-lg bg-surface border border-border overflow-hidden flex flex-col justify-between h-full"
                      >
                        {isTaken ? (
                          <div className="p-md md:p-lg flex items-center justify-between gap-sm">
                            <div>
                              <h3 className="text-h3 font-semibold text-primary">
                                {offer.service}
                              </h3>
                              <p className="text-body-sm text-secondary mt-xs">
                                Already taken by another worker
                              </p>
                            </div>
                            <Badge variant="danger" icon={<AlertIcon aria-hidden="true" />}>
                              Already taken
                            </Badge>
                          </div>
                        ) : (
                          <>
                            <div className="p-md md:p-lg flex items-start justify-between gap-sm">
                              <div className="flex flex-col gap-xs min-w-0">
                                <span className="text-label-sm font-semibold uppercase text-secondary">
                                  Redacted Dispatch Offer
                                </span>
                                <h3 className="text-h3 font-semibold text-primary">
                                  {offer.service}
                                </h3>
                                <p className="text-body-sm text-secondary tabular-nums">
                                  Approx. {offer.approx_distance_km.toFixed(1)} km away · Expires{" "}
                                  {formatTimeIst(offer.expires_at)} IST
                                </p>
                              </div>
                              <span className="text-money font-bold text-primary tabular-nums shrink-0">
                                {formatRupees(offer.offered_price)}
                              </span>
                            </div>

                            <div className="bg-subtle border-t border-border p-md">
                              <button
                                type="button"
                                disabled={Boolean(claimingJobId)}
                                onClick={() => void handleClaimOffer(offer.job_id)}
                                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full"
                              >
                                {isClaiming ? "Claiming job..." : "Claim job"}
                              </button>
                            </div>
                          </>
                        )}
                      </article>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Assigned / Active Jobs */}
          <section className="flex flex-col gap-md">
            <h2 className="text-h2 font-semibold text-primary">
              Your Assigned Jobs
            </h2>
            {initialJobs.length === 0 ? (
              <div className="rounded-lg bg-surface p-md border border-border">
                <p className="text-body-sm text-secondary">
                  Claim an open offer above to view customer location and begin work.
                </p>
              </div>
            ) : (
              <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
                {initialJobs.map((job) => (
                  <li key={job.id}>
                    <article className="rounded-lg bg-surface border border-border overflow-hidden flex flex-col justify-between h-full">
                      <div className="p-md md:p-lg flex flex-col gap-sm">
                        <div className="flex flex-wrap items-center justify-between gap-sm">
                          <h3 className="text-h3 font-semibold text-primary">
                            {job.service}
                          </h3>
                          <div className="flex flex-wrap items-center gap-xs">
                            {job.is_rework_assignment ? (
                              <span data-testid="worker-rework-badge">
                                <Badge variant="warning">Rework Assigned</Badge>
                              </span>
                            ) : null}
                            <JobStatusBadge status={job.status} />
                          </div>
                        </div>
                        <p className="text-body-sm text-secondary tabular-nums">
                          Code: {job.box_code}
                          {job.service_address ? ` · ${job.service_address}` : ""}
                        </p>
                      </div>
                      <div className="bg-subtle border-t border-border px-md md:px-lg py-sm flex items-center justify-between gap-md">
                        <span className="text-money font-bold text-primary tabular-nums">
                          {formatRupees(job.final_price ?? job.base_price)}
                        </span>
                        <Link
                          href={`/worker/jobs/${job.id}`}
                          className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral transition-colors shrink-0"
                        >
                          <span>Open job</span>
                          <ArrowRightIcon aria-hidden="true" />
                        </Link>
                      </div>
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
