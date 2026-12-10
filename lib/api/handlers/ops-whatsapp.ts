import { NextResponse } from "next/server";
import * as z from "zod";
import {
  defaultSessionVerifier,
  resolveServerActor,
  type ActorContext,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { normalizeIndianPhone } from "@/lib/auth/otp";
import { getWhatsappWorkerEnv } from "@/lib/env";
import type { DbClient } from "@/lib/db";
import { verifyLiveSuperAdminRole } from "@/lib/api/admin-auth";
import { apiErrorResponse, HttpApiError } from "@/lib/api/errors";
import { parseStrictJsonBody } from "@/lib/api/validation";

export type OpsWhatsappHandlerDeps = {
  verifier?: AuthSessionVerifier;
  dbClient?: DbClient;
  envSource?: Record<string, string | undefined>;
};

const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const PAIRING_CODE_RE = /^[A-Z0-9-]{4,20}$/i;

const opsWhatsappPostSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("link_qr"),
    forceNew: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("link_pairing"),
    phone: z.string().trim().min(10).max(20),
  }),
  z.strictObject({
    action: z.literal("logout"),
  }),
  z.strictObject({
    action: z.literal("test_send"),
    to: z.string().trim().min(10).max(20),
    text: z.string().trim().min(1).max(500),
  }),
]);

export type OpsWhatsappStateDto = {
  state: "unconfigured" | "online" | "offline" | "auth_error";
  workerOnline: boolean;
  status: string;
  phone: string | null;
  qrDataUrl: string | null;
  pairingCode: string | null;
  error?: string;
};

function assertSuperAdmin(actor: ActorContext): void {
  if (actor.role !== "super_admin") {
    throw new HttpApiError(403, "forbidden", "super_admin role required");
  }
}

export function sanitizeQrDataUrl(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return PNG_DATA_URL_RE.test(trimmed) ? trimmed : null;
}

function sanitizeWorkerPayload(raw: Record<string, unknown>): {
  status: string;
  phone: string | null;
  qrDataUrl: string | null;
  pairingCode: string | null;
} {
  const status =
    typeof raw.status === "string" && raw.status.trim().length > 0
      ? raw.status.trim()
      : "DISCONNECTED";
  const phone =
    typeof raw.phone === "string" && raw.phone.trim().length > 0
      ? raw.phone.trim()
      : null;
  const qrDataUrl = sanitizeQrDataUrl(raw.qrDataUrl);
  const pairingCode =
    typeof raw.pairingCode === "string" && PAIRING_CODE_RE.test(raw.pairingCode.trim())
      ? raw.pairingCode.trim()
      : null;

  return { status, phone, qrDataUrl, pairingCode };
}

/**
 * Factory for `GET /api/ops/whatsapp` (`super_admin` only).
 * Returns graceful `{ state: "unconfigured" }` when `WA_WORKER_URL` is unset.
 */
export function createGetOpsWhatsappHandler(deps: OpsWhatsappHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function GET(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);
      await verifyLiveSuperAdminRole(actor, deps.dbClient, envSource);

      let workerEnv;
      try {
        workerEnv = getWhatsappWorkerEnv(envSource);
      } catch {
        throw new HttpApiError(
          500,
          "internal_error",
          "WhatsApp worker secret configuration is invalid"
        );
      }

      if (!workerEnv) {
        const payload: OpsWhatsappStateDto = {
          state: "unconfigured",
          workerOnline: false,
          status: "UNCONFIGURED",
          phone: null,
          qrDataUrl: null,
          pairingCode: null,
        };
        return NextResponse.json(payload, {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        });
      }

      try {
        const res = await fetch(`${workerEnv.url}/status`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${workerEnv.secret}`,
          },
          signal: AbortSignal.timeout(4_000),
          cache: "no-store",
        });

        if (!res.ok) {
          const payload: OpsWhatsappStateDto = {
            state: "auth_error",
            workerOnline: true,
            status: "AUTH_ERROR",
            phone: null,
            qrDataUrl: null,
            pairingCode: null,
            error: `Worker rejected authorization (HTTP ${res.status})`,
          };
          return NextResponse.json(payload, {
            status: 200,
            headers: { "Cache-Control": "no-store" },
          });
        }

        const rawJson = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        const sanitized = sanitizeWorkerPayload(rawJson);
        const payload: OpsWhatsappStateDto = {
          state: "online",
          workerOnline: true,
          ...sanitized,
        };
        return NextResponse.json(payload, {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        });
      } catch {
        const payload: OpsWhatsappStateDto = {
          state: "offline",
          workerOnline: false,
          status: "OFFLINE",
          phone: null,
          qrDataUrl: null,
          pairingCode: null,
          error: "WhatsApp worker service is offline or unreachable",
        };
        return NextResponse.json(payload, {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        });
      }
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}

/**
 * Factory for `POST /api/ops/whatsapp` (`super_admin` only).
 * Proxies `link_qr`, `link_pairing`, `logout`, and `test_send` cleanly to `WA_WORKER_URL`.
 */
export function createPostOpsWhatsappHandler(deps: OpsWhatsappHandlerDeps = {}) {
  const verifier = deps.verifier ?? defaultSessionVerifier;

  return async function POST(request: Request): Promise<Response> {
    try {
      const envSource = deps.envSource ?? process.env;
      const actor = await resolveServerActor(verifier, request);
      assertSuperAdmin(actor);

      const body = await parseStrictJsonBody(opsWhatsappPostSchema, request);
      await verifyLiveSuperAdminRole(actor, deps.dbClient, envSource);

      let workerEnv;
      try {
        workerEnv = getWhatsappWorkerEnv(envSource);
      } catch {
        throw new HttpApiError(
          500,
          "internal_error",
          "WhatsApp worker secret configuration is invalid"
        );
      }

      if (!workerEnv) {
        return NextResponse.json(
          {
            state: "unconfigured",
            workerOnline: false,
            status: "UNCONFIGURED",
            error: {
              code: "rule_violation",
              message: "WhatsApp worker is not configured (WA_WORKER_URL unset)",
            },
          },
          {
            status: 503,
            headers: { "Cache-Control": "no-store" },
          }
        );
      }

      if (body.action === "link_qr") {
        const res = await fetch(`${workerEnv.url}/link/qr`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workerEnv.secret}`,
          },
          body: JSON.stringify({ forceNew: Boolean(body.forceNew) }),
          signal: AbortSignal.timeout(20_000),
          cache: "no-store",
        }).catch(() => null);

        if (!res) {
          throw new HttpApiError(
            503,
            "internal_error",
            "WhatsApp worker service is offline or unreachable"
          );
        }

        const raw = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        if (!res.ok) {
          throw new HttpApiError(
            res.status >= 400 && res.status < 500 ? res.status : 502,
            "rule_violation",
            typeof raw.error === "string"
              ? raw.error
              : "Failed to generate WhatsApp QR code"
          );
        }

        return NextResponse.json(
          {
            ok: true,
            qrDataUrl: sanitizeQrDataUrl(raw.qrDataUrl),
          },
          {
            status: 200,
            headers: { "Cache-Control": "no-store" },
          }
        );
      }

      if (body.action === "link_pairing") {
        const normalized = normalizeIndianPhone(body.phone);
        if (!normalized) {
          throw new HttpApiError(
            400,
            "validation_failed",
            "Valid 10-digit Indian phone number is required"
          );
        }

        const res = await fetch(`${workerEnv.url}/link/pairing-code`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workerEnv.secret}`,
          },
          body: JSON.stringify({ phone: normalized.phoneDigits10 }),
          signal: AbortSignal.timeout(20_000),
          cache: "no-store",
        }).catch(() => null);

        if (!res) {
          throw new HttpApiError(
            503,
            "internal_error",
            "WhatsApp worker service is offline or unreachable"
          );
        }

        const raw = (await res.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        if (!res.ok) {
          throw new HttpApiError(
            res.status >= 400 && res.status < 500 ? res.status : 502,
            "rule_violation",
            typeof raw.error === "string"
              ? raw.error
              : "Failed to generate WhatsApp pairing code"
          );
        }

        const pairingCode =
          typeof raw.code === "string" && PAIRING_CODE_RE.test(raw.code.trim())
            ? raw.code.trim()
            : null;

        return NextResponse.json(
          { ok: true, code: pairingCode },
          {
            status: 200,
            headers: { "Cache-Control": "no-store" },
          }
        );
      }

      if (body.action === "logout") {
        const res = await fetch(`${workerEnv.url}/logout`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workerEnv.secret}`,
          },
          signal: AbortSignal.timeout(10_000),
          cache: "no-store",
        }).catch(() => null);

        if (!res) {
          throw new HttpApiError(
            503,
            "internal_error",
            "WhatsApp worker service is offline or unreachable"
          );
        }

        if (!res.ok) {
          throw new HttpApiError(
            502,
            "internal_error",
            "Failed to disconnect WhatsApp worker"
          );
        }

        return NextResponse.json(
          { ok: true },
          {
            status: 200,
            headers: { "Cache-Control": "no-store" },
          }
        );
      }

      // action === "test_send"
      const normalized = normalizeIndianPhone(body.to);
      if (!normalized) {
        throw new HttpApiError(
          400,
          "validation_failed",
          "Valid 10-digit Indian recipient number is required"
        );
      }

      const res = await fetch(`${workerEnv.url}/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${workerEnv.secret}`,
        },
        body: JSON.stringify({
          to: normalized.phoneDigits10,
          text: body.text,
        }),
        signal: AbortSignal.timeout(12_000),
        cache: "no-store",
      }).catch(() => null);

      if (!res) {
        throw new HttpApiError(
          503,
          "internal_error",
          "WhatsApp worker service is offline or unreachable"
        );
      }

      const raw = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!res.ok) {
        throw new HttpApiError(
          res.status >= 400 && res.status < 500 ? res.status : 502,
          "rule_violation",
          typeof raw.error === "string"
            ? raw.error
            : "WhatsApp message send failed"
        );
      }

      return NextResponse.json(
        {
          ok: true,
          id: typeof raw.id === "string" ? raw.id : null,
        },
        {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        }
      );
    } catch (err) {
      return apiErrorResponse(err);
    }
  };
}
