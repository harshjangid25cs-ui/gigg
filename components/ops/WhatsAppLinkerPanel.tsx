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
  if (status === "QR_READY" || status === "PAIRING_CODE_READY" || status === "CONNECTING") {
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
  const [testPhone, setTestPhone] = useState("");
  const [testText, setTestText] = useState("Giggs WhatsApp OTP worker health check.");
  const [confirmUnlinkOpen, setConfirmUnlinkOpen] = useState(false);

  const parseStatusResponse = useCallback(async (res: Response): Promise<{ ok: true; state: OpsWhatsappStateDto } | { ok: false; error: string }> => {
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
        status: raw.status ?? "OFFLINE",
        phone: raw.phone ?? null,
        qrDataUrl: raw.qrDataUrl ?? null,
        pairingCode: raw.pairingCode ?? null,
        ...(typeof raw.error === "string" ? { error: raw.error } : {}),
      },
    };
  }, []);

  const fetchWorkerStatus = useCallback(async (quiet = false) => {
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
      }
    } catch {
      setErrorMsg("Unable to reach Giggs server while checking worker status.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [parseStatusResponse]);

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
      setState((prev) => ({
        state: "online",
        workerOnline: true,
        status: "QR_READY",
        phone: prev?.phone ?? null,
        qrDataUrl: data.qrDataUrl ?? null,
        pairingCode: null,
      }));
      setSuccessMsg("WhatsApp QR code ready. Scan from Linked Devices on your sender phone.");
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
      setSuccessMsg("8-digit pairing code generated. Enter it under WhatsApp > Linked Devices.");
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
      setSuccessMsg("WhatsApp sender session unlinked.");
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

  const safeQrUrl =
    state?.qrDataUrl && PNG_DATA_URL_RE.test(state.qrDataUrl)
      ? state.qrDataUrl
      : null;

  return (
    <section className="rounded-lg bg-surface p-md md:p-lg border-[1px] border-border flex flex-col gap-md">
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <div>
          <h2 className="text-h2 font-semibold text-primary">
            WhatsApp OTP Sender Linker
          </h2>
          <p className="text-body-sm text-secondary mt-xs">
            Link and verify the external WhatsApp OTP worker used for customer and worker sign-in.
          </p>
        </div>

        <button
          type="button"
          disabled={loading || busy}
          onClick={() => void fetchWorkerStatus(false)}
          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral w-full md:w-auto"
        >
          {loading ? "Checking status..." : "Refresh Worker Status"}
        </button>
      </div>

      {errorMsg ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container p-md border-[1px] border-danger text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      {successMsg ? (
        <div
          role="status"
          className="rounded-md bg-success-container text-on-success-container p-md border-[1px] border-success text-body-sm font-semibold flex items-center gap-xs"
        >
          <CheckIcon aria-hidden="true" />
          <span>{successMsg}</span>
        </div>
      ) : null}

      {state ? (
        <div className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-wrap items-center justify-between gap-sm">
          <div className="flex flex-col gap-xs">
            <span className="text-body-sm text-secondary">Worker Status</span>
            <span className="text-body-md font-semibold text-primary">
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
        <div className="rounded-md bg-warning-container text-on-warning-container p-md border-[1px] border-border text-body-sm">
          External worker not configured (`WA_WORKER_URL` unset). Offline test OTP mode is active for local and CI environments.
        </div>
      ) : null}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
        {/* Pairing Code Link */}
        <form
          onSubmit={handleGeneratePairing}
          className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-col gap-sm"
        >
          <h3 className="text-h3 font-semibold text-primary">
            Link via 8-Digit Pairing Code
          </h3>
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
              className="min-h-tap-min w-full rounded-md bg-surface text-primary border-[1px] border-border px-md py-sm text-body-md"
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
            <div className="rounded-md bg-surface p-sm border-[1px] border-border text-h2 font-bold text-primary tracking-widest">
              {pairingCode}
            </div>
          ) : null}
        </form>

        {/* QR Code Link */}
        <div className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-col gap-sm items-start">
          <h3 className="text-h3 font-semibold text-primary">
            Link via QR Scan
          </h3>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleGenerateQr()}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral w-full md:w-auto"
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
              className="rounded-md border-[1px] border-border bg-surface max-w-full h-auto"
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
          className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-col gap-sm"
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
              className="min-h-tap-min w-full rounded-md bg-surface text-primary border-[1px] border-border px-md py-sm text-body-md"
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
              className="min-h-tap-min w-full rounded-md bg-surface text-primary border-[1px] border-border px-md py-sm text-body-md"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold hover:bg-neutral w-full md:w-auto"
          >
            Send Test Message
          </button>
        </form>

        <div className="rounded-md bg-neutral p-md border-[1px] border-border flex flex-col gap-sm items-start justify-between">
          <div>
            <h3 className="text-h3 font-semibold text-primary">
              Unlink Sender Session
            </h3>
            <p className="text-body-sm text-secondary mt-xs">
              Disconnect the active WhatsApp sender device. OTP delivery will pause until relinked.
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
              className="w-full rounded-md bg-surface p-md border-[1px] border-danger flex flex-col gap-sm"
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
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border-[1px] border-border text-label-lg font-semibold"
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
