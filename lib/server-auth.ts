import { sql } from "kysely";
import { cookies } from "next/headers";
import {
  SESSION_COOKIE_NAME,
  verifySessionTokenWithMeta,
  type ActorContext,
  type AppRole,
} from "@/lib/auth";
import { withSystem } from "@/lib/db";
import { getSessionSigningSecret } from "@/lib/env";

/**
 * Resolves the verified server actor inside Next.js App Router Server Components
 * via `await cookies()` (Next.js 16 async request API).
 * Strictly fail-closed: returns `null` when `SESSION_SIGNING_SECRET` is unset,
 * cookie is invalid/expired, or `token_version` / live `role` fails Postgres verification.
 */
export async function getServerComponentActor(): Promise<ActorContext | null> {
  const secret = getSessionSigningSecret(process.env);
  if (!secret) {
    return null;
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const meta = verifySessionTokenWithMeta(token, secret);
  if (!meta) {
    return null;
  }

  if (meta.tokenVersion !== undefined && process.env.DATABASE_URL) {
    try {
      const live = await withSystem(async (trx) => {
        const res = await sql<{ role: AppRole; token_version: number }>`
          SELECT role, token_version
          FROM public.verify_live_session_state(${meta.userId}::uuid)
        `.execute(trx);
        return res.rows[0] ?? null;
      });
      if (
        !live ||
        Number(live.token_version) !== meta.tokenVersion ||
        live.role !== meta.role
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }

  return { userId: meta.userId, role: meta.role };
}
