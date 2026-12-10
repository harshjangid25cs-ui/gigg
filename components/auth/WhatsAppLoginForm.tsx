"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { maskIndianPhone, normalizeIndianPhone } from "@/lib/auth/phone";
import { AlertIcon, CheckIcon } from "@/components/shell/Icons";
import type { AppRole } from "@/types/database";

function roleHomePath(role: AppRole): string {
  switch (role) {
    case "worker":
      return "/worker";
    case "society_admin":
      return "/drives";
    case "super_admin":
      return "/ops";
    default:
      return "/profile";
  }
}

export function WhatsAppLoginForm() {
  const router = useRouter();
  const [step, setStep] = useState<"phone" | "otp">("phone");
  const [phoneInput, setPhoneInput] = useState("");
  const [otpInput, setOtpInput] = useState("");
  const [verifiedE164, setVerifiedE164] = useState<string | null>(null);
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setInterval(() => {
      setCountdown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [countdown]);

  async function requestOtp(phoneRaw: string) {
    const normalized = normalizeIndianPhone(phoneRaw);
    if (!normalized) {
      setErrorMsg("Enter a valid 10-digit Indian mobile number (starting with 6–9).");
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);

    try {
      const res = await fetch("/api/auth/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: normalized.phoneDigits10 }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        resend_after_seconds?: number;
        error?: { message?: string; details?: { retry_after_seconds?: number } };
      };

      if (!res.ok) {
        const retrySecs = data.error?.details?.retry_after_seconds;
        if (typeof retrySecs === "number" && retrySecs > 0) {
          setCountdown(retrySecs);
        }
        setErrorMsg(data.error?.message ?? "Could not send WhatsApp OTP. Please try again.");
        return;
      }

      setVerifiedE164(normalized.phoneE164);
      setStep("otp");
      setOtpInput("");
      setCountdown(data.resend_after_seconds ?? 30);
      setInfoMsg(`Verification code sent on WhatsApp to ${maskIndianPhone(normalized.phoneE164)}.`);
    } catch {
      setErrorMsg("Network error while sending verification code. Please check your connection.");
    } finally {
      setBusy(false);
    }
  }

  async function handlePhoneSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    await requestOtp(phoneInput);
  }

  async function handleVerifySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;

    const cleanOtp = otpInput.replace(/\D/g, "").slice(0, 6);
    if (!/^\d{6}$/.test(cleanOtp)) {
      setErrorMsg("Enter the 6-digit verification code sent to your WhatsApp.");
      return;
    }

    const phoneToVerify = verifiedE164 ?? phoneInput;
    setBusy(true);
    setErrorMsg(null);

    try {
      const res = await fetch("/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phoneToVerify, otp: cleanOtp }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        user?: { id: string; full_name: string; role: AppRole };
        needs_onboarding?: boolean;
        error?: { message?: string };
      };

      if (!res.ok || !data.user) {
        setErrorMsg(data.error?.message ?? "Verification failed. Please check the code and retry.");
        return;
      }

      const target = data.needs_onboarding ? "/onboarding" : roleHomePath(data.user.role);
      router.push(target);
      router.refresh();
    } catch {
      setErrorMsg("Network error verifying code. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="w-full max-w-[var(--dialog-max-width)] mx-auto rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
      <div className="flex flex-col gap-xs">
        <span className="text-label-sm font-semibold uppercase text-secondary">
          WhatsApp OTP Sign-In
        </span>
        <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
          Sign in to Giggs
        </h1>
        <p className="text-body-md text-secondary">
          Verify your phone number with a one-time WhatsApp code.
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

      {infoMsg ? (
        <div
          role="status"
          className="rounded-md bg-success-container text-on-success-container p-md border border-success text-body-sm font-semibold flex items-center gap-xs"
        >
          <CheckIcon aria-hidden="true" />
          <span>{infoMsg}</span>
        </div>
      ) : null}

      {step === "phone" ? (
        <form onSubmit={handlePhoneSubmit} className="flex flex-col gap-md" noValidate>
          <div className="flex flex-col gap-xs">
            <label
              htmlFor="login-phone"
              className="text-label-lg font-semibold text-primary"
            >
              Indian mobile number
            </label>
            <div className="flex items-center gap-sm">
              <span
                aria-hidden="true"
                className="inline-flex items-center justify-center min-h-tap-min px-md rounded-md bg-subtle text-primary border border-border text-body-md font-semibold tabular-nums shrink-0"
              >
                +91
              </span>
              <input
                id="login-phone"
                name="phone"
                type="tel"
                inputMode="numeric"
                autoComplete="tel-national"
                maxLength={14}
                required
                value={phoneInput}
                onChange={(e) => setPhoneInput(e.target.value)}
                placeholder="9876543210"
                className="min-h-tap-min w-full rounded-md bg-surface text-primary border border-border px-md py-sm text-body-md tabular-nums placeholder:text-secondary"
              />
            </div>
            <p className="text-body-sm text-secondary">
              Enter a 10-digit Indian number starting with 6, 7, 8, or 9.
            </p>
          </div>

          <button
            type="submit"
            disabled={busy}
            className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold w-full transition-colors ${
              busy
                ? "bg-disabled text-on-disabled cursor-not-allowed"
                : "bg-tertiary text-on-tertiary hover:bg-tertiary-container"
            }`}
          >
            {busy ? "Sending WhatsApp OTP..." : "Send WhatsApp OTP"}
          </button>
        </form>
      ) : (
        <form onSubmit={handleVerifySubmit} className="flex flex-col gap-md" noValidate>
          <div className="flex flex-wrap items-center justify-between gap-sm rounded-md bg-subtle p-sm border border-border">
            <span className="text-body-sm text-primary font-semibold tabular-nums">
              {verifiedE164 ? maskIndianPhone(verifiedE164) : maskIndianPhone(phoneInput)}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("phone");
                setOtpInput("");
                setErrorMsg(null);
                setInfoMsg(null);
              }}
              className="inline-flex items-center justify-center min-h-tap-min min-w-tap-min px-md py-xs rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-neutral"
            >
              Change number
            </button>
          </div>

          <div className="flex flex-col gap-xs">
            <label
              htmlFor="login-otp"
              className="text-label-lg font-semibold text-primary"
            >
              6-digit verification code
            </label>
            <input
              id="login-otp"
              name="otp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              value={otpInput}
              onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="123456"
              className="min-h-tap-min w-full rounded-md bg-subtle text-primary border border-border px-md py-sm text-money font-bold tracking-widest tabular-nums placeholder:text-secondary focus:bg-surface"
            />
            <p className="text-body-sm text-secondary">
              Code expires in 5 minutes. Locked after 5 incorrect attempts.
            </p>
          </div>

          <div className="flex flex-col md:flex-row flex-wrap gap-sm">
            <button
              type="submit"
              disabled={busy}
              className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold w-full md:flex-1 transition-colors ${
                busy
                  ? "bg-disabled text-on-disabled cursor-not-allowed"
                  : "bg-tertiary text-on-tertiary hover:bg-tertiary-container"
              }`}
            >
              {busy ? "Verifying code..." : "Verify & Continue"}
            </button>

            <button
              type="button"
              disabled={busy || countdown > 0}
              onClick={() => void requestOtp(verifiedE164 ?? phoneInput)}
              className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md border text-label-lg font-semibold tabular-nums w-full md:w-auto ${
                busy || countdown > 0
                  ? "bg-disabled text-on-disabled border-border cursor-not-allowed"
                  : "bg-surface text-primary border-border hover:bg-subtle"
              }`}
            >
              {countdown > 0 ? `Resend in ${countdown}s` : "Resend code"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
