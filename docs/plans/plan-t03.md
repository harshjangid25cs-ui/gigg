# Plan T03: Row-Level Security Policies & `public_profiles` View

**Task ID:** `T03`  
**Done when:** Allowed, denied, and unset-actor tests pass for every one of the 25 tables and all 4 roles (`customer`, `worker`, `society_admin`, `super_admin`) plus `public_profiles`; no cross-table RLS recursion; `npm run db:reset`, `npm run db:types`, `npm run db:test`, and `npm run check` pass.

---

## 0. Docs & Files Read

- `AGENTS.md` (hard rules, working agreement)
- `docs/TASKS.md` (`T03` scope and done-when)
- `docs/SECURITY.md` (role x table x action matrix, view & anti-leakage rules)
- `docs/ARCHITECTURE.md` (fixed function names rule, `SECURITY DEFINER` note, views/offers rules)
- `docs/schema.dbml` (all 25 tables, foreign keys, `channel_closed_at`, `approved` member notes)
- `docs/DECISIONS.md` (`D-01`..`D-06`, `P-01`..`P-23`)
- `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`
- `.agents/skills/write-rls-policy/SKILL.md`
- Existing code & migrations: `db/migrations/202611300001..0003.sql`, `lib/db.ts`, `lib/auth.ts`, `scripts/db-types.mjs`

---

## 1. Full RLS Policy Matrix Across All 25 Tables

Migration file: `db/migrations/202611300004_rls_policies_and_views.sql` (`-- migrate:up` / `-- migrate:down`).

All policies will:
- Scope explicitly **`TO giggs_app`**.
- Wrap actor identity lookups as **`(select public.app_user_id())`** and **`(select public.app_role())`** so PostgreSQL caches them as `InitPlan` once per statement (`.agents/rules/security.md` line 9).
- Require `(select public.app_user_id()) IS NOT NULL` implicitly or explicitly so unset/anonymous actors always fail closed (`0` rows read, all writes denied).
- Keep RLS already enabled (done in T01 on all 25 tables) and leave `giggs_app` grants strictly aligned with `docs/SECURITY.md` (no direct writes on `"via function"` / `"server"` tables; zero access to `webhook_events`).

### 1.1 Cross-Table RLS Recursion Audit & Prevention

Inspecting every cross-table policy reference across all 25 tables:

1. **CRITICAL CYCLE FOUND — `societies` <-> `society_members` <-> `flats`:**
   - Under `docs/SECURITY.md`:
     - `societies` (`C: R own society name`) must verify `C` is a member of that society via `society_members` -> `flats`.
     - `society_members` (`A: R and U own society`) must verify `A` administers the society owning `flat_id` via `flats` -> `societies`.
     - `flats` (`C: R own society`, `A: RIUD own society`) references both `society_members` and `societies`.
   - **Why naive inline subqueries fail:** PostgreSQL expands permissive RLS policies recursively at query rewrite/plan time (`42P17: infinite recursion detected in policy for relation "societies"`), even when `app_role()` would short-circuit at runtime. Because `societies` reads `society_members` AND `society_members` reads `societies`, **any** query on `societies`, `flats`, `society_members`, `drives`, or `jobs` touching those policies would fail with `42P17`.
   - **Solution (pending Question 4.1):** Introduce thin, read-only `SECURITY DEFINER` predicate helpers owned by `giggs_owner` (`STABLE`, `SET search_path = ''`, schema-qualified):
     - `public.is_society_admin(p_society_id uuid) RETURNS boolean` (checks `societies.id = p_society_id AND societies.admin_user_id = (select public.app_user_id())`)
     - `public.is_society_member(p_society_id uuid, p_approved_only boolean DEFAULT false) RETURNS boolean` (checks `society_members` joined with `flats` for `flats.society_id = p_society_id AND society_members.user_id = (select public.app_user_id())`)
     - `public.is_flat_in_admin_society(p_flat_id uuid) RETURNS boolean` (checks `flats` joined with `societies` for `admin_user_id = (select public.app_user_id())`)
     Because these helpers are `SECURITY DEFINER` owned by `giggs_owner`, they break the RLS policy cycle cleanly (`societies` <-> `society_members` <-> `flats` becomes completely recursion-free).

2. **Other Cross-Table Edges (Strictly Acyclic / One-Way):**
   - `jobs` <-> `job_offers`: `job_offers` checks `worker_id = (select public.app_user_id())` directly (no ref to `jobs`). `jobs` checks `customer_id = ...`, `worker_id = ...`, or `drives` -> `societies` (`is_society_admin`) (no ref to `job_offers`). **Acyclic.**
   - `drives` <-> `jobs`: `drives` checks `is_society_member` / `status = 'open'` / `claimed_by_worker_id` / `is_society_admin` (never reads `jobs`). `jobs` reads `drives` for `society_admin`. **Acyclic.**
   - `job_messages` <-> `jobs`: `job_messages` reads `jobs` (`customer_id`, `worker_id`, `channel_closed_at IS NULL`); `jobs` never reads `job_messages`. **Acyclic.**
   - `price_revisions`, `job_events`, `payments`, `warranty_holds`, `refunds`, `warranty_claims`, `disputes`, `incidents`, `ratings`: all read `jobs` one-way only; `jobs` never reads any of them. **Acyclic.**

### 1.2 Policy Matrix (All 25 Tables)

| # | Table | `SELECT` Policies (`TO giggs_app`) | `INSERT` / `UPDATE` / `DELETE` Policies (`TO giggs_app`) |
|---|---|---|---|
| 1 | `users` | `C/W/A`: `app_role() IN ('customer','worker','society_admin') AND id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | None (no write grants) |
| 2 | `device_tokens` | `C/W/A`: `app_role() IN ('customer','worker','society_admin') AND user_id = app_user_id()` | `I/U/D` (`C/W/A`): `app_role() IN ('customer','worker','society_admin') AND user_id = app_user_id()` |
| 3 | `payout_accounts` | `C/W/A`: `app_role() IN ('customer','worker','society_admin') AND user_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` *(see Question 4.3 on `last4 only`)* | None (server writes only; `provider_fund_account_id` excluded from `SELECT` grant) |
| 4 | `worker_profiles` | `W`: `app_role() = 'worker' AND user_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | None (`kyc_provider_ref` excluded from `SELECT` grant; writes server/function) |
| 5 | `skills` | `C/W/A/O`: `app_role() IN ('customer','worker','society_admin','super_admin') AND app_user_id() IS NOT NULL` | `I/U/D` (`O`): `app_role() = 'super_admin' AND app_user_id() IS NOT NULL` |
| 6 | `services` | `C/W/A/O`: `app_role() IN ('customer','worker','society_admin','super_admin') AND app_user_id() IS NOT NULL` | `I/U/D` (`O`): `app_role() = 'super_admin' AND app_user_id() IS NOT NULL` |
| 7 | `worker_skills` | `W`: `app_role() = 'worker' AND worker_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | `I/U/D` (`O`): `app_role() = 'super_admin'` |
| 8 | `societies` | `C`: `app_role() = 'customer' AND public.is_society_member(id, false)`<br>`A`: `app_role() = 'society_admin' AND admin_user_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | `I/D` (`O`): `app_role() = 'super_admin'`<br>`U` (`A/O`): `A` own (`admin_user_id = app_user_id()`) *(restricted to `name, address` — see Question 4.4)*; `O` all |
| 9 | `flats` | `C`: `app_role() = 'customer' AND public.is_society_member(society_id, false)`<br>`A`: `app_role() = 'society_admin' AND public.is_society_admin(society_id)`<br>`O`: `app_role() = 'super_admin'` | `I/U/D`: `A` (`app_role() = 'society_admin' AND public.is_society_admin(society_id)`); `O` (`app_role() = 'super_admin'`) |
| 10 | `society_members` | `C`: `app_role() = 'customer' AND user_id = app_user_id()`<br>`A`: `app_role() = 'society_admin' AND public.is_flat_in_admin_society(flat_id)`<br>`O`: `app_role() = 'super_admin'` | `I`: `C` (`user_id = app_user_id() AND status = 'pending' AND approved_by IS NULL AND approved_at IS NULL`); `O` all<br>`U`: `A` (`is_flat_in_admin_society(flat_id)` with `status IN ('approved','rejected')`); `O` all<br>`D`: `O` only |
| 11 | `drives` | `C`: `app_role() = 'customer' AND status IN ('collecting','open') AND public.is_society_member(society_id, true)`<br>`W`: `app_role() = 'worker' AND (status = 'open' OR claimed_by_worker_id = app_user_id())`<br>`A`: `app_role() = 'society_admin' AND public.is_society_admin(society_id)`<br>`O`: `app_role() = 'super_admin'` | `I/U/D`: `A` (`app_role() = 'society_admin' AND public.is_society_admin(society_id)`); `O` (`app_role() = 'super_admin'`) |
| 12 | `jobs` | `C`: `app_role() = 'customer' AND customer_id = app_user_id()`<br>`W`: `app_role() = 'worker' AND worker_id = app_user_id() AND status <> 'open'`<br>`A`: `app_role() = 'society_admin' AND drive_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.drives d WHERE d.id = jobs.drive_id AND public.is_society_admin(d.society_id))` *(see Question 4.3 on limited columns)*<br>`O`: `app_role() = 'super_admin'` | None (`I/U` via `SECURITY DEFINER` functions) |
| 13 | `job_offers` | `W`: `app_role() = 'worker' AND worker_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | None (`advance_wave` / `claim_job` only) |
| 14 | `job_messages` | `C/W`: `EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = job_messages.job_id AND j.channel_closed_at IS NULL AND ((app_role() = 'customer' AND j.customer_id = app_user_id()) OR (app_role() = 'worker' AND j.worker_id = app_user_id())))` *(see Question 4.5 on `R` after close)*<br>`O`: `app_role() = 'super_admin'` | `I` (`C/W`): `sender_id = app_user_id() AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = job_messages.job_id AND j.channel_closed_at IS NULL AND ((app_role() = 'customer' AND j.customer_id = app_user_id()) OR (app_role() = 'worker' AND j.worker_id = app_user_id())))`<br>No `U/D` |
| 15 | `price_revisions` | `C`: `app_role() = 'customer' AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = price_revisions.job_id AND j.customer_id = app_user_id())`<br>`W`: `app_role() = 'worker' AND proposed_by = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | None (via function) |
| 16 | `job_events` | `C/W`: `EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = job_events.job_id AND ((app_role() = 'customer' AND j.customer_id = app_user_id()) OR (app_role() = 'worker' AND j.worker_id = app_user_id())))`<br>`O`: `app_role() = 'super_admin'` | None (trigger / append-only) |
| 17 | `payments` | `C`: `app_role() = 'customer' AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = payments.job_id AND j.customer_id = app_user_id())`<br>`W`: `app_role() = 'worker' AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = payments.job_id AND j.worker_id = app_user_id())` *(see Question 4.3 on amounts only)*<br>`O`: `app_role() = 'super_admin'` | None (via function / server) |
| 18 | `warranty_holds` | `W`: `app_role() = 'worker' AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = warranty_holds.job_id AND j.worker_id = app_user_id())`<br>`O`: `app_role() = 'super_admin'` | None (via function / server) |
| 19 | `payouts` | `W/A`: `app_role() IN ('worker','society_admin') AND recipient_user_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | None (via function / server) |
| 20 | `refunds` | `C`: `app_role() = 'customer' AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = refunds.job_id AND j.customer_id = app_user_id())`<br>`O`: `app_role() = 'super_admin'` | None (via function / server) |
| 21 | `webhook_events` | None (zero policies + zero grants -> complete denial for all roles including `super_admin` on `giggs_app`) | None |
| 22 | `warranty_claims` | `C`: `app_role() = 'customer' AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = warranty_claims.job_id AND j.customer_id = app_user_id())`<br>`W`: `app_role() = 'worker' AND (rework_worker_id = app_user_id() OR EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = warranty_claims.job_id AND j.worker_id = app_user_id()))`<br>`O`: `app_role() = 'super_admin'` | `I/U` (`O` only): `app_role() = 'super_admin'` (customer claims must go via function in T14) |
| 23 | `disputes` | `C/W`: `opened_by = app_user_id()` *(or own job — see Question 4.6)*<br>`O`: `app_role() = 'super_admin'` | `I` (`C/W`): `app_role() IN ('customer','worker') AND opened_by = app_user_id() AND status = 'open' AND resolved_by IS NULL AND resolved_at IS NULL AND resolution IS NULL AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = disputes.job_id AND (j.customer_id = app_user_id() OR j.worker_id = app_user_id()))`<br>`U` (`O` only): `app_role() = 'super_admin'` |
| 24 | `incidents` | `C/W/A`: `app_role() IN ('customer','worker','society_admin') AND reporter_id = app_user_id()`<br>`O`: `app_role() = 'super_admin'` | `I` (`C/W/A`): `app_role() IN ('customer','worker','society_admin') AND reporter_id = app_user_id() AND status = 'open' AND resolved_at IS NULL AND (job_id IS NULL OR EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = incidents.job_id AND (j.customer_id = app_user_id() OR j.worker_id = app_user_id())))`<br>`U` (`O` only): `app_role() = 'super_admin'` |
| 25 | `ratings` | `C/W`: `EXISTS (SELECT 1 FROM public.jobs j WHERE j.id = ratings.job_id AND ((app_role() = 'customer' AND j.customer_id = app_user_id()) OR (app_role() = 'worker' AND j.worker_id = app_user_id())))`<br>`O`: `app_role() = 'super_admin'` | None (`I once via function` in T16) |

---

## 2. `public.public_profiles` View & Typegen Verification

- View definition (owned by `giggs_owner`, `security_invoker = false` default, **`WITH (security_barrier = true)`**):
  ```sql
  CREATE OR REPLACE VIEW public.public_profiles
  WITH (security_barrier = true)
  AS
  SELECT
    u.id,
    u.full_name
  FROM public.users u
  WHERE
    (select public.app_user_id()) IS NOT NULL
    AND (
      (select public.app_role()) = 'super_admin'
      OR (
        (select public.app_role()) IN ('customer', 'worker')
        AND EXISTS (
          SELECT 1
          FROM public.jobs j
          WHERE (j.customer_id = u.id AND j.worker_id = (select public.app_user_id()))
             OR (j.worker_id = u.id AND j.customer_id = (select public.app_user_id()))
        )
      )
      OR (
        (select public.app_role()) = 'society_admin'
        AND EXISTS (
          SELECT 1
          FROM public.society_members sm
          JOIN public.flats f ON f.id = sm.flat_id
          JOIN public.societies s ON s.id = f.society_id
          WHERE sm.user_id = u.id
            AND s.admin_user_id = (select public.app_user_id())
        )
      )
    );

  ALTER VIEW public.public_profiles OWNER TO giggs_owner;
  REVOKE ALL ON public.public_profiles FROM PUBLIC, giggs_app;
  GRANT SELECT ON public.public_profiles TO giggs_app;
  ```
  - Strictly exposes `id` and `full_name` ONLY (never `phone`).
  - `security_barrier = true` prevents malicious user predicates from pushing past the `WHERE` filter.
  - Because `giggs_owner` owns the view and `security_invoker = false` (default), querying `public_profiles` as `giggs_app` safely reads counterparties' `id` and `full_name` while direct `SELECT` on `public.users` remains strictly locked down to `id = app_user_id()`.
- **`kysely-codegen` pickup (`npm run db:types`):**
  - Confirmed in `node_modules/kysely-codegen/dist/introspector/dialects/postgres/postgres-introspector.js`: `db.introspection.getTables()` introspects regular SQL views in `public`, and our existing `--include-pattern "public.!(spatial_ref_sys|geography_columns|geometry_columns|schema_migrations)"` includes `public.public_profiles` automatically into `types/database.ts` (`PublicProfiles`). (Note: PG16 reports view columns as nullable in `information_schema.columns`, so we can optionally add `public_profiles.id: "string"` / `public_profiles.full_name: "string"` to `--overrides` in `scripts/db-types.mjs` if strict non-null types are desired.)

---

## 3. Verification Plan (SQL + Vitest Integration Tests)

### 3.1 SQL Tests (`db/tests/005_rls_matrix.sql`, `SET LOCAL ROLE giggs_app`)
Tests every table in the 25-table matrix with:
1. **Unset/anonymous actor** (`app.user_id`/`app.role` unset): reads 0 rows on all tables (including `skills`, `services`, `public_profiles`) and fails writes.
2. **All 4 roles (`customer`, `worker`, `society_admin`, `super_admin`)**: at least one allowed read/write case and one denied case per applicable role across every table.
3. **Anti-leakage & cross-tenant isolation proofs**:
   - Unassigned worker reads 0 rows from open `jobs` (even when open jobs exist).
   - Customer A reads 0 rows from Customer B's `jobs`, `payments`, `job_messages`, `refunds`, `users`, `device_tokens`, `payout_accounts`, `society_members`.
   - Worker A reads 0 rows from Worker B's `job_offers`, `payout_accounts`, `payouts`, `worker_profiles`, `worker_skills`.
   - Society Admin A reads 0 rows from Society B's `societies`, `flats`, `society_members`, `drives`, or Society B's drive `jobs`.
   - Counterparty (`customer` <-> assigned `worker`, and `society_admin` -> society member) can read `(id, full_name)` via `public.public_profiles`, cannot read unrelated users via `public_profiles`, and cannot read counterparty rows or `phone` from `public.users`.
   - `job_messages` blocks `INSERT` when `jobs.channel_closed_at IS NOT NULL`.
   - `society_members` blocks customer self-approval (`status = 'approved'` fails RLS `WITH CHECK`).

### 3.2 Vitest Integration Tests (`tests/integration/rls.test.ts` via `npm run db:test`)
- Uses `withActor` and `withSystem` against `giggs_app_local` (`NOBYPASSRLS`, never superuser) on local Docker Postgres port `5433` (guarded by `assertLocalDbUrl`):
  - Seeds fixture graph as `postgres` inside test setup (or separate test helper connection), cleans up in `afterEach`/`afterAll`.
  - Executes Kysely queries via `withActor` proving real end-to-end TypeScript + Kysely + `giggs_app_local` enforcement for denials (a)–(e) listed in the prompt and `public_profiles` counterparty lookup.

---

## 4. Ambiguities & Gaps in `docs/SECURITY.md` (Questions to Answer Before Writing SQL)

1. **`SECURITY DEFINER` RLS Helpers vs `docs/ARCHITECTURE.md` ("do not add others without asking"):**
   - As traced in Section 1.1, `societies` (`C: R own society`) <-> `society_members` (`A: R and U own society`) <-> `flats` forms an RLS recursion cycle (`42P17`) if written as raw inline RLS subqueries.
   - **Question:** May I add thin `SECURITY DEFINER` RLS predicate helpers (`public.is_society_admin(uuid)`, `public.is_society_member(uuid, boolean)`, `public.is_flat_in_admin_society(uuid)` owned by `giggs_owner`, `STABLE`, `SET search_path = ''`, granted only to `giggs_app`, documented in `docs/ARCHITECTURE.md`) to make the RLS graph strictly acyclic?

2. **`societies` `U name and address` for `society_admin` (`docs/SECURITY.md` line 14):**
   - `society_admin` has `U name and address` on `societies`, whereas `super_admin` has `RIUD` (including `commission_bps`, `admin_user_id`, `location`). Since RLS `WITH CHECK` only sees `NEW` (not `OLD`), a direct `UPDATE` by `society_admin` could alter `commission_bps` or `admin_user_id` unless guarded.
   - **Question:** Should we enforce `"name and address only"` for `society_admin` via a lightweight `BEFORE UPDATE` trigger on `societies` (rejecting changes to `id`, `location`, `admin_user_id`, `commission_bps`, `created_at` when `app_role() = 'society_admin'`), or handle column restriction in API/function later?

3. **Role-Specific Column Redaction (`payout_accounts`, `worker_profiles`, `drives`, `jobs`, `payments` in `docs/SECURITY.md`):**
   - Several rows specify column-level rules that Postgres row-level RLS alone cannot filter per role:
     - `payout_accounts` (`O: R last4 only` vs `C/W/A: R own, safe columns via view`): `provider_fund_account_id` is already revoked at table level; should `O` read `payout_accounts` directly or via a dedicated `payout_accounts_ops` view (`id, user_id, account_type, account_last4, is_default, is_verified, created_at` without `upi_vpa`/`ifsc`)?
     - `worker_profiles` (`C: none (assigned worker's name and ratings via view)`): should T03 create that assigned-worker view now (or defer to T06/T08 since `TASKS.md` T03 mentions only `public_profiles`)?
     - `jobs` (`A: R own society's drive jobs, limited columns (service, status, flat)`): should `A` read drive jobs via a `society_drive_jobs` `security_barrier` view (`id, drive_id, service_id, status, flat_id, scheduled_for, created_at` — hiding `customer_id`, `service_address`, `arrival_otp_hash`, `before_photo_path`, `after_photo_path`, prices) rather than direct table `SELECT` on `jobs`?
     - `drives` (`W: R open drives, redacted`) and `payments` (`W: R amounts only for own job`): confirm whether base table `SELECT` RLS + API projection suffices or views are wanted in T03.

4. **`public_profiles` Own Row & Rework Worker (`docs/SECURITY.md` line 8):**
   - Should `public_profiles` also allow an authenticated user (`C/W/A`) to see `u.id = (select public.app_user_id())`, and should `rework_worker_id` on `warranty_claims` also count as a shared-job counterparty alongside `jobs.worker_id`?
   - Should `C` in `societies`, `flats`, and `drives` require `society_members.status = 'approved'` (for `drives` we already match `'only status = approved members'` per `schema.dbml` & `API_CONTRACTS.md`, whereas for `societies`/`flats` a `pending` applicant may need to see the society/flat name while awaiting approval)?

5. **`job_messages` Read After Channel Closes (`docs/SECURITY.md` line 20 vs `docs/schema.dbml` line 334):**
   - `docs/SECURITY.md`: `"R and I on own job while channel open"`
   - `docs/schema.dbml`: `"RLS blocks writes once jobs.channel_closed_at IS NOT NULL"`
   - **Question:** Should `job_messages` `SELECT` also block `C`/`W` once `channel_closed_at IS NOT NULL` (matching `SECURITY.md` literally, while `O` still reads all), or allow `SELECT` on own jobs until 90-day retention and block `INSERT` only?

6. **`disputes` `R own` (`docs/SECURITY.md` line 29):**
   - Does `R own` for `C`/`W` on `disputes` mean `opened_by = (select public.app_user_id())`, OR either party (`customer_id`/`worker_id`) on the disputed `job_id`?
