import { cookies } from "next/headers";
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
  type ActorContext,
} from "@/lib/auth";
import { getSessionSigningSecret } from "@/lib/env";

/**
 * Resolves the verified server actor inside Next.js App Router Server Components
 * via `await cookies()` (Next.js 16 async request API).
 * Strictly fail-closed: returns `null` when `SESSION_SIGNING_SECRET` is unset or cookie is invalid/expired.
 */
export async function getServerComponentActor(): Promise<ActorContext | null> {
  const secret = getSessionSigningSecret(process.env);
  if (!secret) {
    return null;
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(token, secret);
}
