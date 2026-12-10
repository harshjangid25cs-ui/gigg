import type { Transaction } from "kysely";
import { ForbiddenRoleError, type ActorContext, type AppRole } from "@/lib/auth";
import { withActor, type DbClient } from "@/lib/db";
import type { DB } from "@/types/database";

/**
 * Verifies inside the active `withActor` transaction that `public.users.role` still
 * matches the expected privileged role, enforcing immediate revocation upon demotion
 * without waiting for session cookie expiry.
 */
export async function assertLiveActorRole(
  actor: ActorContext,
  expectedRole: AppRole,
  trx: Transaction<DB>
): Promise<void> {
  const row = await trx
    .selectFrom("users")
    .select("role")
    .where("id", "=", actor.userId)
    .executeTakeFirst();

  if (!row || row.role !== expectedRole) {
    throw new ForbiddenRoleError(`Live ${expectedRole} role is required`);
  }
}

/**
 * Wraps `withActor` for `super_admin` handlers, validating cookie role first and then
 * confirming live `public.users.role === 'super_admin'` inside the transaction.
 */
export async function withLiveSuperAdminActor<T>(
  actor: ActorContext,
  fn: (trx: Transaction<DB>) => Promise<T>,
  dbClient?: DbClient
): Promise<T> {
  if (actor.role !== "super_admin") {
    throw new ForbiddenRoleError("super_admin role required");
  }

  return withActor(
    actor,
    async (trx) => {
      await assertLiveActorRole(actor, "super_admin", trx);
      return fn(trx);
    },
    dbClient
  );
}

/**
 * Standalone live-role verification for privileged handlers that proxy to external
 * workers (e.g. `GET/POST /api/ops/whatsapp`) without opening a business transaction.
 */
export async function verifyLiveSuperAdminRole(
  actor: ActorContext,
  dbClient?: DbClient,
  envSource: Record<string, string | undefined> = process.env
): Promise<void> {
  if (actor.role !== "super_admin") {
    throw new ForbiddenRoleError("super_admin role required");
  }
  if (!dbClient && !envSource.DATABASE_URL) {
    return;
  }

  await withActor(
    actor,
    async (trx) => {
      await assertLiveActorRole(actor, "super_admin", trx);
    },
    dbClient
  );
}
