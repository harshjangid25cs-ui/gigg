"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import * as z from "zod";
import { formatRupees } from "@/lib/format";
import { AlertIcon, CheckIcon } from "@/components/shell/Icons";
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
}: {
  services: ServiceCatalogItem[];
}) {
  const router = useRouter();
  const [selectedServiceId, setSelectedServiceId] = useState<string>(
    services[0]?.id ?? ""
  );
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
      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-sm">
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
    <form onSubmit={handleSubmit} className="flex flex-col gap-lg" noValidate>
      <fieldset className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
        <legend className="text-h2 font-semibold text-primary px-xs">
          1. Choose a service
        </legend>

        <div
          role="radiogroup"
          aria-label="Service catalog"
          className="grid grid-cols-1 md:grid-cols-2 gap-sm"
        >
          {services.map((svc) => {
            const isSelected = svc.id === selectedServiceId;
            return (
              <button
                key={svc.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => setSelectedServiceId(svc.id)}
                className={`min-h-tap-min w-full text-left rounded-md p-md border-[1px] cursor-pointer flex flex-col gap-xs transition-colors ${
                  isSelected
                    ? "border-tertiary bg-neutral"
                    : "border-border bg-surface hover:bg-neutral"
                }`}
              >
                <div className="flex items-start justify-between gap-sm w-full">
                  <div className="flex items-center gap-sm min-w-0">
                    <span
                      aria-hidden="true"
                      className={`inline-flex items-center justify-center rounded-full p-xs border-[1px] shrink-0 ${
                        isSelected
                          ? "bg-tertiary text-on-tertiary border-tertiary"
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
                  {formatRupees(svc.visit_fee)}
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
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
            placeholder="Flat 402, Indiranagar 100ft Rd, Bengaluru"
            className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border-[1px] border-border"
            required
          />
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center gap-sm">
          <button
            type="button"
            onClick={handleUseCurrentLocation}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral transition-colors w-full sm:w-auto"
          >
            Use current location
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
              placeholder="12.9716"
              className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border-[1px] border-border"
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
              placeholder="77.6408"
              className="min-h-tap-min w-full rounded-md bg-surface text-primary text-body-md px-md py-sm border-[1px] border-border"
              required
            />
          </div>
        </div>
      </section>

      {selectedService ? (
        <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-sm">
          <div className="flex flex-col gap-xs">
            <span className="text-label-sm font-semibold text-secondary">
              ESTIMATED RATE-CARD TOTAL
            </span>
            <span className="text-body-md text-primary font-semibold">
              {selectedService.name}
            </span>
          </div>
          <span className="text-money font-bold text-primary tabular-nums">
            {formatRupees(selectedService.base_rate)}
          </span>
        </section>
      ) : null}

      {formError ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-md border-[1px] border-danger flex items-start gap-sm"
        >
          <span className="shrink-0 mt-xs">
            <AlertIcon aria-hidden="true" />
          </span>
          <span className="text-body-md font-semibold">{formError}</span>
        </div>
      ) : null}

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-md">
        <div className="flex items-center gap-xs text-body-sm text-secondary">
          <CheckIcon aria-hidden="true" />
          <span>48-hour warranty included on paid completion.</span>
        </div>
        <button
          type="submit"
          disabled={submitting}
          className={`inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md text-label-lg font-semibold transition-colors w-full md:w-auto ${
            submitting
              ? "bg-disabled text-on-disabled cursor-not-allowed"
              : "bg-tertiary text-on-tertiary hover:bg-tertiary-container"
          }`}
        >
          {submitting ? "Finding nearby workers..." : "Confirm & Find Worker"}
        </button>
      </div>
    </form>
  );
}
