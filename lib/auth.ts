import crypto from "node:crypto";
import * as z from "zod";
import { getSessionSigningSecret } from "@/lib/env";

/**
 * Canonical application roles matching `docs/SECURITY.md`.
 * Roles come strictly from the verified server session, never from client input.
 */
export const APP_ROLES = ["customer", "worker", "society_admin", "super_admin"] as const;

export const appRoleSchema = z.enum(APP_ROLES);
export type AppRole = z.infer<typeof appRoleSchema>;

export const actorContextSchema = z.object({
  userId: z.uuid(),
  role: appRoleSchema,
});

export type ActorContext = z.infer<typeof actorContextSchema>;

export const SESSION_COOKIE_NAME = "giggs_session";

/**
 * Result returned by an auth provider verifier (concrete provider pending O-03).
 */
export type VerifiedSession = {
  userId: unknown;
  role: unknown;
};

export interface AuthSessionVerifier {
  verifySession(request: Request): Promise<VerifiedSession | null>;
}

export class UnauthenticatedError extends Error {
  readonly code = "unauthenticated";

  constructor(message = "Authentication required") {
    super(message);
    this.name = "UnauthenticatedError";
  }
}

export class ForbiddenRoleError extends Error {
  readonly code = "forbidden";

  constructor(message = "Invalid or unauthorized actor session") {
    super(message);
    this.name = "ForbiddenRoleError";
  }
}

/**
 * Extracts and validates the acting user ID and role exclusively from a verified server session.
 * Rejects unauthenticated requests and malformed/invalid roles (fail-closed).
 * Never reads actor identity or role from request headers, query parameters, or request body.
 */
export async function resolveServerActor(
  verifier: AuthSessionVerifier,
  request: Request
): Promise<ActorContext> {
  const session = await verifier.verifySession(request);
  if (!session) {
    throw new UnauthenticatedError();
  }

  const parsed = actorContextSchema.safeParse({
    userId: session.userId,
    role: session.role,
  });

  if (!parsed.success) {
    throw new ForbiddenRoleError();
  }

  return parsed.data;
}

/**
 * Fail-closed default verifier while O-03 (auth provider) remains open.
 * Always yields `null`, causing `resolveServerActor` to reject with `UnauthenticatedError` (401).
 */
export const unconfiguredAuthVerifier: AuthSessionVerifier = {
  async verifySession() {
    return null;
  },
};

function computeHmacSha256(payloadB64: string, secret: string): Buffer {
  return crypto.createHmac("sha256", secret).update(payloadB64, "utf8").digest();
}

/**
 * Signs an actor session payload with HMAC-SHA256 for the `HttpOnly; SameSite=Lax` cookie.
 * Requires a 32+ character `secret`.
 */
export function signSessionToken(
  params: { userId: string; role: AppRole; expSeconds: number },
  secret: string
): string {
  if (!secret || secret.length < 32) {
    throw new Error("Session signing secret must be at least 32 characters");
  }
  const actor = actorContextSchema.parse({
    userId: params.userId,
    role: params.role,
  });
  if (!Number.isInteger(params.expSeconds) || params.expSeconds <= 0) {
    throw new Error("Invalid session expiration timestamp");
  }

  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: actor.userId,
      role: actor.role,
      exp: params.expSeconds,
    }),
    "utf8"
  ).toString("base64url");

  const sigB64 = computeHmacSha256(payloadB64, secret).toString("base64url");
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies an HMAC-SHA256 signed session cookie token.
 * Fail-closed: returns `null` when secret is missing/short, signature does not match,
 * payload is malformed, or `exp` has elapsed. Uses `crypto.timingSafeEqual`.
 */
export function verifySessionToken(
  token: string | undefined | null,
  secret: string | undefined | null,
  nowEpochSeconds: number = Math.floor(Date.now() / 1000)
): ActorContext | null {
  if (!token || !secret || secret.length < 32) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }

  const [payloadB64, sigB64] = parts;
  const expectedSig = computeHmacSha256(payloadB64, secret);
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }

  if (actualSig.length !== expectedSig.length) {
    return null;
  }

  if (!crypto.timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }

  if (expectedSig.toString("base64url") !== sigB64) {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (typeof parsedJson !== "object" || parsedJson === null) {
    return null;
  }

  const payload = parsedJson as { sub?: unknown; role?: unknown; exp?: unknown };
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowEpochSeconds
  ) {
    return null;
  }

  const actorParsed = actorContextSchema.safeParse({
    userId: payload.sub,
    role: payload.role,
  });
  if (!actorParsed.success) {
    return null;
  }

  return actorParsed.data;
}

export function extractCookieValue(
  cookieHeader: string | null,
  cookieName: string
): string | null {
  if (!cookieHeader) {
    return null;
  }

  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex === -1) continue;
    const name = pair.slice(0, eqIndex).trim();
    if (name === cookieName) {
      const value = pair.slice(eqIndex + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return null;
}

/**
 * AuthSessionVerifier backed by the server-only HMAC-SHA256 `giggs_session` cookie.
 * Strictly fail-closed (`null -> 401`) whenever `SESSION_SIGNING_SECRET` is unset,
 * cookie is missing, signature fails, or token is expired.
 */
export function createSignedCookieAuthVerifier(
  envSource?: Record<string, string | undefined>
): AuthSessionVerifier {
  return {
    async verifySession(request: Request): Promise<VerifiedSession | null> {
      const secret = getSessionSigningSecret(envSource ?? process.env);
      if (!secret) {
        return null;
      }
      const token = extractCookieValue(
        request.headers.get("cookie"),
        SESSION_COOKIE_NAME
      );
      return verifySessionToken(token, secret);
    },
  };
}

export const defaultSessionVerifier = createSignedCookieAuthVerifier();
