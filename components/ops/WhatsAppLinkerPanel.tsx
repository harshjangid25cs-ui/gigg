"use client";

import React, { useCallback, useEffect, useState } from "react";
import { maskIndianPhone, normalizeIndianPhone } from "@/lib/auth/phone";
import type { OpsWhatsappStateDto } from "@/lib/api/handlers/ops-whatsapp";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";

const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

function statusBadgeStyle(status: string): string {
  if (status === "CONNECTED") {
    return "bg-success text-on-success";
  }
  if (
    status === "QR_READY" ||
    status === "PAIRING_CODE_READY" ||
    status === "CONNECTING"
  ) {
    return "bg-warning-container text-on-warning-container";
  }
  return "bg-danger-container text-on-danger-container";
}

export function WhatsAppLinkerPanel() {
  const [state, setState] = useState<OpsWhatsappStateDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [pairingPhone, setPairingPhone] = useState("");
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [testPhone, setTestPhone] = useState("");
  const [testText, setTestText] = useState(
    "Giggs WhatsApp OTP worker health check."
  );
  const [confirmUnlinkOpen, setConfirmUnlinkOpen] = useState(false);

  const parseStatusResponse = useCallback(
    async (
      res: Response
    ): Promise<
      { ok: true; state: OpsWhatsappStateDto } | { ok: false; error: string }
    > => {
      const raw = (await res.json().catch(() => ({}))) as Partial<OpsWhatsappStateDto> & {
        error?: unknown;
      };
      if (!res.ok) {
        const errObj =
          typeof raw.error === "object" && raw.error !== null
            ? (raw.error as { message?: string })
            : null;
        return {
          ok: false,
          error:
            typeof raw.error === "string"
              ? raw.error
              : errObj?.message ?? "Failed to read WhatsApp worker status.",
        };
      }
      return {
        ok: true,
        state: {
          state: raw.state ?? "offline",
          workerOnline: Boolean(raw.workerOnline),
          workerUrl: raw.workerUrl ?? null,
          status: raw.status ?? "OFFLINE",
          phone: raw.phone ?? null,
          qrDataUrl: raw.qrDataUrl ?? null,
          pairingCode: raw.pairingCode ?? null,
          ...(typeof raw.error === "string" ? { error: raw.error } : {}),
        },
      };
    },
    []
  );

  const fetchWorkerStatus = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await fetch("/api/ops/whatsapp", {
          method: "GET",
          cache: "no-store",
        });
        const parsed = await parseStatusResponse(res);
        if (!parsed.ok) {
          setErrorMsg(parsed.error);
          return;
        }
        setState(parsed.state);
        if (parsed.state.pairingCode) {
          setPairingCode(parsed.state.pairingCode);
        } else if (parsed.state.status === "CONNECTED") {
          setPairingCode(null);
        }
      } catch {
        setErrorMsg("Unable to reach Giggs server while checking worker status.");
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [parseStatusResponse]
  );

  useEffect(() => {
    let active = true;
    fetch("/api/ops/whatsapp", {
      method: "GET",
      cache: "no-store",
    })
      .then(parseStatusResponse)
      .then((parsed) => {
        if (!active) return;
        if (!parsed.ok) {
          setErrorMsg(parsed.error);
          return;
        }
        setState(parsed.state);
        if (parsed.state.pairingCode) {
          setPairingCode(parsed.state.pairingCode);
        } else if (parsed.state.status === "CONNECTED") {
          setPairingCode(null);
        }
      })
      .catch(() => {
        if (active) {
          setErrorMsg("Unable to reach Giggs server while checking worker status.");
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [parseStatusResponse]);

  useEffect(() => {
    const isTransitional =
      state?.status === "QR_READY" ||
      state?.status === "PAIRING_CODE_READY" ||
      state?.status === "CONNECTING";
    const intervalMs = isTransitional ? 2500 : 10000;
    const timer = setInterval(() => {
      void fetchWorkerStatus(true);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [fetchWorkerStatus, state?.status]);

  async function handleGenerateQr() {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const res = await fetch("/api/ops/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "link_qr", forceNew: true }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        qrDataUrl?: string | null;
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(data.error?.message ?? "Could not generate WhatsApp QR code.");
        return;
      }
      setPairingCode(null);
      setState((prev) => ({
        state: "online",
        workerOnline: true,
        workerUrl: prev?.workerUrl ?? null,
        status: "QR_READY",
        phone: null,
        qrDataUrl: data.qrDataUrl ?? null,
        pairingCode: null,
      }));
      setSuccessMsg(
        "WhatsApp QR code ready. Scan from Linked Devices on your sender phone."
      );
    } catch {
      setErrorMsg("Network error requesting QR code.");
    } finally {
      setBusy(false);
    }
  }

  async function handleGeneratePairing(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const normalized = normalizeIndianPhone(pairingPhone);
    if (!normalized) {
      setErrorMsg("Enter a valid 10-digit Indian sender mobile number.");
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const res = await fetch("/api/ops/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "link_pairing",
          phone: normalized.phoneDigits10,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        code?: string | null;
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(data.error?.message ?? "Failed to request pairing code.");
        return;
      }
      setPairingCode(data.code ?? null);
      setState((prev) => ({
        state: "online",
        workerOnline: true,
        workerUrl: prev?.workerUrl ?? null,
        status: "PAIRING_CODE_READY",
        phone: null,
        qrDataUrl: null,
        pairingCode: data.code ?? null,
      }));
      setSuccessMsg(
        "8-digit pairing code generated. Enter it under WhatsApp > Linked Devices on the new sender phone."
      );
      await fetchWorkerStatus(true);
    } catch {
      setErrorMsg("Network error generating pairing code.");
    } finally {
      setBusy(false);
    }
  }

  async function handleLogoutWorker() {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const res = await fetch("/api/ops/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "logout" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(data.error?.message ?? "Could not disconnect sender session.");
        return;
      }
      setConfirmUnlinkOpen(false);
      setPairingCode(null);
      setSuccessMsg(
        "WhatsApp sender session unlinked. Link any new phone number below."
      );
      await fetchWorkerStatus(true);
    } catch {
      setErrorMsg("Network error disconnecting sender.");
    } finally {
      setBusy(false);
    }
  }

  async function handleTestSend(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const normalized = normalizeIndianPhone(testPhone);
    if (!normalized || !testText.trim()) {
      setErrorMsg("Enter a valid 10-digit Indian recipient and message text.");
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const res = await fetch("/api/ops/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test_send",
          to: normalized.phoneDigits10,
          text: testText.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(data.error?.message ?? "Test message delivery failed.");
        return;
      }
      setSuccessMsg(`Test message sent to ${maskIndianPhone(normalized.phoneE164)}.`);
    } catch {
      setErrorMsg("Network error sending test WhatsApp message.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyText(value: string, kind: "code" | "cmd") {
    try {
      await navigator.clipboard.writeText(value);
      if (kind === "code") {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 2000);
      } else {
        setCopiedCmd(true);
        setTimeout(() => setCopiedCmd(false), 2000);
      }
    } catch {
      setErrorMsg("Clipboard write permission unavailable.");
    }
  }

  const safeQrUrl =
    state?.qrDataUrl && PNG_DATA_URL_RE.test(state.qrDataUrl)
      ? state.qrDataUrl
      : null;

  return (
    <section className="rounded-lg bg-surface p-md md:p-lg border border-border flex flex-col gap-md">
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <div>
          <h2 className="text-h2 font-semibold text-primary">
            WhatsApp OTP Sender Linker
          </h2>
          <p className="text-body-sm text-secondary mt-xs">
            Link, verify, or switch the WhatsApp sender phone number anytime. All login OTPs automatically send from the active linked number.
          </p>
        </div>

        <button
          type="button"
          disabled={loading || busy}
          onClick={() => void fetchWorkerStatus(false)}
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full md:w-auto"
        >
          {loading ? "Checking status..." : "Refresh Worker Status"}
        </button>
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

      {successMsg ? (
        <div
          role="status"
          className="rounded-md bg-success-container text-on-success-container p-md border border-success text-body-sm font-semibold flex items-center gap-xs"
        >
          <CheckIcon aria-hidden="true" />
          <span>{successMsg}</span>
        </div>
      ) : null}

      {state ? (
        <div className="rounded-md bg-subtle p-md border border-border flex flex-wrap items-center justify-between gap-sm">
          <div className="flex flex-col gap-xs">
            <span className="text-body-sm text-secondary">
              Active Sender Number {state.workerUrl ? `· ${state.workerUrl}` : ""}
            </span>
            <span className="text-body-md font-semibold text-primary tabular-nums">
              {state.phone ? maskIndianPhone(state.phone) : "No phone linked"}
            </span>
          </div>

          <span
            className={`rounded-full px-sm py-xs text-label-sm font-semibold inline-flex items-center gap-xs uppercase ${statusBadgeStyle(state.status)}`}
          >
            <ShieldIcon aria-hidden="true" />
            <span>{state.status}</span>
          </span>
        </div>
      ) : null}

      {state?.state === "unconfigured" ? (
        <div className="rounded-md bg-warning-container text-on-warning-container p-md border border-warning text-body-sm flex flex-col gap-sm">
          <p className="font-semibold">
            External worker not configured (WA_WORKER_URL unset). Offline test OTP mode is active for local and CI environments.
          </p>
          <p>
            To send live WhatsApp OTPs, set WA_WORKER_URL and WA_WORKER_SECRET in your server environment and start the worker with npm run worker or npm run dev:all.
          </p>
        </div>
      ) : null}

      {state?.state === "offline" ? (
        <div className="rounded-md bg-warning-container text-on-warning-container p-md border border-warning text-body-sm flex flex-wrap items-center justify-between gap-sm">
          <div className="flex flex-col gap-xs">
            <span className="font-semibold">
              WhatsApp worker is offline ({state.workerUrl ?? "unreachable"})
            </span>
            <span>
              Start the standalone sender daemon with npm run worker (or npm run worker:boot for Postgres session persistence).
            </span>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyText("npm run worker:boot", "cmd")}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-sm font-semibold hover:bg-subtle shrink-0"
          >
            {copiedCmd ? "Copied command" : "Copy npm run worker:boot"}
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
        {/* Pairing Code Link / Switch Number */}
        <form
          onSubmit={handleGeneratePairing}
          className="rounded-md bg-subtle p-md border border-border flex flex-col gap-sm"
        >
          <h3 className="text-h3 font-semibold text-primary">
            Link or Switch via 8-Digit Pairing Code
          </h3>
          <p className="text-body-sm text-secondary">
            Entering a new number replaces any currently linked sender session immediately after pairing.
          </p>
          <div className="flex flex-col gap-xs">
            <label
              htmlFor="wa-pairing-phone"
              className="text-label-lg font-semibold text-primary"
            >
              Sender phone number
            </label>
            <input
              id="wa-pairing-phone"
              type="tel"
              inputMode="numeric"
              value={pairingPhone}
              onChange={(e) => setPairingPhone(e.target.value)}
              placeholder="9876543210"
              className="min-h-tap-min w-full rounded-md bg-surface text-primary border border-border px-md py-sm text-body-md tabular-nums placeholder:text-secondary"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container w-full md:w-auto"
          >
            Generate Pairing Code
          </button>
          {pairingCode ? (
            <div className="rounded-md bg-surface p-sm border border-border flex flex-wrap items-center justify-between gap-sm">
              <span className="text-h2 font-bold text-primary tracking-widest tabular-nums">
                {pairingCode}
              </span>
              <button
                type="button"
                onClick={() => void handleCopyText(pairingCode, "code")}
                className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-subtle text-primary border border-border text-label-sm font-semibold hover:bg-neutral"
              >
                {copiedCode ? "Copied" : "Copy Code"}
              </button>
            </div>
          ) : null}
        </form>

        {/* QR Code Link */}
        <div className="rounded-md bg-subtle p-md border border-border flex flex-col gap-sm items-start">
          <h3 className="text-h3 font-semibold text-primary">
            Link or Switch via QR Scan
          </h3>
          <p className="text-body-sm text-secondary">
            Scan from WhatsApp &gt; Linked Devices on whichever phone should send OTPs.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleGenerateQr()}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-neutral w-full md:w-auto"
          >
            Generate QR Code
          </button>
          {safeQrUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={safeQrUrl}
              alt="WhatsApp Link QR Code"
              width={320}
              height={320}
              className="rounded-md border border-border bg-surface max-w-full h-auto"
            />
          ) : (
            <p className="text-body-sm text-secondary">
              No active PNG QR code loaded.
            </p>
          )}
        </div>
      </div>

      {/* Test Send & Disconnect */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
        <form
          onSubmit={handleTestSend}
          className="rounded-md bg-subtle p-md border border-border flex flex-col gap-sm"
        >
          <h3 className="text-h3 font-semibold text-primary">
            Send Test WhatsApp Message
          </h3>
          <div className="flex flex-col gap-xs">
            <label
              htmlFor="wa-test-phone"
              className="text-label-lg font-semibold text-primary"
            >
              Recipient mobile number
            </label>
            <input
              id="wa-test-phone"
              type="tel"
              inputMode="numeric"
              value={testPhone}
              onChange={(e) => setTestPhone(e.target.value)}
              placeholder="9876543210"
              className="min-h-tap-min w-full rounded-md bg-surface text-primary border border-border px-md py-sm text-body-md tabular-nums placeholder:text-secondary"
            />
          </div>
          <div className="flex flex-col gap-xs">
            <label
              htmlFor="wa-test-text"
              className="text-label-lg font-semibold text-primary"
            >
              Message body
            </label>
            <input
              id="wa-test-text"
              type="text"
              maxLength={500}
              value={testText}
              onChange={(e) => setTestText(e.target.value)}
              className="min-h-tap-min w-full rounded-md bg-surface text-primary border border-border px-md py-sm text-body-md"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-neutral w-full md:w-auto"
          >
            Send Test Message
          </button>
        </form>

        <div className="rounded-md bg-subtle p-md border border-border flex flex-col gap-sm items-start justify-between">
          <div>
            <h3 className="text-h3 font-semibold text-primary">
              Unlink Sender Session
            </h3>
            <p className="text-body-sm text-secondary mt-xs">
              Disconnect the active WhatsApp sender device before switching numbers. OTP delivery pauses until a new number is linked.
            </p>
          </div>

          {!confirmUnlinkOpen ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmUnlinkOpen(true)}
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold w-full md:w-auto"
            >
              Disconnect WhatsApp
            </button>
          ) : (
            <div
              role="dialog"
              aria-label="Confirm WhatsApp disconnect"
              className="w-full rounded-md bg-surface p-md border border-danger flex flex-col gap-sm"
            >
              <p className="text-body-sm font-semibold text-primary">
                Confirm unlinking the sender device now?
              </p>
              <div className="flex flex-wrap gap-sm">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleLogoutWorker()}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold"
                >
                  Confirm Disconnect
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmUnlinkOpen(false)}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
