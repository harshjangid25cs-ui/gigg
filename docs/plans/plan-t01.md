# Plan T01: Database Migrations, Roles, Grants, Typegen & SQL Test Harness

**Task ID:** `T01`  
**Done when:** Clean local reset AND the same migrations apply on a Neon branch; `npm run db:types` produces `types/database.ts`; `npm run db:test` and `npm run check` pass.

---

## 0. Docs Read & Recorded Decisions

### Docs Reviewed
- `AGENTS.md` (source of truth order, hard rules, working agreement)
- `docs/TASKS.md` (T01 scope and done-when criteria, T02/T03/T04/T15/T16 boundaries)
- `docs/schema.dbml` (all 16 enums, 22 tables, indexes, partial indexes, CHECK notes, generated column)
- `docs/SECURITY.md` (role x table x action matrix, `giggs_owner` / `giggs_app` split, RLS & view rules)
- `docs/DECISIONS.md` (D-01..D-06, P-01..P-23, open items O-01..O-14)
- `docs/MONEY_FLOW.md` (split math, `payments` sum check, `warranty_holds`, `payouts` uniqueness rules)
- `docs/STATE_MACHINE.md` & `docs/ARCHITECTURE.md` (status invariants, drive skill consistency, `job_events` / `ratings` triggers)
- `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`
- `.agents/skills/add-migration/SKILL.md`, `.agents/skills/write-rls-policy/SKILL.md`

### Decisions Recorded in `docs/DECISIONS.md`
- **D-05** (`users.id` type, unblocking T01 while keeping `O-03` open): `users.id` is `uuid primary key default gen_random_uuid()` owned by Giggs, independent of whichever auth provider is chosen in `O-03`. External auth subject mapping will be added when `O-03` is resolved.
- **D-06** (resolves `O-15`): Neon `dev` branch created; migrations are never run against production. All local T01 work and tests run strictly against the local Docker PostGIS container on port `5433` (enforced by `assertLocalDbUrl`).

---

## 1. Tooling Check & DevDependencies

Verified from the npm registry and local Windows environment (`where.exe dbmate` and `where.exe psql` are not present on host `PATH`, and `postgis/postgis:16-3.4` container `giggs_postgres` is healthy on port `5433`):

1. **`dbmate` (`2.38.2` on npm):**
   - `dbmate` publishes a wrapper package (`bin: dist/cli.js`) with `optionalDependencies` including `@dbmate/win32-x64@2.38.2` (precompiled Windows binary). This avoids Scoop or Docker mounts and works cleanly in PowerShell/Node scripts.
   - Because `pg_dump` is not installed on the Windows host and `docs/schema.dbml` is the schema reference, invoke `dbmate` with:
     - `--no-dump-schema` (prevents `pg_dump` invocation and unwanted `db/schema.sql` writes)
     - `--env MIGRATION_DATABASE_URL`
     - `--migrations-dir ./db/migrations`
   - Local Docker URLs must include `?sslmode=disable` (e.g., `postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable`) because `dbmate`'s Go Postgres driver defaults to `sslmode=require`.
2. **`kysely-codegen` (`0.20.0` on npm):**
   - `bin: dist/cli/bin.js`, `engines: ">=20.0.0"` (compatible with Node `26.13.1`).

### Exact Install Commands (run once approved)
```powershell
npm install -D dbmate kysely-codegen
```
Update `.env.example` local connection strings to include `?sslmode=disable`:
```env
DATABASE_URL="postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable"
MIGRATION_DATABASE_URL="postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable"
```

---

## 2. Roles & Privileges (`giggs_owner` and `giggs_app`)

Per `docs/SECURITY.md` and `docs/DECISIONS.md` (`D-04`, `P-16`):

### Role Creation (Idempotent across local Docker and Neon `dev` branch)
No passwords will ever be committed in migration SQL. Instead:
- Migration `001` ensures both roles exist idempotently (`NOLOGIN` by default if created by migration; on Neon, role passwords/logins are managed via Neon Console/CLI, while local `scripts/db-reset.mjs` can configure local test passwords after `dbmate up` if direct `giggs_app` connection tests are needed, or tests switch via `SET LOCAL ROLE giggs_app` inside transactions):

```sql
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'giggs_owner') THEN
    CREATE ROLE giggs_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'giggs_app') THEN
    CREATE ROLE giggs_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

-- Enforce runtime role flags even if pre-created externally
ALTER ROLE giggs_app WITH NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
```
*(See Question 6.2 regarding Neon `CREATEROLE` permissions and whether `giggs_owner`/`giggs_app` are pre-created on the Neon `dev` branch vs inside migration `001`.)*

### Schema & Table Privileges Matrix (`docs/SECURITY.md`)

- `REVOKE ALL ON SCHEMA public FROM PUBLIC;`
- `GRANT USAGE ON SCHEMA public TO giggs_app;`
- `GRANT ALL ON SCHEMA public TO giggs_owner;`
- All tables owned by `giggs_owner` (`ALTER TABLE ... OWNER TO giggs_owner;`).
- Every table has `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;` enabled in the creating migration (`SECURITY.md` line 36).
- **`giggs_app` table grants** (strictly matching `docs/SECURITY.md`; tables marked "via function" / "server" receive **no** `INSERT`, `UPDATE`, or `DELETE` grants for `giggs_app`):

| Table | `giggs_app` Grants | Rationale from `docs/SECURITY.md` |
|---|---|---|
| `users` | `SELECT` | `R own` / `R all`; no direct I/U/D |
| `device_tokens` | `SELECT, INSERT, UPDATE, DELETE` | `RIUD own` (C, W, A) |
| `payout_accounts` | `SELECT (id, user_id, account_type, upi_vpa, account_last4, ifsc, is_default, is_verified, created_at)` | `R own, safe columns via view; writes server`; excludes `provider_fund_account_id` |
| `worker_profiles` | `SELECT (user_id, kyc_status, aadhaar_last4, avg_rating, rating_count, is_available, location, last_seen_at)` | W `R own; U via function`; O `R all; kyc writes server`; excludes `kyc_provider_ref` |
| `skills` | `SELECT, INSERT, UPDATE, DELETE` | C/W/A `R`; O `RIUD` (gated by RLS in T03) |
| `services` | `SELECT, INSERT, UPDATE, DELETE` | C/W/A `R`; O `RIUD` (gated by RLS in T03) |
| `worker_skills` | `SELECT, INSERT, UPDATE, DELETE` | W `R own`; O `RIUD` |
| `societies` | `SELECT, INSERT, UPDATE, DELETE` | C `R own name`; A `R own; U name and address`; O `RIUD` |
| `flats` | `SELECT, INSERT, UPDATE, DELETE` | C `R own`; A `RIUD own`; O `RIUD` |
| `society_members` | `SELECT, INSERT, UPDATE, DELETE` | C `I own pending; R own`; A `R, U`; O `RIUD` |
| `drives` | `SELECT, INSERT, UPDATE, DELETE` | C/W `R`; A `RIUD own`; O `RIUD` |
| `jobs` | `SELECT` | `I via function`; status/claims via `SECURITY DEFINER` functions |
| `job_offers` | `SELECT` | W `R own`; O `R all`; writes via `advance_wave()` / `claim_job()` |
| `job_messages` | `SELECT, INSERT` | C/W `R and I on own job while channel open`; O `R all` (no U/D) |
| `price_revisions` | `SELECT` | C `R own; respond via function`; W `I via function; R own`; O `R all` |
| `job_events` | `SELECT` | Append-only via trigger; C/W `R own`; O `R all` |
| `payments` | `SELECT` | `create_payment_attempt()` / webhook `SECURITY DEFINER`; no direct writes |
| `warranty_holds` | `SELECT` | Server/functions only (`apply_payment_success`, `release_warranty_hold`, `assign_rework`) |
| `payouts` | `SELECT` | Server/functions only; W/A `R own`; O `R all` |
| `refunds` | `SELECT` | Server/functions only; C `R own`; O `R all` |
| `webhook_events` | *(none)* | `none` for C/W/A; `server only` for O (`REVOKE ALL ON webhook_events FROM giggs_app, PUBLIC`) |
| `warranty_claims` | `SELECT, INSERT, UPDATE` | C `I via function; R own`; W `R`; O `RIU` (see Question 6.3) |
| `disputes` | `SELECT, INSERT, UPDATE` | C/W `I; R own`; O `R and U` |
| `incidents` | `SELECT, INSERT, UPDATE` | C/W/A `I; R own`; O `RU` |
| `ratings` | `SELECT` | C `I once via function; R own`; W `R own`; O `R all` |

*Note on RLS Policies & `public_profiles`:* `TASKS.md` schedules `app_user_id()` / `app_role()` in **T02** and the RLS policies + `public_profiles` view in **T03**. Enabling RLS on every table in **T01** with no policies yet means Postgres denies all `giggs_app` row reads by default (fail-closed) while enforcing `GRANT`-level write denial immediately. See Question 6.1 to confirm this T01/T02/T03 boundary.

---

## 3. Initial Migration(s) in `db/migrations/`

We will create clean, sequential `dbmate` SQL migrations (both `-- migrate:up` and `-- migrate:down`):

### `db/migrations/202611300001_init_extensions_and_roles.sql`
- `CREATE EXTENSION IF NOT EXISTS postgis;`
- `CREATE EXTENSION IF NOT EXISTS pgcrypto;` (available on Postgres 16 / Neon; `gen_random_uuid()` is also built-in to PG13+)
- Idempotent role creation/configuration for `giggs_owner` and `giggs_app` (`NOBYPASSRLS`) and schema `public` privileges.

### `db/migrations/202611300002_init_schema.sql`
1. **Enums (all 16 from `docs/schema.dbml`):**
   - `kyc_status` (`pending`, `verified`, `rejected`)
   - `skill_level` (`standard`, `heavy`) — ordered intentionally so `heavy >= standard`
   - `membership_status` (`pending`, `approved`, `rejected`, `removed`)
   - `drive_status` (`collecting`, `open`, `assigned`, `in_progress`, `completed`, `expired`, `cancelled`)
   - `job_status` (`queued_for_drive`, `open`, `auto_assigned`, `assigned`, `arrived_on_site`, `price_revision_pending`, `in_progress`, `work_completed`, `payment_failed`, `paid_initial`, `warranty_claim_under_review`, `rework_in_progress`, `disputed`, `closed`, `expired`, `cancelled_by_customer`, `cancelled_by_worker`, `worker_no_show`)
   - `offer_status` (`sent`, `accepted`, `already_taken`, `declined`, `expired`)
   - `revision_status` (`pending`, `approved`, `rejected`)
   - `payment_status` (`pending`, `paid`, `failed`, `refunded`)
   - `hold_status` (`held`, `released_to_worker`, `forfeited_for_rework`)
   - `payout_type` (`worker_initial`, `warranty_hold_release`, `rework_worker`, `society_admin_commission`)
   - `payout_status` (`queued`, `processing`, `paid`, `failed`)
   - `refund_status` (`queued`, `processing`, `paid`, `failed`)
   - `claim_status` (`under_review`, `approved`, `rejected`, `resolved`)
   - `dispute_status` (`open`, `under_review`, `resolved`, `dismissed`)
   - `incident_type` (`sos`, `safety`, `misconduct`, `fraud`)
   - `incident_status` (`open`, `investigating`, `resolved`)

2. **Tables (all 22 in FK-dependency order, note `warranty_claims` created before `payouts` because `payouts.claim_id -> warranty_claims.id`):**
   1. `users` (`id uuid primary key default gen_random_uuid()`, `full_name varchar not null`, `phone varchar unique not null`, `created_at timestamptz not null default now()`)
   2. `device_tokens`
   3. `payout_accounts`
   4. `worker_profiles` (`location geography(Point, 4326)`)
   5. `skills`
   6. `worker_skills`
   7. `services` (`visit_fee numeric(10,2)`, `base_rate numeric(10,2)`)
   8. `societies` (`location geography(Point, 4326) not null`, `commission_bps int not null default 200`)
   9. `flats` (`UNIQUE (society_id, block, flat_number)`)
   10. `society_members` (`UNIQUE (user_id, flat_id)`)
   11. `drives`
   12. `jobs` (`location geography(Point, 4326) not null`, `base_price numeric(10,2)`, `final_price numeric(10,2)`, `box_code varchar(15) unique not null`, `status job_status not null default 'open'`)
   13. `job_offers` (`UNIQUE (job_id, worker_id)`)
   14. `job_messages`
   15. `price_revisions` (`CHECK (proposed_amount > 0)`)
   16. `job_events`
   17. `payments` (with `CHECK (worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount)`, `UNIQUE (job_id, attempt_number)`, `platform_net_revenue numeric(10,2) GENERATED ALWAYS AS (platform_gross_fee - gateway_fee - gst_amount - society_admin_commission) STORED`)
   18. `warranty_holds` (`CHECK (amount >= 0)`)
   19. `warranty_claims`
   20. `payouts` (`CHECK (amount > 0)`)
   21. `refunds` (`CHECK (amount > 0)`)
   22. `webhook_events` (`UNIQUE (provider, external_event_id)`)
   23. `disputes`
   24. `incidents` (`location geography(Point, 4326)`)
   25. `ratings` (`CHECK (score BETWEEN 1 AND 5)`)

   *(Count check: 25 physical tables total matching the 25 `Table` blocks in `docs/schema.dbml`.)*

3. **Indexes & Partial Unique Indexes:**
   - All indexes listed in `docs/schema.dbml` (B-tree, composite unique, GIST spatial `idx_workers_loc`, `idx_societies_loc`, `idx_jobs_loc`, plus `idx_incidents_loc` GIST on `incidents.location`, partial index `idx_jobs_open` on `jobs(status) WHERE status = 'open'`, partial unique index `idx_unique_core_payout` on `payouts(payment_id, payout_type)`).
   - Foreign-key join/RLS indexes per `.agents/rules/database.md` (e.g., `jobs(flat_id)`, `jobs(service_id)`, `price_revisions(proposed_by)`, `payouts(payment_id)`, `payouts(claim_id)`, `warranty_claims(rework_worker_id)`, `disputes(opened_by)`, `incidents(reporter_id)`).

4. **Check Constraints:**
   - Every explicit `CHECK` in `docs/schema.dbml` & `docs/MONEY_FLOW.md`:
     - `price_revisions`: `CHECK (proposed_amount > 0)`
     - `payments`: `CHECK (worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount)`
     - `warranty_holds`: `CHECK (amount >= 0)`
     - `payouts`: `CHECK (amount > 0)`
     - `refunds`: `CHECK (amount > 0)`
     - `ratings`: `CHECK (score BETWEEN 1 AND 5)`
   - Plus candidate note-derived CHECKs pending Question 6.4 (`platform`, `account_type`, `service_address`, non-negative money/bps bounds).

5. **Ownership, RLS Enablement & Grants (`db/migrations/202611300003_roles_rls_grants.sql` or at end of `0002`):**
   - `ALTER TABLE ... OWNER TO giggs_owner;` for all 25 tables.
   - `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;` for all 25 tables.
   - `REVOKE`/`GRANT` statements matching the table in Section 2.

6. **Triggers:**
   - Per `docs/TASKS.md`, `job_events` trigger belongs to **T04**, drive skill consistency check to **T15**, and rating triggers to **T16** (see Question 6.5).

---

## 4. Replacing T00 Package Scripts (`package.json` + `scripts/`)

### 4.1 `npm run db:reset` -> `scripts/db-reset.mjs`
1. Validate `DATABASE_URL` and `MIGRATION_DATABASE_URL` (if set) plus target local URL `postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable` using `assertLocalDbUrl()` (`scripts/assert-local-db.mjs`).
2. `docker compose down -v` and `docker compose up -d` (using pinned `postgis/postgis:16-3.4`).
3. Wait for `giggs_postgres` container healthcheck (`healthy`).
4. Run `dbmate`:
   ```text
   node ./node_modules/dbmate/dist/cli.js --env MIGRATION_DATABASE_URL --migrations-dir ./db/migrations --no-dump-schema up
   ```
   with `MIGRATION_DATABASE_URL="postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable"` explicitly passed in child env (never reading Neon `.env.local`).
5. Also ensure an idempotency test or second `dbmate up` succeeds cleanly with zero pending migrations.

### 4.2 `npm run db:types` -> `scripts/db-types.mjs` + `types/database.ts`
1. Enforce `assertLocalDbUrl()` on the target DB URL (`postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable`).
2. Define a small typed PostGIS geography helper type (`lib/db-types.ts` or inlined via `--custom-imports` / post-generation header — never `any`), e.g.:
   ```ts
   export type GeographyPoint = string; // EWKT/WKB hex or GeoJSON via ST_AsGeoJSON/ST_GeogFromText
   ```
   (or a branded type `export type GeographyPoint = string & { readonly __brand?: "GeographyPoint" }` / union with `GeoJSONPoint`, never `any`).
3. Run `kysely-codegen`:
   ```text
   node ./node_modules/kysely-codegen/dist/cli/bin.js --dialect postgres --url postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable --out-file types/database.ts --exclude-pattern "spatial_ref_sys|geography_columns|geometry_columns|schema_migrations" --overrides ...
   ```
   *(Exact CLI flags of installed `kysely-codegen@0.20.0` will be verified via `--help` before writing `scripts/db-types.mjs`.)*
4. Never hand-edit `types/database.ts`; fail `scripts/db-types.mjs` if `types/database.ts` contains `: any` or lacks the PostGIS columns (`worker_profiles.location`, `societies.location`, `jobs.location`, `incidents.location`).

### 4.3 `npm run db:test` -> `scripts/db-test.mjs` + `db/tests/*.sql`
1. Enforce `assertLocalDbUrl()` (`postgres://postgres:postgres@localhost:5433/giggs_dev?sslmode=disable`).
2. Connect using `pg` (`Pool`) and run every `.sql` file in `db/tests/` in sorted filename order (`001_schema_and_extensions.sql`, `002_constraints_and_indexes.sql`, `003_role_privileges.sql`), wrapping assertions in `BEGIN; ... ROLLBACK;` so tests leave a clean database (and failing immediately on non-zero exit if any `DO $$ ... RAISE EXCEPTION ... $$` fails).

---

## 5. Verification Plan

After approval and implementation, all of the following will be run and their real outputs shown:
1. **Tooling & Clean Reset Idempotency**:
   - `npm run db:reset` on a fresh volume -> creates DB, enables PostGIS, applies all migrations via `dbmate`.
   - Re-run `dbmate up --no-dump-schema` directly -> reports nothing pending (idempotent).
   - Run `npm run db:reset` a second time -> identical clean exit 0.
2. **Type Generation & Strict Typecheck**:
   - `npm run db:types` -> writes `types/database.ts` (all 25 tables + 16 enums, PostGIS columns typed with helper, zero `any`).
   - `npm run check` (`design:lint`, token drift, hardcoded guard, `tsc --noEmit`, `eslint`, `vitest`) -> passes 6/6.
3. **SQL Test Suite (`npm run db:test`) covering `db/tests/`**:
   - `001_schema_and_extensions.sql`: PostGIS installed (`postgis` in `pg_extension`), `ST_DWithin` works on `geography(Point, 4326)`, all 16 enums & 25 tables exist, GIST indexes exist, `payments.platform_net_revenue` generated column computes accurately.
   - `002_constraints_and_indexes.sql`:
     - `payments` split sum check rejects mismatched sum and accepts valid split (`400.00 + 40.00 + 60.00 = 500.00`).
     - `flats` unique `(society_id, block, flat_number)` rejects duplicates.
     - `price_revisions.proposed_amount > 0`, `warranty_holds.amount >= 0`, `payouts.amount > 0`, `refunds.amount > 0`, `ratings.score BETWEEN 1 AND 5` reject out-of-range values.
     - `idx_jobs_open` allows multiple closed/assigned rows and indexes `open` rows.
     - `idx_unique_core_payout` blocks duplicate `(payment_id, payout_type)` for `worker_initial` / `warranty_hold_release` (and `society_admin_commission` / `claim_id` per Question 6.1a).
   - `003_role_privileges.sql`:
     - Confirms `giggs_app` has `rolbypassrls = false`, `rolsuper = false`, `rolcreaterole = false`.
     - Executes `SET LOCAL ROLE giggs_app` and asserts `insufficient_privilege` (`SQLSTATE 42501`) when attempting direct `INSERT`/`UPDATE`/`DELETE` on "via function" / server-only tables (`users`, `payout_accounts`, `worker_profiles`, `jobs`, `job_offers`, `price_revisions`, `job_events`, `payments`, `warranty_holds`, `payouts`, `refunds`, `ratings`) and any `SELECT`/`INSERT` on `webhook_events`, plus denied `UPDATE`/`DELETE` on `job_messages` and denied `SELECT` on `payout_accounts.provider_fund_account_id` / `worker_profiles.kyc_provider_ref`.
4. **Neon `dev` Branch Check (per `TASKS.md` T01 "done when" & `D-06`)**:
   -Note: Wait for owner's explicit instruction/confirmation before applying the same `db/migrations` against the Neon `dev` branch via `MIGRATION_DATABASE_URL` in `.env.local` (never production).

---

## 6. Ambiguities, Conflicts & Questions (Please Answer Before Approval)

1. **Conflict — `payouts` partial unique index (`docs/schema.dbml` line 437 vs `docs/MONEY_FLOW.md` line 53):**
   - `docs/schema.dbml` line 437 specifies:
     `CREATE UNIQUE INDEX idx_unique_core_payout ON payouts(payment_id, payout_type) WHERE payout_type IN (worker_initial, warranty_hold_release)`
   - `docs/MONEY_FLOW.md` line 53 specifies:
     `Also enforce unique (payment_id, payout_type) for worker_initial, warranty_hold_release, and society_admin_commission, and unique claim_id for rework_worker.`
   - **Question:** Should the migration include `'society_admin_commission'` in `idx_unique_core_payout` AND add `CREATE UNIQUE INDEX idx_unique_rework_payout ON payouts(claim_id) WHERE claim_id IS NOT NULL` (and update `docs/schema.dbml` to match `MONEY_FLOW.md`)?

2. **Conflict — RLS Policy Timing (`docs/TASKS.md` vs `docs/SECURITY.md` line 36 / `.agents/rules/security.md` line 10):**
   - `docs/TASKS.md` schedules roles/schema in **T01**, `app_user_id()` / `app_role()` in **T02**, and RLS policies + `public_profiles` view in **T03**.
   - `docs/SECURITY.md` / `.agents/rules/security.md` say to enable RLS and add policies and grants in the table-creating migration.
   - **Question:** For T01, should we enable RLS (`ENABLE ROW LEVEL SECURITY`) on every table and apply `giggs_app` `GRANT`/`REVOKE` permissions now (default-denying row access safely until T02 adds `app_user_id()`/`app_role()` and T03 adds `CREATE POLICY` + views)?

3. **Clarification — Roles in Migrations on Neon (`dev` branch) vs Local Docker:**
   - On local Docker, `postgres` is superuser and can `CREATE ROLE giggs_owner` / `giggs_app` inside migration `001`. On a Neon branch, `neondb_owner` (`neon_superuser`) or `giggs_owner` runs migrations, and `CREATE ROLE` without passwords creates `NOLOGIN` roles (avoiding hardcoded passwords in git).
   - **Question:** Confirm that migration `001` should create `giggs_owner` and `giggs_app` idempotently as `NOLOGIN` without passwords in SQL (while Neon passwords/logins are managed in Neon, and local `scripts/db-reset.mjs` tests `giggs_app` via `SET LOCAL ROLE giggs_app` or local-only `ALTER ROLE` outside migrations)?

4. **Ambiguity — `warranty_claims` & Column-Level Read Restrictions in `docs/SECURITY.md`:**
   - `docs/SECURITY.md` line 28 marks `warranty_claims` as `C: I via function; R own` while `O: RIU`. Granting `INSERT, UPDATE` to `giggs_app` (to allow `O` in T03) allows `giggs_app` direct writes until T03's `CREATE POLICY` restricts `INSERT`/`UPDATE` to `app_role() = 'super_admin'`. Alternatively, should `warranty_claims` ops writes also go through a function, or keep `INSERT, UPDATE` grant for `O`?
   - `docs/SECURITY.md` lines 10, 11, 18, 43 forbid exposing `payout_accounts.provider_fund_account_id`, `worker_profiles.kyc_provider_ref`, and limit `society_admin` reads on `jobs`. Should T01 restrict `SELECT` on `payout_accounts` and `worker_profiles` via column-level `GRANT SELECT (...)` excluding those two secret columns?

5. **Ambiguity — Implicit Constraints in `docs/schema.dbml` Notes:**
   - Should T01 enforce `CHECK` constraints for notes that do not explicitly write `CHECK (...)`:
     - `device_tokens.platform IN ('android', 'ios', 'web')` (line 141)
     - `payout_accounts.account_type IN ('upi', 'bank_account')` (line 152)
     - `jobs`: `flat_id IS NOT NULL OR service_address IS NOT NULL` (line 288: `'Required when flat_id is NULL (direct booking)'`)
     - `societies.commission_bps BETWEEN 0 AND 10000` (line 222)
   - Or keep strictly the explicit `CHECK (...)` statements written in `docs/schema.dbml`?

6. **Clarification — Triggers Scope in T01 (`docs/TASKS.md` vs `docs/ARCHITECTURE.md`):**
   - `docs/TASKS.md` assigns `job_events` trigger to **T04** and `ratings` trigger to **T16**. `docs/ARCHITECTURE.md` line 50 also mentions a trigger/check enforcing `services.skill_id = drives.skill_id` for drive jobs (T15).
   - **Question:** Confirm that triggers (`job_events`, `ratings`, drive skill consistency) remain in T04/T15/T16 per `docs/TASKS.md` rather than T01?
