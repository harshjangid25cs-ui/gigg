"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatRupees } from "@/lib/format";
import { JobStatusBadge } from "@/components/jobs/JobStatusBadge";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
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
      setAvailError("Enter valid coordinates: Latitude (-90 to 90) and Longitude (-180 to 180).");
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
      {/* Worker Header & Availability Control */}
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-sm">
          <div>
            <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
              Worker Dashboard
            </h1>
            <p className="text-body-md text-secondary mt-xs">
              Toggle availability to receive nearby verified service offers.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-sm">
            {isKycVerified ? (
              <span className="inline-flex items-center gap-xs px-sm py-xs rounded-full bg-success text-on-success text-label-sm font-semibold">
                <ShieldIcon aria-hidden="true" />
                <span>KYC Verified</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-xs px-sm py-xs rounded-full bg-warning-container text-on-warning-container text-label-sm font-semibold">
                <AlertIcon aria-hidden="true" />
                <span>KYC {profile.kyc_status}</span>
              </span>
            )}
            <span
              data-testid="worker-availability-badge"
              className={`inline-flex items-center gap-xs px-sm py-xs rounded-full text-label-sm font-semibold ${
                profile.is_available
                  ? "bg-success-container text-on-success-container"
                  : "bg-disabled text-on-disabled"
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

        <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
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
              className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-body-md"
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
              className="min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-body-md"
            />
          </div>
        </div>

        {geoStatus ? (
          <p className="text-body-sm text-secondary">{geoStatus}</p>
        ) : null}

        {availError ? (
          <p
            role="alert"
            className="text-body-sm text-on-danger-container bg-danger-container rounded-md p-sm flex items-center gap-xs"
          >
            <AlertIcon aria-hidden="true" />
            <span>{availError}</span>
          </p>
        ) : null}

        <div className="flex flex-col md:flex-row gap-sm">
          <button
            type="button"
            disabled={availLoading}
            onClick={() => void submitAvailability(!profile.is_available)}
            className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
          >
            {availLoading
              ? "Updating..."
              : profile.is_available
                ? "Go Offline"
                : "Go Online"}
          </button>

          <button
            type="button"
            disabled={availLoading}
            onClick={() => void submitAvailability(profile.is_available)}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral disabled:bg-disabled disabled:text-on-disabled transition-colors w-full md:w-auto"
          >
            Save location
          </button>

          <button
            type="button"
            onClick={handleUseCurrentLocation}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors w-full md:w-auto"
          >
            Use my location
          </button>
        </div>
      </section>

      {/* Open Offers Feed */}
      <section className="flex flex-col gap-md">
        <div className="flex items-center justify-between gap-sm">
          <h2 className="text-h2 font-semibold text-primary">Open Offers</h2>
          {profile.is_available ? (
            <span className="text-body-sm text-secondary">
              Refreshing automatically
            </span>
          ) : null}
        </div>

        {pollError ? (
          <div
            role="status"
            className="rounded-md bg-warning-container text-on-warning-container p-sm flex items-center gap-xs text-body-sm"
          >
            <AlertIcon aria-hidden="true" />
            <span>{pollError}</span>
          </div>
        ) : null}

        {offerError ? (
          <div
            role="alert"
            className="rounded-md bg-danger-container text-on-danger-container p-sm flex items-center gap-xs text-body-sm"
          >
            <AlertIcon aria-hidden="true" />
            <span>{offerError}</span>
          </div>
        ) : null}

        {!profile.is_available ? (
          <div className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-xs">
            <p className="text-body-md font-semibold text-primary">
              You are currently offline
            </p>
            <p className="text-body-sm text-secondary">
              Tap Go Online above to start receiving nearby job offers.
            </p>
          </div>
        ) : offers.length === 0 ? (
          <div className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-xs">
            <p className="text-body-md font-semibold text-primary">
              No active offers right now
            </p>
            <p className="text-body-sm text-secondary">
              Matching jobs within your dispatch radius will appear here automatically.
            </p>
          </div>
        ) : (
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
            {offers.map((offer) => {
              const isTaken = Boolean(takenOfferIds[offer.job_id]);
              const isClaiming = claimingJobId === offer.job_id;
              return (
                <li key={offer.offer_id}>
                  <article
                    data-testid="worker-offer-card"
                    className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md"
                  >
                    {isTaken ? (
                      <div className="flex items-center justify-between gap-sm">
                        <div>
                          <h3 className="text-h3 font-semibold text-primary">
                            {offer.service}
                          </h3>
                          <p className="text-body-sm text-secondary mt-xs">
                            Already taken by another worker
                          </p>
                        </div>
                        <span className="inline-flex items-center gap-xs px-sm py-xs rounded-full bg-danger-container text-on-danger-container text-label-sm font-semibold">
                          <AlertIcon aria-hidden="true" />
                          <span>Already taken</span>
                        </span>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-start justify-between gap-sm">
                          <div>
                            <h3 className="text-h3 font-semibold text-primary">
                              {offer.service}
                            </h3>
                            <p className="text-body-sm text-secondary mt-xs">
                              Approx. {offer.approx_distance_km.toFixed(1)} km away · Expires {formatTimeIst(offer.expires_at)} IST
                            </p>
                          </div>
                          <span className="text-money font-bold text-primary tabular-nums shrink-0">
                            {formatRupees(offer.offered_price)}
                          </span>
                        </div>

                        <div className="h-[1px] bg-border" />

                        <button
                          type="button"
                          disabled={Boolean(claimingJobId)}
                          onClick={() => void handleClaimOffer(offer.job_id)}
                          className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container disabled:bg-disabled disabled:text-on-disabled transition-colors w-full"
                        >
                          {isClaiming ? "Claiming job..." : "Claim job"}
                        </button>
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
        <h2 className="text-h2 font-semibold text-primary">Your Assigned Jobs</h2>
        {initialJobs.length === 0 ? (
          <div className="rounded-lg bg-surface p-md border-[1px] border-border">
            <p className="text-body-sm text-secondary">
              Claim an open offer above to view customer location and begin work.
            </p>
          </div>
        ) : (
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-md list-none p-0 m-0">
            {initialJobs.map((job) => (
              <li key={job.id}>
                <article className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
                  <div className="flex flex-wrap items-center justify-between gap-sm">
                    <h3 className="text-h3 font-semibold text-primary">
                      {job.service}
                    </h3>
                    <JobStatusBadge status={job.status} />
                  </div>
                  <p className="text-body-sm text-secondary">
                    Code: {job.box_code}
                    {job.service_address ? ` · ${job.service_address}` : ""}
                  </p>
                  <div className="h-[1px] bg-border" />
                  <div className="flex items-center justify-between gap-md">
                    <span className="text-money font-bold text-primary tabular-nums">
                      {formatRupees(job.final_price ?? job.base_price)}
                    </span>
                    <Link
                      href={`/worker/jobs/${job.id}`}
                      className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors"
                    >
                      Open job
                    </Link>
                  </div>
                </article>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
