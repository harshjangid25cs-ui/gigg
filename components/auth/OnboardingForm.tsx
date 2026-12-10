"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertIcon, CheckIcon } from "@/components/shell/Icons";

export function OnboardingForm({ initialName }: { initialName: string }) {
  const router = useRouter();
  const [fullName, setFullName] = useState(
    initialName && initialName !== "Giggs User" ? initialName : ""
  );
  const [role, setRole] = useState<"customer" | "worker">("customer");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;

    const cleanName = fullName.trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      setErrorMsg("Enter your full name (between 2 and 80 characters).");
      return;
    }

    setBusy(true);
    setErrorMsg(null);

    try {
      const res = await fetch("/api/auth/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ full_name: cleanName, role }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        user?: { role?: string };
        error?: { message?: string };
      };

      if (!res.ok) {
        setErrorMsg(data.error?.message ?? "Unable to save onboarding details.");
        return;
      }

      const target = data.user?.role === "worker" ? "/worker" : "/profile";
      router.push(target);
      router.refresh();
    } catch {
      setErrorMsg("Network error while saving onboarding setup. Please retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="w-full max-w-[var(--dialog-max-width)] mx-auto rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
      <div className="flex flex-col gap-xs">
        <span className="text-label-sm font-semibold uppercase text-secondary">
          Account Setup
        </span>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Complete your profile
        </h1>
        <p className="text-body-md text-secondary">
          Tell us your name and how you want to use Giggs.
        </p>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-md border border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="flex flex-col gap-md" noValidate>
        <div className="flex flex-col gap-xs">
          <label
            htmlFor="onboarding-name"
            className="text-label-lg font-semibold text-primary"
          >
            Full name
          </label>
          <input
            id="onboarding-name"
            name="full_name"
            type="text"
            autoComplete="name"
            minLength={2}
            maxLength={80}
            required
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="e.g. Aarav Verma"
            className="min-h-tap-min w-full rounded-md bg-surface text-primary border border-border px-md py-sm text-body-md placeholder:text-secondary"
          />
        </div>

        <fieldset className="flex flex-col gap-sm border-0 p-0 m-0">
          <legend className="text-label-lg font-semibold text-primary mb-xs">
            Account type
          </legend>

          {(
            [
              {
                id: "customer",
                title: "Customer — Book Home Services",
                desc: "Book verified plumbers, electricians, carpenters, or society drives.",
              },
              {
                id: "worker",
                title: "Worker — Provide Services",
                desc: "Claim nearby jobs and building drives (requires KYC verification).",
              },
            ] as const
          ).map((option) => {
            const selected = role === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setRole(option.id)}
                className={`min-h-tap-min w-full text-left rounded-md p-md border flex items-start justify-between gap-sm transition-colors ${
                  selected
                    ? "bg-subtle border-primary"
                    : "bg-surface border-border hover:bg-subtle"
                }`}
              >
                <span className="flex flex-col gap-xs">
                  <span className="text-label-lg font-semibold text-primary">
                    {option.title}
                  </span>
                  <span className="text-body-sm text-secondary">
                    {option.desc}
                  </span>
                </span>
                {selected ? (
                  <span className="rounded-full bg-primary text-on-primary px-sm py-xs text-label-sm font-semibold inline-flex items-center gap-xs shrink-0">
                    <CheckIcon aria-hidden="true" />
                    <span>Selected</span>
                  </span>
                ) : null}
              </button>
            );
          })}
        </fieldset>

        <button
          type="submit"
          disabled={busy}
          className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold w-full transition-colors ${
            busy
              ? "bg-disabled text-on-disabled cursor-not-allowed"
              : "bg-tertiary text-on-tertiary hover:bg-tertiary-container"
          }`}
        >
          {busy ? "Saving profile..." : "Complete Setup"}
        </button>
      </form>
    </section>
  );
}
