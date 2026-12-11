"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as z from "zod";
import { MONEY_CONFIG } from "@/lib/config";
import { formatRupees } from "@/lib/format";
import {
  AlertIcon,
  ArrowRightIcon,
  CheckIcon,
  DrivesIcon,
  MapPinIcon,
  SearchIcon,
  ShieldIcon,
} from "@/components/shell/Icons";
import type { SkillLevel } from "@/types/database";

export type ServiceCatalogItem = {
  id: string;
  name: string;
  skill_name: string;
  required_level: SkillLevel;
  visit_fee: string;
  base_rate: string;
};

const bookingFormSchema = z.object({
  service_id: z.uuid("Select a service to book"),
  service_address: z
    .string()
    .trim()
    .min(3, "Enter a complete street or flat address")
    .max(500, "Address must be under 500 characters"),
  lat: z
    .number("Enter a valid latitude")
    .finite("Latitude must be a number")
    .min(-90, "Latitude must be between -90 and 90")
    .max(90, "Latitude must be between -90 and 90"),
  lng: z
    .number("Enter a valid longitude")
    .finite("Longitude must be a number")
    .min(-180, "Longitude must be between -180 and 180")
    .max(180, "Longitude must be between -180 and 180"),
});

export function BookJobForm({
  services,
  initialQuery = "",
}: {
  services: ServiceCatalogItem[];
  initialQuery?: string;
}) {
  const router = useRouter();
  const [searchQuery, setSearchQuery] = useState(initialQuery);
  const [selectedSkill, setSelectedSkill] = useState<string>("all");

  const skillFilters = useMemo(() => {
    const unique = Array.from(new Set(services.map((s) => s.skill_name)));
    return unique.sort((a, b) => a.localeCompare(b));
  }, [services]);

  const visibleServices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return services.filter((s) => {
      if (selectedSkill !== "all" && s.skill_name !== selectedSkill) {
        return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.skill_name.toLowerCase().includes(q)
      );
    });
  }, [services, searchQuery, selectedSkill]);

  const [selectedServiceId, setSelectedServiceId] = useState<string>(() => {
    const q = initialQuery.trim().toLowerCase();
    if (q) {
      const matched = services.find(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.skill_name.toLowerCase().includes(q)
      );
      if (matched) return matched.id;
    }
    return services[0]?.id ?? "";
  });

  const [serviceAddress, setServiceAddress] = useState("");
  const [latInput, setLatInput] = useState("");
  const [lngInput, setLngInput] = useState("");
  const [geoStatus, setGeoStatus] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectedService = services.find((s) => s.id === selectedServiceId);

  function handleUseCurrentLocation() {
    setFormError(null);
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      setGeoStatus("Location detection is not supported in this browser. Enter coordinates manually below.");
      return;
    }

    setGeoStatus("Detecting your current location...");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLatInput(pos.coords.latitude.toFixed(6));
        setLngInput(pos.coords.longitude.toFixed(6));
        setGeoStatus("Location coordinates filled.");
      },
      () => {
        setGeoStatus(
          "Could not access browser location. Please enter latitude and longitude manually."
        );
      },
      { enableHighAccuracy: false, timeout: 10000 }
    );
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;

    setFormError(null);

    const parsedLat = Number(latInput);
    const parsedLng = Number(lngInput);

    const validation = bookingFormSchema.safeParse({
      service_id: selectedServiceId,
      service_address: serviceAddress,
      lat: Number.isNaN(parsedLat) ? undefined : parsedLat,
      lng: Number.isNaN(parsedLng) ? undefined : parsedLng,
    });

    if (!validation.success) {
      setFormError(
        validation.error.issues[0]?.message ??
          "Please check your booking details and try again."
      );
      return;
    }

    setSubmitting(true);
    try {
      const response = await fetch("/api/jobs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          service_id: validation.data.service_id,
          service_address: validation.data.service_address,
          location: {
            lat: validation.data.lat,
            lng: validation.data.lng,
          },
        }),
      });

      const payload = (await response.json()) as {
        job_id?: string;
        error?: { code?: string; message?: string };
      };

      if (!response.ok || !payload.job_id) {
        setFormError(
          payload.error?.message ??
            "Could not submit booking. Please review your details and try again."
        );
        setSubmitting(false);
        return;
      }

      router.push(`/jobs/${payload.job_id}`);
    } catch {
      setFormError(
        "Network error while creating booking. Check your connection and try again."
      );
      setSubmitting(false);
    }
  }

  if (services.length === 0) {
    return (
      <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-sm">
        <h2 className="text-h2 font-semibold text-primary">
          No active services available
        </h2>
        <p className="text-body-md text-secondary">
          The service catalog is currently empty. Check back soon or contact support.
        </p>
      </section>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="grid grid-cols-1 lg:grid-cols-12 gap-lg items-start"
      noValidate
    >
      {/* Main Booking Form Column */}
      <div className="lg:col-span-8 flex flex-col gap-lg">
        <fieldset className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <legend className="text-h2 font-semibold text-primary px-xs">
            1. Choose a service
          </legend>

          <div className="flex flex-col sm:flex-row sm:items-center gap-sm">
            <label htmlFor="catalog-filter" className="sr-only">
              Filter services
            </label>
            <div className="flex-1 min-w-0 flex items-center gap-sm px-md rounded-md bg-subtle border border-border focus-within:bg-surface focus-within:border-tertiary">
              <span aria-hidden="true" className="text-secondary shrink-0">
                <SearchIcon />
              </span>
              <input
                id="catalog-filter"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter catalog (e.g. Tap, Switchboard, Lock)..."
                className="w-full min-h-tap-min bg-transparent text-body-md text-primary placeholder:text-secondary focus:outline-none"
              />
            </div>
            {searchQuery.trim() || selectedSkill !== "all" ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setSelectedSkill("all");
                }}
                className="inline-flex items-center justify-center min-h-tap-min px-md rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle shrink-0"
              >
                Show all ({services.length})
              </button>
            ) : null}
          </div>

          {skillFilters.length > 1 ? (
            <div
              role="group"
              aria-label="Filter services by skill category"
              className="flex flex-wrap items-center gap-xs"
            >
              <button
                type="button"
                aria-pressed={selectedSkill === "all"}
                onClick={() => setSelectedSkill("all")}
                className={`inline-flex items-center justify-center min-h-tap-min px-md rounded-full text-label-sm font-semibold transition-colors ${
                  selectedSkill === "all"
                    ? "bg-primary text-on-primary border border-primary"
                    : "bg-subtle text-secondary border border-border hover:text-primary hover:bg-neutral"
                }`}
              >
                All ({services.length})
              </button>
              {skillFilters.map((skill) => {
                const active = selectedSkill === skill;
                return (
                  <button
                    key={skill}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedSkill(skill)}
                    className={`inline-flex items-center justify-center min-h-tap-min px-md rounded-full text-label-sm font-semibold capitalize transition-colors ${
                      active
                        ? "bg-primary text-on-primary border border-primary"
                        : "bg-subtle text-secondary border border-border hover:text-primary hover:bg-neutral"
                    }`}
                  >
                    {skill.replaceAll("_", " ")}
                  </button>
                );
              })}
            </div>
          ) : null}

          {visibleServices.length === 0 ? (
            <div className="rounded-md bg-subtle border border-border p-md flex flex-col sm:flex-row sm:items-center justify-between gap-sm">
              <p className="text-body-sm text-secondary">
                No catalog services matched &ldquo;{searchQuery.trim()}&rdquo;.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setSelectedSkill("all");
                }}
                className="inline-flex items-center justify-center min-h-tap-min px-md rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral"
              >
                Clear filter
              </button>
            </div>
          ) : (
            <div
              role="radiogroup"
              aria-label="Service catalog"
              className="grid grid-cols-1 md:grid-cols-2 gap-sm"
            >
              {visibleServices.map((svc) => {
                const isSelected = svc.id === selectedServiceId;
                return (
                  <button
                    key={svc.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() => setSelectedServiceId(svc.id)}
                    className={`min-h-tap-min w-full text-left rounded-md p-md border cursor-pointer flex flex-col justify-between gap-sm transition-colors ${
                      isSelected
                        ? "border-primary bg-subtle"
                        : "border-border bg-surface hover:bg-subtle"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-sm w-full">
                      <div className="flex items-start gap-sm min-w-0">
                        <span
                          aria-hidden="true"
                          className={`inline-flex items-center justify-center rounded-full p-xs border shrink-0 mt-xs ${
                            isSelected
                              ? "bg-primary text-on-primary border-primary"
                              : "bg-surface text-secondary border-border"
                          }`}
                        >
                          <CheckIcon aria-hidden="true" />
                        </span>
                        <div className="flex flex-col min-w-0">
                          <span className="text-body-md font-semibold text-primary">
                            {svc.name}
                          </span>
                          <span className="text-label-sm text-secondary uppercase">
                            {svc.skill_name} · {svc.required_level}
                          </span>
                        </div>
                      </div>
                      <span className="text-money font-bold text-primary tabular-nums shrink-0">
                        {formatRupees(svc.base_rate)}
                      </span>
                    </div>
                    <span className="text-body-sm text-secondary">
                      Inspection visit fee (if revised quote rejected):{" "}
                      <span className="tabular-nums font-semibold text-primary">
                        {formatRupees(svc.visit_fee)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </fieldset>

        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <h2 className="text-h2 font-semibold text-primary">
            2. Address &amp; Location
          </h2>

          <div className="flex flex-col gap-xs">
            <label
              htmlFor="service-address"
              className="text-label-lg font-semibold text-primary"
            >
              Service address
            </label>
            <input
              id="service-address"
              name="service_address"
              type="text"
              autoComplete="street-address"
              value={serviceAddress}
              onChange={(e) => setServiceAddress(e.target.value)}
              placeholder="Flat 402, Vaishali Nagar, Jaipur"
              className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border border-border placeholder:text-secondary"
              required
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-sm">
            <button
              type="button"
              onClick={handleUseCurrentLocation}
              className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors w-full sm:w-auto"
            >
              <MapPinIcon aria-hidden="true" />
              <span>Use current location</span>
            </button>
            {geoStatus ? (
              <span className="text-body-sm text-secondary" aria-live="polite">
                {geoStatus}
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
            <div className="flex flex-col gap-xs">
              <label
                htmlFor="location-lat"
                className="text-label-lg font-semibold text-primary"
              >
                Latitude
              </label>
              <input
                id="location-lat"
                name="lat"
                type="number"
                inputMode="decimal"
                step="any"
                value={latInput}
                onChange={(e) => setLatInput(e.target.value)}
                placeholder="26.9124"
                className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border border-border tabular-nums placeholder:text-secondary"
                required
              />
            </div>

            <div className="flex flex-col gap-xs">
              <label
                htmlFor="location-lng"
                className="text-label-lg font-semibold text-primary"
              >
                Longitude
              </label>
              <input
                id="location-lng"
                name="lng"
                type="number"
                inputMode="decimal"
                step="any"
                value={lngInput}
                onChange={(e) => setLngInput(e.target.value)}
                placeholder="75.7873"
                className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border border-border tabular-nums placeholder:text-secondary"
                required
              />
            </div>
          </div>
        </section>
      </div>

      {/* Right Summary Column */}
      <aside className="lg:col-span-4 flex flex-col gap-md lg:sticky lg:top-[var(--sticky-top-offset)]">
        <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
          <div className="flex items-center justify-between gap-sm border-b border-border pb-sm">
            <span className="text-label-sm font-semibold uppercase text-secondary">
              Booking Summary
            </span>
            <ShieldIcon aria-hidden="true" />
          </div>

          {selectedService ? (
            <div className="flex flex-col gap-sm">
              <div>
                <p className="text-h3 font-semibold text-primary">
                  {selectedService.name}
                </p>
                <p className="text-label-sm text-secondary uppercase mt-xs">
                  {selectedService.skill_name} · {selectedService.required_level}
                </p>
              </div>

              <div className="rounded-md bg-subtle border border-border p-md flex flex-col gap-xs">
                <div className="flex items-baseline justify-between gap-sm">
                  <span className="text-body-sm text-secondary">
                    Rate-card estimate
                  </span>
                  <span className="text-money font-bold text-primary tabular-nums">
                    {formatRupees(selectedService.base_rate)}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-sm pt-xs border-t border-border">
                  <span className="text-label-sm text-secondary">
                    Visit fee (if quote rejected)
                  </span>
                  <span className="text-body-sm font-semibold text-primary tabular-nums">
                    {formatRupees(selectedService.visit_fee)}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-sm">
                  <span className="text-label-sm text-secondary">
                    Warranty hold protection
                  </span>
                  <span className="text-label-sm font-semibold text-success tabular-nums">
                    {MONEY_CONFIG.warrantyHoldBps / 100}% for {MONEY_CONFIG.warrantyHours}h
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <p className="text-body-sm text-secondary">
              Select a service from the catalog to preview pricing.
            </p>
          )}

          <div className="rounded-md bg-subtle border border-border p-sm flex items-start gap-xs text-body-sm text-secondary">
            <span className="shrink-0 mt-xs text-success">
              <CheckIcon aria-hidden="true" />
            </span>
            <span>
              Includes arrival OTP verification and a 48-hour warranty reserve (8%) held after paid completion.
            </span>
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-md bg-danger-container text-on-danger-container p-md border border-danger flex items-start gap-sm"
            >
              <span className="shrink-0 mt-xs">
                <AlertIcon aria-hidden="true" />
              </span>
              <span className="text-body-sm font-semibold">{formError}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting}
            className={`inline-flex items-center justify-center gap-xs min-h-tap-min px-lg py-sm rounded-md text-label-lg font-semibold transition-colors w-full ${
              submitting
                ? "bg-disabled text-on-disabled cursor-not-allowed"
                : "bg-tertiary text-on-tertiary hover:bg-tertiary-container"
            }`}
          >
            <span>
              {submitting ? "Finding nearby workers..." : "Confirm & Find Worker"}
            </span>
            <ArrowRightIcon aria-hidden="true" />
          </button>
        </section>

        <section className="rounded-lg bg-brand-container text-on-brand-container border border-brand p-md flex flex-col gap-sm">
          <div className="flex items-center gap-xs">
            <DrivesIcon aria-hidden="true" />
            <h2 className="text-label-lg font-semibold">
              In an apartment society?
            </h2>
          </div>
          <p className="text-body-sm">
            Check whether your RWA has an active Society Drive for batched repairs at your building.
          </p>
          <Link
            href="/drives"
            className="inline-flex items-center justify-center gap-xs min-h-tap-min px-md rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral transition-colors"
          >
            <span>View Society Drives</span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        </section>
      </aside>
    </form>
  );
}
