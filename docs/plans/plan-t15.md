# Plan: T15 — Society Membership Approval, Drives, and Atomic `claim_drive()`

**Task id:** T15  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T15), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300002_init_schema.sql` (`societies`, `flats`, `society_members`, `drives`, `jobs`), `202611300004_rls_policies_and_views.sql` (`is_society_admin`, `is_society_member`, `is_flat_in_admin_society`, `society_drive_jobs`, `public_profiles`, RLS policies on `societies`/`flats`/`society_members`/`drives`), `202612010006_dispatch_and_claim.sql` (`claim_job`), `202612010008_booking_function.sql` (`create_job` drive branch), `202612010009_worker_flows.sql` (`set_job_arrival_otp_hash`), `lib/auth.ts` (`defaultSessionVerifier`), `lib/server-auth.ts` (`getServerComponentActor`), `lib/otp.ts`, `lib/api/handlers/jobs.ts`, `app/jobs/page.tsx`  
**Provisional defaults used:** P-03 (worker claims whole drive), P-04 (worker cancel on drive job goes to `cancelled_by_worker`), P-07 (society admin commission out of platform fee), P-13 (no raw phone numbers), P-16 (`app.user_id`/`app.role` transaction-local via `giggs_app`), P-17 (3s polling, `POLL_INTERVAL_MS`), P-22 (`DESIGN.md` Tailwind tokens), P-23 (light theme only)

---

## 1. Exact Scope from `docs/TASKS.md` (T15), `docs/API_CONTRACTS.md`, and `docs/STATE_MACHINE.md`

### Reused Functions, Views & Modules (Zero Duplication)
- **T03 (`202611300004`)**: Existing `is_society_admin`, `is_society_member`, `is_flat_in_admin_society`, `society_drive_jobs` view, `public_profiles` view, and table RLS policies.
- **T04/T09 (`transition_job`, `set_job_arrival_otp_hash`, `lib/otp.ts`)**: Used directly for OTP hash initialization on assigned drive jobs and downstream transitions.
- **T08 (`create_job`, `defaultSessionVerifier`, `getServerComponentActor`)**: Customer drive booking branch in `create_job()` already enforces `'approved'` membership + `'collecting'` drive + matching `skill_id`; T15 wires the full membership approval & drive lifecycle feeding into it.
- **T06/T13 (`lib/api/errors.ts`, `lib/api/validation.ts`)**: Shared strict Zod parsing and error mapping.

### Proposed Database Migration (`db/migrations/202612010015_society_and_drives.sql`)
- **View (`worker_open_drives`)**: Security-barrier view joining `drives`, `societies`, `skills`, and aggregated counts/totals of `queued_for_drive` jobs (`status = 'open'` and `expires_at > now()`), exposing ONLY redacted fields (`drive_id`, `skill_id`, `skill_name`, `scheduled_date`, `expires_at`, `queued_jobs_count`, `total_offered_price`, `max_required_level`, and `societies.location` / computed `approx_distance_km` via worker's live `location`) — never `societies.name`, `societies.address`, flat numbers, customer IDs/addresses/phones, or `share_link_token`.
- **SQL Functions (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`):**
  - `public.request_society_membership(p_society_id uuid, p_flat_id uuid)` (`customer` role; validates `flat_id` belongs to `society_id` since non-member customers cannot read `flats` directly under RLS, inserts `pending`, raises `already_requested` -> `409` on duplicate).
  - `public.decide_society_membership(p_member_id uuid, p_decision public.membership_status)` (`society_admin` role; locks `society_members FOR UPDATE`, enforces `is_society_admin` -> `403`, requires `status = 'pending'` -> `409` if already decided, sets `'approved' | 'rejected'`, `approved_by`, `approved_at`).
  - `public.create_society_drive(p_skill_id uuid, p_scheduled_date date, p_expires_at timestamptz, p_society_id uuid DEFAULT NULL)` (`society_admin` role; verifies active skill & valid dates -> `422 invalid dates`, resolves admin's society, generates opaque `share_link_token`, inserts `'collecting'`).
  - `public.open_society_drive(p_drive_id uuid)` (if approved in Q2: `society_admin` owning society or system scheduler moves `collecting -> open` with `expires_at > now()`, or tick sweep opens eligible collecting drives).
  - `public.claim_drive(p_drive_id uuid)` (`worker` role; see Section 2 concurrency & eligibility).
- **DB Integrity Trigger (`trg_jobs_enforce_drive_skill`)**: Enforces `services.skill_id = drives.skill_id` on insert/update when `drive_id IS NOT NULL` per `docs/ARCHITECTURE.md` line 63, and trigger/guard preventing direct status skip to `'assigned'` outside `claim_drive()` per `docs/STATE_MACHINE.md` line 51.

### Proposed API Handlers & Route Handlers (`app/api/`, `lib/api/handlers/societies.ts` & `drives.ts`)
| Route | Role | Handler Factory |
|---|---|---|
| `POST /api/societies/[id]/members` | `C` | `createRequestMembershipHandler` (`201 { member_id, status: "pending" }`, `409 already requested`) |
| `POST /api/members/[id]/decision` | `A` | `createDecideMembershipHandler` (`200 { status }`, `403 not this society's admin`, `409 already decided`) |
| `POST /api/drives` | `A` | `createCreateDriveHandler` (`201 { drive_id, share_link_token }`, `422 invalid dates`) |
| `POST /api/drives/[id]/claim` | `W` | `createClaimDriveHandler` (`200 drive` + sets per-job arrival OTP hashes via `set_job_arrival_otp_hash`, `403 not eligible`, `409 already_taken`) |
| `GET /api/drives/open` | `W` | `createListOpenDrivesHandler` (`200` nearby open drives redacted) |
| `GET /api/societies/[id]/drives` | `A, C (approved)` | `createListSocietyDrivesHandler` (`200 list`, `403` for unapproved customer / cross-society admin) |

*(Optional `POST /api/drives/[id]/open` / `/api/internal/tick` extension + `/drives` UI pending Q2 & Q5 below.)*

---

## 2. Backend, Multi-Tenant Isolation & Concurrency Invariants

1. **Runtime & Request Hygiene:** All route handlers declare `export const runtime = "nodejs"` (`D-04`), await Next.js 16 `context.params`, parse JSON bodies with strict Zod 4 `.strictObject()` schemas, authenticate via `resolveServerActor(defaultSessionVerifier, request)`, wrap DB work in `withActor()` (never `withSystem()` for user routes), and set `Cache-Control: no-store` on dynamic responses.
2. **Strict Multi-Tenant / Society Isolation & PII Redaction:**
   - A `society_admin` can ONLY view/approve `society_members`, create/open/list `drives`, and read `society_drive_jobs` for societies where `societies.admin_user_id = app_user_id()`. Cross-society calls return `403 forbidden` (or `404` on RLS miss).
   - `society_admin` NEVER reads direct `jobs` table rows (uses `society_drive_jobs` view only: `id`, `drive_id`, `flat_id`, `service_id`, `status`, `scheduled_for`, `created_at`), and NEVER receives `users.phone`, `arrival_otp_hash`, `kyc_provider_ref`, `provider_fund_account_id`, or `job_messages`.
   - Before `claim_drive()` succeeds, workers NEVER see society name/address, flat numbers, or customer addresses/phones/photos. After winning `claim_drive()`, only jobs now holding `worker_id = actor.userId` become readable through `jobs_select_worker` RLS.
3. **Concurrency & Deadlock-Free Lock Order (`drives` -> `jobs`):**
   - Notice `create_job()` (`202612010008` lines 143–147) ALREADY locks `public.drives FOR UPDATE` BEFORE inserting `public.jobs`!
   - Therefore, **`claim_drive(p_drive_id)` locks `public.drives` FIRST (`WHERE id = p_drive_id` atomically / `FOR UPDATE`), THEN locks & updates `public.jobs` (`WHERE drive_id = p_drive_id AND status = 'queued_for_drive' ORDER BY id FOR UPDATE`)**, guaranteeing a strict global lock hierarchy (`drives` -> `jobs`) across booking, claiming, and cancellation with zero deadlocks.
   - Single atomic claim pattern: verify worker eligibility (`kyc_status = 'verified'`, `is_available = true`, matching `worker_skills.skill_id = drive.skill_id` with `skill_level >= MAX(required_level)` of queued drive jobs, and `actor <> any job's customer_id`), perform conditional atomic `UPDATE public.drives SET status = 'assigned', claimed_by_worker_id = v_actor_id, claimed_at = now() WHERE id = p_drive_id AND status = 'open' AND expires_at > now() RETURNING *` (`0` rows -> `409 already_taken`), and in the SAME transaction bulk-assign all `'queued_for_drive'` jobs of that drive to `status = 'assigned', worker_id = v_actor_id, claimed_at = now(), claim_seq = claim_seq + 1` (firing `trg_jobs_log_status_update` with `job.transition_meta` audit context for every job atomically!).
4. **`SECURITY DEFINER` Discipline:** All new SQL functions set `SECURITY DEFINER`, `SET search_path = public, pg_temp`, `OWNER TO giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`, schema-qualify every object, and validate `app_user_id()` & `app_role()` internally.

---

## 3. UI & Accessibility Rules (If `/drives` UI Is Included per Q5)

- Use strictly `DESIGN.md` tokens (`bg-surface`, `bg-neutral`, `text-primary`, `text-tertiary`, `border-border`, `min-h-tap-min`), zero hardcoded colors/px/font sizes (passing `guard-hardcoded.mjs` & `design:lint`).
- Mobile-first from 320px/360px up to 1440px, >= 44px touch targets with 8px spacing, `< 768px` bottom bar (`Drives` tab already links to `/drives`), polite status feedback, `POLL_INTERVAL_MS = 3000` with `AbortController` + `visibilityState` pause, and 0 serious/critical WCAG 2.2 AA axe violations.

---

## 4. Verification Plan

1. **SQL Tests (`db/tests/016_society_and_drives.sql`)**:
   - Approved vs unapproved/pending/rejected member booking via `create_job()` (`42501` denied when not `'approved'`; succeeded when `'approved'`).
   - Cross-society isolation (`society_admin` B denied `42501` deciding members or creating/reading drives of Society A).
   - `claim_drive()` atomicity (`1` winner, `409 already_taken` loser, all `queued_for_drive` jobs atomically transition to `assigned` with `job_events` rows, ineligible/unverified/lower-skill worker denied `42501`, customer cannot read `drives` before approval).
2. **Unit Tests (`tests/unit/societies.test.ts`)**: Strict Zod schemas (`members`, `decision`, `drives`), date validation (`422`), `already_requested` / `drive_not_collecting` / `already_taken` error mappings, and production fail-closed `401` checks on every new route.
3. **Live Postgres Integration Tests (`tests/integration/society-drives.test.ts`)**:
   - Full API journey + multi-tenant `403` cross-society isolation checks + redacted `GET /api/drives/open` payload check (asserting zero PII/address leakage).
   - **Concurrency Race (`Promise.all`)**: 20+ eligible workers racing on `POST /api/drives/[id]/claim` -> strictly `1` wins (`200`), all others get `409 already_taken`, and every job in the drive is assigned strictly to the single winning worker with valid HMAC arrival OTP hashes.
4. **Playwright E2E (`npm run e2e`)**: Add idempotent `tests/e2e/drives.spec.ts` passing twice in a row (if UI included in Q5) or run full 35-test E2E regression pass.

---

## 5. Questions & Ambiguities Needed Before Coding

1. **New `SECURITY DEFINER` SQL Functions & `drives` Protection:**
   Because `docs/ARCHITECTURE.md` fixes SQL function names ("do not rename or add others without asking") and non-member customers cannot read `public.flats` directly under RLS, confirm adding (and documenting in `docs/ARCHITECTURE.md`):
   - `public.request_society_membership(p_society_id, p_flat_id)`
   - `public.decide_society_membership(p_member_id, p_decision)`
   - `public.create_society_drive(p_skill_id, p_scheduled_date, p_expires_at, p_society_id DEFAULT NULL)`
   - `public.open_society_drive(p_drive_id)` *(if needed per Q2)*
   - `public.claim_drive(p_drive_id)` *(already named in `docs/ARCHITECTURE.md`)*
   plus trigger `trg_jobs_enforce_drive_skill` (`services.skill_id = drives.skill_id`) and guard preventing non-function `'open' -> 'assigned'` updates on `drives`.
2. **Drive Transition `collecting -> open` & `POST /api/drives` Society Resolution:**
   - `docs/API_CONTRACTS.md` line 25 defines `POST /drives` request strictly as `{ skill_id, scheduled_date, expires_at }` (no `society_id` field). Confirm resolving the caller's society cleanly via `admin_user_id = actor.userId` (and optionally accepting `society_id` ONLY if additive/clarified — wait: `API_CONTRACTS.md` uses strict Zod schemas unless optional `society_id?: uuid` is desired; if single society per admin is typical, querying where `admin_user_id = actor.userId` with optional `society_id?` disambiguates multi-society admins without breaking `{ skill_id, scheduled_date, expires_at }`!). Please confirm single-society inference vs optional `society_id`.
   - `docs/STATE_MACHINE.md` line 49 transitions `drives` from `'collecting'` to `'open'` via *"admin closes collection, or collection deadline"*, and `docs/API_CONTRACTS.md` does NOT list a `POST /drives/{id}/open` endpoint yet. How should a `'collecting'` drive move to `'open'` in v1:
     - **Option A:** Add `POST /api/drives/[id]/open` (`A`, admin of that society closes collection -> `'open'`) and document it in `docs/API_CONTRACTS.md` (plus optionally let `/api/internal/tick` auto-open collecting drives when `scheduled_date <= CURRENT_DATE` if still unexpired)?
     - **Option B:** Keep `API_CONTRACTS.md` unchanged (zero new endpoints) and transition `'collecting' -> 'open'` via an admin-scoped SQL function `open_society_drive(p_drive_id)` / automatic `/api/internal/tick` cutoff (before `expires_at`)?
3. **`GET /api/drives/open` Redaction & Radius:**
   For `GET /api/drives/open` (`W`, *"nearby open drives, redacted"*), confirm exposing via a security-barrier view `worker_open_drives` ONLY `{ drive_id, skill_id, skill_name, scheduled_date, expires_at, queued_jobs_count, total_offered_price, max_required_level, approx_distance_km }` filtered to `drives.status = 'open' AND expires_at > now()`, verified/available worker skill match (`ws.skill_level >= max_required_level`), within configurable radius (`DISPATCH_CONFIG` radius, e.g., `wave3Plus.radiusMeters` = 10 km, or worker-location proximity sorted by distance) WITHOUT exposing society name, society address, flat numbers, or customer details.
4. **`claim_drive(p_drive_id)` Edge Cases (0 Jobs & Arrival OTPs):**
   - Should `claim_drive()` require the `'open'` drive to have **at least 1** `'queued_for_drive'` job (raising `P0001` / `422` if empty), OR allow claiming an empty `'open'` drive?
   - When `claim_drive()` assigns all `'queued_for_drive'` jobs to the winning worker, confirm incrementing `claim_seq = claim_seq + 1` on each job and deriving/persisting per-job `arrival_otp_hash` via existing `set_job_arrival_otp_hash` (`lib/otp.ts`) inside the `POST /api/drives/[id]/claim` transaction (reusing T09 seamlessly).
5. **UI Scope in T15 (`/drives` App Page):**
   Note `NAV_ITEMS` in `lib/config.ts` ALREADY renders a `Drives` nav link to `/drives` (which currently 404s). Confirm whether T15 should:
   - **Option A (Backend + Role-Aware `/drives` Page UI + Playwright E2E):** Implement `app/drives/page.tsx` cleanly (Customer: request society membership & view/join active collecting drives; Society Admin: approve/reject pending requests, create/open drives & view `share_link_token` + aggregated `society_drive_jobs`; Worker: view `GET /api/drives/open` redacted cards and Claim Drive atomically) plus `tests/e2e/drives.spec.ts` passing twice in a row.
   - **Option B (Backend + SQL/Concurrency Tests Only):** Keep T15 strictly backend/SQL/API + tests (plus `npm run e2e` regression pass), deferring `/drives` UI.

---

> **Stopped before installing packages or writing any SQL or code. Reply with your answers to Q1–Q5 and the exact words: `APPROVED T15 PLAN`**
