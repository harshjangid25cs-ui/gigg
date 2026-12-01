# Plan: T06 — Dispatch Polling Endpoints, Shared API Layer & Security Projections

**Task id:** T06  
**Docs read:** `AGENTS.md`, `docs/TASKS.md` (T06, T08, T09, T18), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/DECISIONS.md`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `lib/auth.ts`, `lib/env.ts`, `lib/db.ts`, `lib/config.ts`, `db/migrations/202611300004_rls_policies_and_views.sql`, `db/migrations/202612010006_dispatch_and_claim.sql`, `tests/unit/env.test.ts`, `package.json`, `.env.example`  
**Provisional defaults used:** P-10 (dispatch wave values), P-14 (external trigger calling `/api/internal/tick`), P-17 (3-second polling in v1, no realtime), P-18 (`advance_wave` called from customer's job poll and from the minute tick)

---

## Ambiguities, Conflicts, and Open Decisions (Questions before Code)

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **no SQL or TypeScript code will be written until you answer these questions and reply `APPROVED T06 PLAN`.**

### Q1 (Scope — Blocking): Which endpoints belong in T06 vs T09 / T18?
- `docs/TASKS.md` defines **T06** as: *"Dispatch: wave offers, eligibility filter, `advance_wave`, polling endpoints | Offers reach only eligible workers; a worker cannot read open jobs directly; `advance_wave` called twice creates one wave."*
- Since T05 already implemented and tested `advance_wave()` and `claim_job()`, the core T06 polling endpoints from `docs/API_CONTRACTS.md` are:
  1. `GET /api/me/offers` (Worker polls redacted active offers)
  2. `GET /api/jobs/[id]` (Customer/Worker polls job status; calls `advance_wave` for customer's `open` job)
- Please confirm whether T06 should **also** include any of these adjacent endpoints now, or leave them to their scheduled tasks:
  - `GET /api/me/jobs` (Customer/Worker list of own jobs) — include in T06 or defer to T08/T09?
  - `POST /api/jobs/[id]/claim` (calls T05's `claim_job()`) — include in T06 or keep in **T09** per `TASKS.md`?
  - `POST /api/internal/tick` (calls `advance_wave` backstop via `CRON_SECRET` + `timingSafeEqual` + `withSystem()`) — prompt asks *"If T06 includes `POST /api/internal/tick`..."*, while `TASKS.md` places full `/internal/tick` (with `expire_stale`, no-show, hold release, retention) in **T18** and `O-12` (hosting platform) is open. Should we include an idempotent Wave-advance `POST /api/internal/tick` now (alongside `CRON_SECRET` + `getCronEnv()`), or defer `/api/internal/tick` to T18?

### Q2 (RLS & Privacy Projections — Blocking): Two `security_barrier` views needed for `GET /me/offers` and `GET /jobs/{id}`
1. **Worker redacted offers (`GET /api/me/offers`):**
   - `docs/API_CONTRACTS.md` requires `GET /me/offers` to return `[{ offer_id, job_id, service, approx_distance_km, offered_price, expires_at }]`.
   - However, T03 RLS (`jobs_select_worker`) strictly forbids workers from reading `open` rows in `public.jobs`, so a Kysely query joining `job_offers -> jobs -> services` as `giggs_app` will return **0 rows**!
   - **Proposed fix (cleanest & preserves zero direct open-job access):** Add a `security_barrier = true` view `public.worker_open_offers` owned by `giggs_owner` (`GRANT SELECT ... TO giggs_app`), scoped to `(select public.app_role()) = 'worker' AND jo.worker_id = (select public.app_user_id()) AND jo.status = 'sent' AND jo.expires_at > now() AND j.status = 'open'`, projecting ONLY `{ offer_id, job_id, service, approx_distance_km, offered_price, wave_number, offered_at, expires_at }`.
2. **Customer assigned worker rating/name (`GET /api/jobs/{id}`):**
   - `docs/SECURITY.md` states `worker_profiles | C: none (assigned worker's name and ratings via view)`, and T03 explicitly deferred this view to T06/T08.
   - **Proposed fix:** Add a `security_barrier = true` view `public.assigned_worker_profiles` owned by `giggs_owner` (`GRANT SELECT ... TO giggs_app`), projecting strictly `{ job_id, worker_id, full_name, avg_rating, rating_count }` ONLY where `(select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()) AND j.worker_id IS NOT NULL` (or `super_admin`).
- **Question:** Confirm adding `public.worker_open_offers` and `public.assigned_worker_profiles` in a new migration `202612010007_polling_views.sql` and documenting both in `docs/SECURITY.md` and `docs/ARCHITECTURE.md` (mirroring T03's `public_profiles` and `society_drive_jobs`).

### Q3 (`O-03` Auth Provider Wiring in Route Handlers — Blocking): How production routes get an `AuthSessionVerifier`
- `O-03` ("Auth provider") is still **Open (no default)** in `docs/DECISIONS.md`. Right now `lib/auth.ts` defines `AuthSessionVerifier` and `resolveServerActor(verifier, request)` with no concrete provider.
- **Proposed pattern (safe & testable without inventing an `O-03` vendor):**
  - Export clean handler factories in `lib/api/handlers/*.ts` (e.g., `createGetMyOffersHandler({ verifier, dbClient })`, `createGetJobHandler({ verifier, dbClient })`) that accept `verifier: AuthSessionVerifier` and `dbClient?: DbClient` (so integration tests inject a strict test `AuthSessionVerifier` hitting real Postgres `giggs_app_local`).
  - In `app/api/**/route.ts`, bind the default `verifier` to a fail-closed `unconfiguredAuthVerifier` (always returns `null` -> HTTP `401 unauthenticated` until `O-03` is chosen). Zero header/cookie parsing backdoors exist in production!
  - *(Why `lib/api/handlers/*`: Next.js App Router build rejects non-HTTP-method function exports inside `app/api/**/route.ts`, so `route.ts` only exports `runtime = "nodejs"` and `GET` / `POST`.)*
- Confirm this pattern?

### Q4 (`403` vs `404` on `GET /api/jobs/[id]`): RLS hides non-owned jobs
- `docs/API_CONTRACTS.md` lists `Errors: 403, 404` for `GET /jobs/{id}`.
- Under `giggs_app` RLS, querying `SELECT ... FROM jobs WHERE id = $1` returns `0 rows` both when the job does not exist (`404`) AND when the job exists for another customer or is an `open` job polled by a worker (`403` in `API_CONTRACTS.md` / `STATE_MACHINE`).
- Note: Role denial (`society_admin` or `super_admin` if not allowed by contract) returns `403` upfront before/independently. For Customer B polling Customer A's `job_id` or a Worker polling an `open` `job_id`, should the route:
  - **Option A:** Return `404 not_found` whenever RLS yields 0 rows (prevents UUID probing across tenants, while returning `403 forbidden` when `role` is neither `'customer'` nor `'worker'`), OR
  - **Option B:** Use a tiny `SECURITY DEFINER` boolean helper or `withSystem` existence check (`SELECT EXISTS(SELECT 1 FROM public.jobs WHERE id = $1)`) so an existing unowned/open job returns `403 forbidden` and a genuinely non-existent UUID returns `404 not_found`?
- *(Note: Option B lets tests explicitly distinguish `403` from `404` per `API_CONTRACTS.md` line 38, without exposing any row columns; Option A avoids cross-tenant existence oracle.)* Which do you prefer?

### Q5 (`P0001` sub-code mapping in `lib/api/errors.ts`): Distinguishing `404` vs `409` vs `422`
- T04 & T05 functions raise Postgres SQLSTATE `P0001` with prefixes like:
  - `'job not found: ...'` -> should map to **HTTP 404** (`not_found`), not 409!
  - `'already_taken: ...'`, `'invalid_job_transition: ...'`, `'offer_expired: ...'`, `'job_expired: ...'` -> **HTTP 409** (`conflict`, or `{ code: "already_taken" }` for `POST /jobs/{id}/claim`!).
  - `'after_photo_path is required...'` -> **HTTP 422** (`rule_violation`, matching `API_CONTRACTS.md`).
  - `'42501'` (`insufficient_privilege`) -> **HTTP 403** (`forbidden`).
  - `UnauthenticatedError` -> **HTTP 401** (`unauthenticated`).
  - `ForbiddenRoleError` -> **HTTP 403** (`forbidden`).
  - Zod validation failure / malformed JSON / invalid UUID path param -> **HTTP 400** (`validation_failed`).
- Confirm this clean `P0001` message-prefix -> HTTP status/code mapping in `lib/api/errors.ts`?

### Q6 (`lib/env.ts` and `CRON_SECRET` if `/api/internal/tick` is in T06):
- `tests/unit/env.test.ts` asserts `getRuntimeEnv({ DATABASE_URL })` succeeds without additional required vars.
- If `/api/internal/tick` is included in T06, should we add optional `CRON_SECRET: z.string().min(16).optional()` to `runtimeEnvSchema` plus a strict `getCronEnv()` requiring `CRON_SECRET` (only called by `/api/internal/tick`), and add a placeholder `CRON_SECRET="local-dev-cron-secret-change-me"` (never a real secret) to `.env.example`? Confirm.

---

## 1. Proposed File Inventory

| File | Purpose |
|---|---|
| `db/migrations/202612010007_polling_views.sql` | `worker_open_offers` & `assigned_worker_profiles` `security_barrier` views (`up` + `down`) |
| `docs/SECURITY.md` & `docs/ARCHITECTURE.md` | Document the new views matching T03 conventions |
| `types/database.ts` | Regenerated via `npm run db:types` (introspects new views cleanly, zero `any`) |
| `lib/env.ts` & `.env.example` | (If `/api/internal/tick` in T06) Add `cronEnvSchema` / `getCronEnv()` + local dev placeholder |
| `lib/api/errors.ts` | Shared `{ error: { code, message } }` JSON formatter + Postgres (`42501`/`P0001`), Auth, & Zod error mapper |
| `lib/api/validation.ts` | Shared Zod 4 helpers (`uuidParamSchema`, strict JSON body parser rejecting unknown fields) |
| `lib/api/cron-auth.ts` | (If `/api/internal/tick` in T06) Bearer header check using `node:crypto` `timingSafeEqual` (handles unequal lengths safely) |
| `lib/api/handlers/offers.ts` | Handler factory for `GET /api/me/offers` |
| `lib/api/handlers/jobs.ts` | Handler factory for `GET /api/jobs/[id]` (plus `GET /api/me/jobs` & `POST /api/jobs/[id]/claim` if confirmed in Q1) |
| `lib/api/handlers/tick.ts` | (If `/api/internal/tick` in T06) Idempotent tick handler calling `advance_wave()` inside `withSystem()` |
| `app/api/me/offers/route.ts` | `export const runtime = "nodejs"; export const GET = ...` |
| `app/api/jobs/[id]/route.ts` | `export const runtime = "nodejs"; export const GET = ...` (`await params`) |
| *(Conditional per Q1)* | `app/api/me/jobs/route.ts`, `app/api/jobs/[id]/claim/route.ts`, `app/api/internal/tick/route.ts` |
| `db/tests/008_polling_views.sql` | SQL tests proving `worker_open_offers` & `assigned_worker_profiles` security & role isolation |
| `tests/unit/api-helpers.test.ts` | Unit tests for error mapper, Zod strict validation, and `timingSafeEqual` cron auth |
| `tests/integration/polling-api.test.ts` | Integration tests against Docker Postgres (`giggs_app_local`) for all T06 route handlers |

---

## 2. Detailed Design (per `.agents/skills/add-api-route/SKILL.md` & Next.js 16)

### 2a. Route Conventions
- Every `app/api/**/route.ts` exports `export const runtime = "nodejs";` (per D-04).
- Dynamic route context is typed as `{ params: Promise<{ id: string }> }` and **`await params`** is executed before validating `id` with `z.uuid()` (Next.js 16 async params).
- All Zod schemas use `.strict()` (Zod 4 `z.strictObject(...)`) so unknown fields fail with `400 validation_failed`.
- No route ever returns `phone`, `arrival_otp_hash`, `kyc_provider_ref`, `provider_fund_account_id`, or `service_address` on redacted/unclaimed views.
- Every route sets `Cache-Control: no-store` on polling responses (`200`) so clients/proxies never cache stale job/offer state.

### 2b. `GET /api/me/offers` (Role: `worker`)
1. `const actor = await resolveServerActor(verifier, request);` (401 if null, 403 if invalid).
2. Enforce `actor.role === "worker"` (else 403 `forbidden`).
3. Inside `withActor(actor, ...)`, query `public.worker_open_offers` (`ORDER BY offered_at DESC`) returning exact API contract shape:
   `[ { offer_id, job_id, service, approx_distance_km, offered_price, expires_at } ]`.
   *(Converts `approx_distance_km` & `offered_price` cleanly per contract types; zero customer PII, zero `jobs` open-row read.)*

### 2c. `GET /api/jobs/[id]` (Role: `customer`, `worker`)
1. `const actor = await resolveServerActor(verifier, request);`
2. Validate `const { id: jobId } = jobIdParamSchema.parse(await context.params);` (`400` on invalid UUID).
3. Enforce `actor.role === "customer" || actor.role === "worker"` (else `403 forbidden`).
4. Inside `withActor(actor, async (trx) => { ... })`:
   - If `actor.role === "customer"`:
     - Select customer's own job from `public.jobs` (explicit safe column list — **omitting `arrival_otp_hash`**!).
     - If missing -> handle per **Q4** (`403` vs `404`).
     - If `job.status === "open"`: call `SELECT public.advance_wave($1::uuid, $2::jsonb)` passing `JSON.stringify(DISPATCH_CONFIG)` (reusing T05's function directly — idempotent when active wave exists!).
     - If `job.worker_id` is non-null: join/fetch assigned worker details from `public.assigned_worker_profiles` (`{ full_name, avg_rating, rating_count }` — never `phone` or `kyc_provider_ref`).
   - If `actor.role === "worker"`:
     - Select worker's assigned job from `public.jobs` (RLS `jobs_select_worker` already blocks `status = 'open'` and `worker_id <> actor.userId`; explicit column list also **omits `arrival_otp_hash`**!).
     - If missing -> handle per **Q4** (`403` vs `404`).
     - Join/fetch customer `{ id, full_name }` from `public.public_profiles` (`phone` never read!).

### 2d. `POST /api/internal/tick` *(if confirmed in Q1)*
1. Verify `Authorization: Bearer <token>` against `getCronEnv().CRON_SECRET` using `crypto.timingSafeEqual` on equal-length SHA-256 digests (`Buffer.from(digest)` avoids length side-channels even when lengths differ; missing/wrong header -> `401 unauthenticated`).
2. Inside `withSystem(async (trx) => { ... })`:
   - Query active `open` unexpired jobs (`SELECT id FROM public.jobs WHERE status = 'open' AND (expires_at IS NULL OR expires_at > now())`) and run `SELECT public.advance_wave(id, $1::jsonb)` for each (or single batch SQL statement using `advance_wave`).
   - Return `200 { steps: { advance_wave: { jobs_checked, offers_created } } }`.
   - Because `advance_wave()` locks `jobs FOR UPDATE` and skips active waves, running `/api/internal/tick` twice concurrently or back-to-back creates zero duplicate offers.

---

## 3. Verification Tests

1. **SQL tests (`db/tests/008_polling_views.sql`):**
   - `worker_open_offers` exposes redacted active offers for the owning worker while `SELECT` on `public.jobs` for open jobs stays 0; hides other workers' offers, expired offers, accepted/taken offers, and unset/non-worker callers.
   - `assigned_worker_profiles` exposes `{ full_name, avg_rating, rating_count }` strictly to the job's customer (never other customers, never workers, never exposes `phone` or `kyc_provider_ref`).
2. **Unit tests (`tests/unit/api-helpers.test.ts`):**
   - `mapApiError`: maps `UnauthenticatedError` -> 401, `ForbiddenRoleError` -> 403, PG `42501` -> 403, PG `P0001` (`already_taken`, `invalid_job_transition`, `job not found`, `after_photo_path`) -> 409 / 404 / 422, Zod error -> 400 with `{ error: { code, message } }`.
   - Validation: unknown fields rejected with `400 validation_failed`.
   - Cron secret helper (if tick included): rejects missing header, non-Bearer scheme, wrong secret, short/long secret, passes exact match using `timingSafeEqual`.
3. **Integration tests (`tests/integration/polling-api.test.ts`, guarded by `assertLocalDbUrl` on `giggs_app_local`):**
   - Unauthenticated request -> `401`.
   - `GET /api/me/offers`:
     - Worker A receives active redacted offer with `service` name, `approx_distance_km`, `offered_price`, `expires_at` (and NO `service_address`, `phone`, `customer_id`, `arrival_otp_hash`).
     - Worker B (no offer) receives `200 []`; customer/society_admin receives `403`.
     - Direct query as Worker A on `jobs` for that open job still returns 0 rows.
   - `GET /api/jobs/[id]`:
     - Customer A polling open job triggers Wave 1 `advance_wave` (creates offers); immediate second poll returns `200` with zero duplicate offers (`advance_wave` idempotent).
     - Assigned worker reads job + customer `full_name` (no `phone`, no `arrival_otp_hash`).
     - Invalid UUID -> `400`; unrelated customer / unassigned worker -> `403` (or `404` per Q4).
   - *(Conditional per Q1)* `POST /api/internal/tick` 401 on wrong/missing token, 200 idempotent on double run; `POST /api/jobs/[id]/claim` 200 win / 409 `already_taken` / 403 wrong role.

---

> **Waiting for your answers to Q1–Q6 and confirmation with the exact words: `APPROVED T06 PLAN`**
