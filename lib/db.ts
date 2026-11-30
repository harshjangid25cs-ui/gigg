import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import pg, { type PoolConfig } from "pg";
import type { DB } from "@/types/database";
import { actorContextSchema, type ActorContext } from "@/lib/auth";
import { getRuntimeEnv } from "@/lib/env";

const { Pool } = pg;

export type DbClient = {
  db: Kysely<DB>;
  pool: pg.Pool;
  destroy: () => Promise<void>;
};

const globalForDb = globalThis as unknown as {
  _giggsDbClient: DbClient | undefined;
};

/**
 * Creates a Kysely + pg.Pool client pair.
 * Primarily used by tests (e.g., passing `{ max: 1 }` to verify pool reuse)
 * and internally by the runtime singleton. Raw `db` is never exported directly
 * at module level so callers cannot bypass transaction-local actor scoping.
 */
export function createDbClient(
  connectionString: string = getRuntimeEnv().DATABASE_URL,
  poolConfig?: Omit<PoolConfig, "connectionString">
): DbClient {
  const pool = new Pool({
    ...poolConfig,
    connectionString,
  });

  const db = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
  });

  return {
    db,
    pool,
    destroy: async () => {
      await db.destroy();
    },
  };
}

function getSingletonClient(): DbClient {
  if (!globalForDb._giggsDbClient) {
    globalForDb._giggsDbClient = createDbClient();
  }
  return globalForDb._giggsDbClient;
}

/**
 * Cleanly closes the singleton pg.Pool and Kysely instance.
 */
export async function closePool(): Promise<void> {
  if (globalForDb._giggsDbClient) {
    const client = globalForDb._giggsDbClient;
    globalForDb._giggsDbClient = undefined;
    await client.destroy();
  }
}

export const destroyDb = closePool;

/**
 * Executes `fn` inside a single database transaction scoped to the validated actor.
 * Sets `app.user_id` and `app.role` via transaction-local `pg_catalog.set_config(..., true)`
 * (never session-level `SET` and never named prepared statements) so settings never leak
 * across pooled connections.
 */
export async function withActor<T>(
  actor: ActorContext,
  fn: (trx: Transaction<DB>) => Promise<T>,
  customClient?: DbClient
): Promise<T> {
  const validActor = actorContextSchema.parse(actor);
  const client = customClient ?? getSingletonClient();

  return await client.db.transaction().execute(async (trx) => {
    await sql`
      SELECT
        pg_catalog.set_config('app.user_id', ${validActor.userId}, true),
        pg_catalog.set_config('app.role', ${validActor.role}, true)
    `.execute(trx);

    return await fn(trx);
  });
}

/**
 * Executes `fn` inside a single database transaction with actor settings explicitly cleared.
 * Reserved for internal system callers (e.g., `/api/internal/tick`, webhooks calling
 * SECURITY DEFINER SQL functions).
 */
export async function withSystem<T>(
  fn: (trx: Transaction<DB>) => Promise<T>,
  customClient?: DbClient
): Promise<T> {
  const client = customClient ?? getSingletonClient();

  return await client.db.transaction().execute(async (trx) => {
    await sql`
      SELECT
        pg_catalog.set_config('app.user_id', '', true),
        pg_catalog.set_config('app.role', '', true)
    `.execute(trx);

    return await fn(trx);
  });
}
