# Plan T02: Database Identity Functions, Actor-Scoped Kysely Helper & Leak Tests

**Task ID:** `T02`  
**Done when:** Unset actor reads and writes nothing; `app_user_id()` and `app_role()` return `NULL` when unset/empty/invalid; two sequential `withActor` calls on a `max: 1` pool and rollback tests prove zero setting leak across transactions on the same connection; role cannot come from client input. *(Pending `O-03` for external auth provider SDK integration — see Section 4.)*

---

## 0. Docs & Files Read

- `AGENTS.md` (hard rules, source of truth, working agreement)
- `docs/TASKS.md` (`T02` scope and done-when)
- `docs/ARCHITECTURE.md` (request lifecycle, fixed function names `app_user_id()` and `app_role()`, `set_config(..., true)`)
- `docs/SECURITY.md` (4 roles: `customer`, `worker`, `society_admin`, `super_admin`; unset-actor fail-closed rule; `giggs_app` & `giggs_owner`)
- `docs/DECISIONS.md` (`D-04`, `D-05`, `D-06`, `P-16`, `O-03`)
- `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`
- Existing code: `lib/env.ts`, `types/database.ts`, `scripts/db-test.mjs`, `scripts/assert-local-db.mjs`, `vitest.config.ts`

---

## 1. SQL Migration in `db/migrations/`

Create `db/migrations/202611300003_identity_functions.sql` (with `-- migrate:up` and `-- migrate:down`):

### 1.1 `public.app_user_id()`
- Reads `NULLIF(current_setting('app.user_id', true), '')`.
- Validates UUID format safely (returns `NULL` on unset, empty string, or malformed non-UUID text — **never throws**).
- Marked `STABLE`, `SECURITY INVOKER`, `SET search_path = ''`, owned by `giggs_owner`.

```sql
CREATE OR REPLACE FUNCTION public.app_user_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  raw_val text;
BEGIN
  raw_val := NULLIF(pg_catalog.current_setting('app.user_id', true), '');
  IF raw_val IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN raw_val::uuid;
EXCEPTION
  WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$;
```

### 1.2 `public.app_role()`
- Reads `NULLIF(current_setting('app.role', true), '')`.
- Validates strictly against the 4 roles in `docs/SECURITY.md`: `'customer'`, `'worker'`, `'society_admin'`, `'super_admin'`.
- Any unset, empty, unknown, or case-mismatched value returns `NULL` (fail-closed; never defaults to any role).
- Marked `STABLE`, `SECURITY INVOKER`, `SET search_path = ''`, owned by `giggs_owner`.

```sql
CREATE OR REPLACE FUNCTION public.app_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE pg_catalog.nullif(pg_catalog.current_setting('app.role', true), '')
    WHEN 'customer' THEN 'customer'
    WHEN 'worker' THEN 'worker'
    WHEN 'society_admin' THEN 'society_admin'
    WHEN 'super_admin' THEN 'super_admin'
    ELSE NULL
  END;
$$;
```

### 1.3 Ownership & Execute Grants
- `ALTER FUNCTION public.app_user_id() OWNER TO giggs_owner;`
- `ALTER FUNCTION public.app_role() OWNER TO giggs_owner;`
- `REVOKE ALL ON FUNCTION public.app_user_id() FROM PUBLIC;`
- `REVOKE ALL ON FUNCTION public.app_role() FROM PUBLIC;`
- `GRANT EXECUTE ON FUNCTION public.app_user_id() TO giggs_app;`
- `GRANT EXECUTE ON FUNCTION public.app_role() TO giggs_app;`
- `-- migrate:down` revokes and drops both functions cleanly.

*(Note: `docs/ARCHITECTURE.md` says "Database functions (names are fixed; do not rename or add others without asking)". See Question 4.2 regarding whether any additional T03 RLS helper functions are desired now or deferred.)*

---

## 2. Server-Side Kysely DB Module & Identity Types

### 2.1 `lib/auth.ts` (Actor Types & Session Contract — Pending `O-03`)
- Defines the canonical role schema/type matching `docs/SECURITY.md` (`APP_ROLES = ["customer", "worker", "society_admin", "super_admin"] as const`) using `zod`:
  - `ActorContext`: `{ userId: string /* uuid */; role: AppRole }` validated with `zod` (`z.uuid()`, `z.enum(APP_ROLES)`).
- Defines `resolveServerActor(...)` / session verification contract interface that reads identity strictly from verified server session state (throwing `UnauthenticatedError` when absent, and **never** accepting `userId` or `role` from request body, query params, or unverified client headers). Concrete third-party provider verification stays stubbed/typed until `O-03` is resolved (Question 4.1).

### 2.2 `lib/db.ts` (Server-Only `pg` Pool + `Kysely<DB>`)
- **No direct raw `db` export**: callers cannot run queries outside a transaction context.
- **Singleton Pool / Kysely management**:
  - Uses `pg` `Pool` + `Kysely<DB>` with `PostgresDialect` (per `D-04`), reading `DATABASE_URL` via `lib/env.ts`.
  - Exports `createDbClient(connectionString, poolOptions?)` (used by tests to pass `{ max: 1 }` explicitly) and `getPool()` / `closeDb()` for graceful cleanup.
- **`withActor<T>(actor: ActorContext, fn: (trx: Transaction<DB>) => Promise<T>, client?: Kysely<DB>): Promise<T>`**:
  1. Validates `actor` (`userId` must be a valid UUID, `role` must be one of `APP_ROLES`) **before** starting the transaction.
  2. Opens `await db.transaction().execute(async (trx) => { ... })`.
  3. Runs a single parameterized statement first inside the transaction:
     ```ts
     await sql`SELECT set_config('app.user_id', ${validActor.userId}, true), set_config('app.role', ${validActor.role}, true)`.execute(trx);
     ```
     (`true` = `is_local`, strictly transaction-scoped — never `SET` or `set_config(..., false)`).
  4. Executes `await fn(trx)` and returns its result (automatically rolling back if `fn` throws).
- **`withSystem<T>(fn: (trx: Transaction<DB>) => Promise<T>, client?: Kysely<DB>): Promise<T>`**:
  - For internal/system paths (`POST /api/internal/tick`, `POST /api/webhooks/{provider}` calling `SECURITY DEFINER` SQL functions).
  - Opens `db.transaction()` and explicitly clears actor settings (`SELECT set_config('app.user_id', '', true), set_config('app.role', '', true)`) so stale settings cannot exist and `app_user_id()` / `app_role()` evaluate to `NULL`.

---

## 3. Verification Tests & Script Updates

### 3.1 SQL Tests (`db/tests/004_identity_functions.sql`)
Runs via `npm run db:test` (strictly against local Docker Postgres on port `5433`):
1. **Unset & empty fail-closed checks:** As `giggs_app`, with nothing set -> `app_user_id()` IS NULL and `app_role()` IS NULL.
2. **Empty string & invalid values:** `set_config('app.user_id', '', true)`, `set_config('app.user_id', 'not-a-uuid', true)` -> `app_user_id()` IS NULL (no exception). `set_config('app.role', '', true)`, `set_config('app.role', 'admin', true)`, `set_config('app.role', 'CUSTOMER', true)` -> `app_role()` IS NULL.
3. **Valid actor values:** For each of `'customer'`, `'worker'`, `'society_admin'`, `'super_admin'` with a valid UUID -> `app_user_id()` and `app_role()` return exact values.
4. **Transaction-local cleanup across `COMMIT` and `ROLLBACK`:**
   - Transaction 1 sets `app.user_id` & `app.role` with `set_config(..., true)` and commits -> subsequent read on the **same connection** outside a transaction / in Transaction 2 sees `NULL` for both.
   - Transaction 3 sets `app.user_id` & `app.role` with `set_config(..., true)` and rolls back -> subsequent read on the **same connection** sees `NULL` for both.
5. **Unset actor write denial:** As `giggs_app` with unset actor, verify `SELECT`/`INSERT`/`UPDATE`/`DELETE` on tables reads 0 rows and fails writes cleanly.

### 3.2 Unit & Pool Integration Tests
- **Unit tests (`tests/unit/db.test.ts` — runs in `npm run check`):**
  - Verifies `withActor` rejects invalid `role` (e.g. `'admin'`, `''`, client-injected arbitrary role) and invalid `userId` (non-UUID) before touching the DB.
  - Verifies `withActor` calls `set_config(..., true)` (is_local = `true`) and never emits session-level `SET`.
  - Verifies `ActorContext` / `resolveServerActor` fails closed when session is unauthenticated and ignores spoofed client fields.
- **Live Postgres Integration Test (`tests/integration/with-actor.test.ts` — runs against local Docker Postgres on port 5433 via `npm run db:test`, guarded by `assertLocalDbUrl`):**
  - Creates a `pg.Pool` with **`max: 1`** (forcing single-connection reuse) and optional `pg_backend_pid()` check proving both calls execute on the exact same Postgres backend PID.
  - **Sequential reuse test:** Call 1 runs `withActor({ userId: uuidA, role: "customer" }, ...)` and reads `app_user_id()`, `app_role()`, `pg_backend_pid()`. Call 2 runs `withActor({ userId: uuidB, role: "worker" }, ...)` and verifies Call 2 sees `uuidB`/`"worker"` (same PID), and Call 3 runs `withSystem(...)` on the same `max: 1` pool and verifies both `app_user_id()` and `app_role()` are `null`.
  - **Rollback leak test:** Call 1 runs `withActor({ userId: uuidA, role: "super_admin" }, ...)` and throws an error mid-transaction (forcing `ROLLBACK`); Call 2 runs `withSystem(...)` on the same `max: 1` pool (`pg_backend_pid()` identical) and asserts `app_user_id() === null` and `app_role() === null`.
- Update `scripts/db-test.mjs` so `npm run db:test` runs all `db/tests/*.sql` files **and** `npx vitest run tests/integration/` (keeping `npm run check` sandbox-safe and fast by running `tests/unit/` only in `check`, or configuring `vitest.config.ts` so `tests/unit` runs in `npm run check` and `tests/integration` runs in `npm run db:test`).

---

## 4. Ambiguities & Questions (Please Confirm Before Implementation)

1. **`O-03` Auth Provider Integration in `docs/TASKS.md` (`T02`):**
   - `docs/TASKS.md` lists `"auth provider integration"` and `"Needs O-03 answered"` under `T02`, while `O-03` remains open in `docs/DECISIONS.md` (no provider chosen yet).
   - **Question:** Should `T02` implement `app_user_id()`, `app_role()`, `lib/db.ts` (`withActor` / `withSystem`), and a strict server-session `ActorContext` interface/contract in `lib/auth.ts` now — leaving only the provider-specific token/OTP verifier adapter pluggable until you decide `O-03` — OR have you selected an auth provider for `O-03` now?

2. **Additional Helper Functions for `T03` RLS Policies (`docs/ARCHITECTURE.md` vs Prompt Item 1):**
   - Prompt item 1 mentions `"creating app_user_id() and app_role() (and any helper needed by T03 RLS policies)"`, while `docs/ARCHITECTURE.md` states `"Database functions (names are fixed; do not rename or add others without asking)"` and lists only `app_user_id()` and `app_role()` for identity.
   - **Question:** Should `T02` create **only** `app_user_id()` and `app_role()` (matching `docs/ARCHITECTURE.md`), and keep `T03` RLS policies inline using `(select public.app_user_id())` and `(select public.app_role())`?

3. **Local Docker Connection Role in `DATABASE_URL` (`giggs_app` vs `postgres`):**
   - Currently `.env.example` uses `postgres:postgres@localhost:5433/giggs_dev?sslmode=disable` (`postgres` is superuser and bypasses RLS unless `SET LOCAL ROLE giggs_app` is used), whereas on Neon `DATABASE_URL` connects as a non-superuser role inheriting `giggs_app` (`D-06`).
   - **Question:** Should `scripts/db-reset.mjs` create a local-only non-superuser login role `giggs_app_local` (inheriting `giggs_app`, `NOBYPASSRLS`, password `giggs_app_local`) after running migrations on local Docker and update `.env.example`'s `DATABASE_URL` to use it, so local `lib/db.ts` and `withActor` integration tests run directly with `giggs_app` `NOBYPASSRLS` privileges (matching Neon)? *(Or keep `.env.example` as `postgres` and use `SET LOCAL ROLE giggs_app` inside tests?)*

4. **`lib/env.ts` Validation at Runtime (`DATABASE_URL` vs `MIGRATION_DATABASE_URL`):**
   - Currently `lib/env.ts` requires **both** `DATABASE_URL` and `MIGRATION_DATABASE_URL` in `envSchema`. At Next.js server runtime (`lib/db.ts`), production deployments only receive `DATABASE_URL` (not `MIGRATION_DATABASE_URL`).
   - **Question:** Should `lib/env.ts` keep `envSchema` requiring both for tooling/tests, and add a `getRuntimeEnv()` validating only `DATABASE_URL` for `lib/db.ts`?

5. **Vitest Integration Test Location (`npm run check` vs `npm run db:test`):**
   - `npm run check` runs inside the sandbox (without TCP access to Docker port `5433` on Windows).
   - **Question:** Confirm running mocked unit tests (`tests/unit/*.test.ts`) in `npm run check` and running the live-Postgres `max: 1` `withActor` integration test (`tests/integration/with-actor.test.ts`) as part of `npm run db:test`?
