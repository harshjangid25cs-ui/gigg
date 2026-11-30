import { afterAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { assertLocalDbUrl } from "@/scripts/assert-local-db.mjs";
import { closePool, createDbClient, withActor, withSystem } from "@/lib/db";

const LOCAL_APP_DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgres://giggs_app_local:giggs_app_local@localhost:5433/giggs_dev?sslmode=disable";

assertLocalDbUrl(LOCAL_APP_DATABASE_URL);

// Force pool max: 1 so every sequential call must reuse the exact same Postgres backend connection.
const singleConnClient = createDbClient(LOCAL_APP_DATABASE_URL, { max: 1 });

describe("withActor Connection Pool Reuse & Leak Prevention (max: 1)", () => {
  afterAll(async () => {
    await singleConnClient.destroy();
    await closePool();
  });

  it("does not leak app.user_id or app.role across sequential transactions or after rollback", async () => {
    const uuidA = "11111111-1111-4111-8111-111111111111";
    const uuidB = "22222222-2222-4222-8222-222222222222";

    const readIdentity = async (
      trx: Parameters<Parameters<typeof withActor>[1]>[0]
    ) => {
      const res = await sql<{
        user_id: string | null;
        role: string | null;
        pid: number;
        current_user: string;
      }>`
        SELECT
          public.app_user_id()::text AS user_id,
          public.app_role() AS role,
          pg_backend_pid() AS pid,
          current_user::text AS current_user
      `.execute(trx);
      return res.rows[0];
    };

    // 1. First actor transaction
    const first = await withActor(
      { userId: uuidA, role: "customer" },
      readIdentity,
      singleConnClient
    );
    expect(first?.user_id).toBe(uuidA);
    expect(first?.role).toBe("customer");
    expect(first?.current_user).toBe("giggs_app_local");

    // 2. Second actor transaction on the exact same backend PID
    const second = await withActor(
      { userId: uuidB, role: "worker" },
      readIdentity,
      singleConnClient
    );
    expect(second?.pid).toBe(first?.pid);
    expect(second?.user_id).toBe(uuidB);
    expect(second?.role).toBe("worker");

    // 3. Raw transaction without set_config on the same pool connection must see NULL (zero leak from commit)
    const afterCommitRaw = await singleConnClient.db.transaction().execute(readIdentity);
    expect(afterCommitRaw?.pid).toBe(first?.pid);
    expect(afterCommitRaw?.user_id).toBeNull();
    expect(afterCommitRaw?.role).toBeNull();

    // 4. Failing actor transaction (forces ROLLBACK)
    await expect(
      withActor(
        { userId: uuidA, role: "super_admin" },
        async () => {
          throw new Error("Simulated failure inside actor transaction");
        },
        singleConnClient
      )
    ).rejects.toThrow("Simulated failure inside actor transaction");

    // 5. Next raw transaction & withSystem on the same backend PID must see NULL (zero leak after rollback)
    const afterRollbackRaw = await singleConnClient.db.transaction().execute(readIdentity);
    expect(afterRollbackRaw?.pid).toBe(first?.pid);
    expect(afterRollbackRaw?.user_id).toBeNull();
    expect(afterRollbackRaw?.role).toBeNull();

    const sys = await withSystem(readIdentity, singleConnClient);
    expect(sys?.pid).toBe(first?.pid);
    expect(sys?.user_id).toBeNull();
    expect(sys?.role).toBeNull();
  });
});
