import * as z from "zod";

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
