import { describe, expect, it } from "vitest";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from "kysely";
import type { DB } from "@/types/database";
import {
  APP_ROLES,
  ForbiddenRoleError,
  UnauthenticatedError,
  resolveServerActor,
  type AuthSessionVerifier,
} from "@/lib/auth";
import { withActor, withSystem, type DbClient } from "@/lib/db";

class RecordingDriver extends DummyDriver {
  constructor(
    private readonly queries: Array<{ sql: string; parameters: readonly unknown[] }>
  ) {
    super();
  }

  override async acquireConnection(): Promise<DatabaseConnection> {
    const queries = this.queries;
    return {
      async executeQuery<R>(compiled: CompiledQuery<unknown>): Promise<QueryResult<R>> {
        queries.push({ sql: compiled.sql, parameters: compiled.parameters });
        return { rows: [] as R[] };
      },
      async *streamQuery(): AsyncIterableIterator<never> {
        throw new Error("streamQuery not implemented in unit mock");
      },
    };
  }
}

function createFakeClient() {
  const executedQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];

  const fakeDb = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new RecordingDriver(executedQueries),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  const fakeClient: DbClient = {
    db: fakeDb,
    pool: {} as DbClient["pool"],
    destroy: async () => {
      await fakeDb.destroy();
    },
  };

  return { fakeClient, executedQueries };
}

describe("Server Identity & Actor Scoping (Unit)", () => {
  it("resolveServerActor ignores spoofed client headers and reads only verified session", async () => {
    const verifiedUserId = "11111111-1111-4111-8111-111111111111";
    const verifier: AuthSessionVerifier = {
      verifySession: async () => ({ userId: verifiedUserId, role: "worker" }),
    };

    const req = new Request("http://localhost/api/test", {
      method: "POST",
      headers: {
        "x-user-id": "99999999-9999-4999-8999-999999999999",
        "x-role": "super_admin",
      },
    });

    const actor = await resolveServerActor(verifier, req);
    expect(actor).toEqual({ userId: verifiedUserId, role: "worker" });
  });

  it("resolveServerActor fails closed when session is null or role is invalid", async () => {
    const nullVerifier: AuthSessionVerifier = { verifySession: async () => null };
    await expect(
      resolveServerActor(nullVerifier, new Request("http://localhost/api/test"))
    ).rejects.toBeInstanceOf(UnauthenticatedError);

    const badRoleVerifier: AuthSessionVerifier = {
      verifySession: async () => ({
        userId: "11111111-1111-4111-8111-111111111111",
        role: "admin",
      }),
    };
    await expect(
      resolveServerActor(badRoleVerifier, new Request("http://localhost/api/test"))
    ).rejects.toBeInstanceOf(ForbiddenRoleError);
  });

  it("withActor rejects invalid role or non-UUID userId before opening a transaction", async () => {
    const { fakeClient, executedQueries } = createFakeClient();

    await expect(
      withActor(
        { userId: "not-a-uuid", role: "customer" },
        async () => "ok",
        fakeClient
      )
    ).rejects.toThrow();

    await expect(
      withActor(
        {
          userId: "11111111-1111-4111-8111-111111111111",
          role: "admin" as (typeof APP_ROLES)[number],
        },
        async () => "ok",
        fakeClient
      )
    ).rejects.toThrow();

    expect(executedQueries).toHaveLength(0);
  });

  it("withActor executes transaction-local pg_catalog.set_config(..., true) and never session SET", async () => {
    const { fakeClient, executedQueries } = createFakeClient();
    const userId = "11111111-1111-4111-8111-111111111111";

    await withActor(
      { userId, role: "society_admin" },
      async () => "done",
      fakeClient
    );

    expect(executedQueries).toHaveLength(1);
    expect(executedQueries[0]?.sql).toContain("pg_catalog.set_config('app.user_id', $1, true)");
    expect(executedQueries[0]?.sql).toContain("pg_catalog.set_config('app.role', $2, true)");
    expect(executedQueries[0]?.sql).not.toMatch(/\bSET\s+SESSION\b|\bSET\s+app\./i);
    expect(executedQueries[0]?.parameters).toEqual([userId, "society_admin"]);
  });

  it("withSystem explicitly clears app.user_id and app.role with transaction-local set_config", async () => {
    const { fakeClient, executedQueries } = createFakeClient();

    await withSystem(async () => "system-ok", fakeClient);

    expect(executedQueries).toHaveLength(1);
    expect(executedQueries[0]?.sql).toContain("pg_catalog.set_config('app.user_id', '', true)");
    expect(executedQueries[0]?.sql).toContain("pg_catalog.set_config('app.role', '', true)");
    expect(executedQueries[0]?.parameters).toEqual([]);
  });
});
