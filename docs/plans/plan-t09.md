# Plan: T09 — Worker Flows (`availability`, `offers`, `claim`, `arrival OTP`, `complete`) & Worker UI

**Task id:** T09  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T09), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300002_init_schema.sql`, `202611300004_rls_policies_and_views.sql`, `202611300005_state_machine.sql`, `202612010006_dispatch_and_claim.sql`, `202612010007_polling_views.sql`, `lib/config.ts`, `lib/auth.ts`, `lib/env.ts`, `lib/storage.ts`, `lib/api/errors.ts`, `lib/api/handlers/jobs.ts`, `lib/api/handlers/offers.ts`, `lib/api/handlers/uploads.ts`, `app/jobs/page.tsx`, `app/jobs/[id]/page.tsx`, `components/jobs/JobsList.tsx`  
**Provisional defaults used:** P-04 (worker cancel reverts on-demand open jobs before expiry, cancels drive jobs), P-13 (no raw phone numbers between customer & worker), P-16 (`app.user_id` / `app.role` transaction-local settings), P-17 (`POLL_INTERVAL_MS = 3000`), P-21 (`300s` presign TTL; `image/jpeg`, `image/png`, `image/webp`)

---

## Ambiguities, Missing Functions & Open Decisions (Questions before Code)

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **no SQL or code will be written until you answer Q1–Q6 and reply `APPROVED T09 PLAN`.**

### Q1 (Missing SQL Function — Blocking): Updating `worker_profiles` availability & location
- `docs/SECURITY.md` specifies `worker_profiles | W: R own; U availability and location via function`, and `db/migrations/202611300002_init_schema.sql` grants `giggs_app` only `SELECT` (zero `UPDATE` grant) on `public.worker_profiles`.
- `docs/API_CONTRACTS.md` defines `POST /workers/me/availability` (`W`, `{ is_available, location? }`, `200`), yet `docs/ARCHITECTURE.md` ("Database functions (names are fixed; do not rename or add others without asking)") does not yet list a worker availability SQL function.
- **Proposed resolution:** Add `public.set_worker_availability(p_is_available boolean, p_lng double precision DEFAULT NULL, p_lat double precision DEFAULT NULL)` (`SECURITY DEFINER`, `SET search_path = ''`, owned by `giggs_owner`, `GRANT EXECUTE TO giggs_app`) in `db/migrations/202612010009_worker_flows.sql` and document it in `docs/ARCHITECTURE.md`. Inside it:
  1. Require `app_role() = 'worker'` (`42501`).
  2. Require existing `worker_profiles` row for `app_user_id()`.
  3. Update `is_available`, `last_seen_at = now()`, and if coordinates are provided (validated `-90..90`, `-180..180`), set `location = public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::geography`.
- **Confirm adding `public.set_worker_availability(...)`**, and clarify: if `kyc_status <> 'verified'` when a worker sends `is_available = true`, should `set_worker_availability()` reject with `422 rule_violation` or permit saving `is_available = true` (while `advance_wave()` keeps filtering by `kyc_status = 'verified'`)?

### Q2 (`O-03` / `O-14` Open — Blocking): How the customer receives the plaintext 4-digit arrival OTP without DB plaintext storage
- Hard invariant: plaintext OTP must **never** be stored in Postgres (`jobs`, `job_events`, `job_messages`, etc.), logged, or returned to any worker; verification checks `jobs.arrival_otp_hash` using `crypto.timingSafeEqual` on fixed-length SHA-256 buffers.
- Currently `public.claim_job(p_job_id, p_arrival_otp_hash)` (T05) generates a random 4-digit OTP inside Postgres if `p_arrival_otp_hash` is `NULL` and discards the plaintext, leaving no way for the customer to obtain it.
- Choose how the customer receives the plaintext OTP in v1:
  - **Option A (Recommended — Server-secret HMAC derivation bound to `(job_id, claim_seq)`, exposed strictly to owning customer via `GET /api/jobs/[id]` & `/jobs/[id]` while `status === 'assigned'`):**
    - On `POST /api/jobs/[id]/claim`, count prior `'assigned'` transitions in `job_events` (`claim_seq`), derive 4-digit OTP cleanly from `HMAC-SHA256(SESSION_SIGNING_SECRET, "arrival-otp:" + job_id + ":" + claim_seq)`, and pass its `SHA-256` hex hash as `p_arrival_otp_hash` to `public.claim_job()`. Plaintext OTP is never stored in Postgres.
    - When **only** the owning `customer` reads `GET /api/jobs/[id]` (or `/jobs/[id]` RSC) while `status === 'assigned'`, the server recomputes the same 4-digit OTP (`claim_seq = total_assigned_events - 1`) and returns `arrival_otp` in the customer payload (`null` once past `'assigned'`; never returned to workers). *(Fails closed if `SESSION_SIGNING_SECRET` is unset, consistent with T08 signed cookies.)*
  - **Option B (`crypto.randomInt` + `ArrivalOtpNotifier` port, no OTP on `GET /api/jobs/[id]`):**
    - `POST /api/jobs/[id]/claim` generates a random 4-digit OTP via `crypto.randomInt`, passes `SHA-256(otp)` to `claim_job()`, and delivers `(customerId, jobId, otp)` to an injected `ArrivalOtpNotifier` stub (pending `O-14`). Customers on `/jobs/[id]` would not see the OTP in-app during browser E2E unless delivered externally or inspected via test notifier.
- **Which option (`A` or `B`) do you approve?**

### Q3 (Arrival OTP Retry / Lockout Guard — Schema vs In-Memory):
- `POST /api/jobs/[id]/arrive` (`API_CONTRACTS.md`: `200 {status} | 422 wrong_otp`) needs a retry/lockout guard against brute-forcing a 4-digit PIN. `jobs` currently has no attempt-tracking column.
- Choose between:
  - **Option A (Recommended — Durable DB counter in `202612010009_worker_flows.sql`):** Add `arrival_otp_attempts int NOT NULL DEFAULT 0` and `arrival_otp_locked_until timestamptz` on `public.jobs` (update `docs/schema.dbml` alongside migration; reset in `claim_job()` and on successful arrive). Add `SECURITY DEFINER` helper `public.record_arrival_otp_failure(p_job_id uuid)` (or SQL verification helper after Node `timingSafeEqual`) that locks out for `ARRIVAL_OTP_LOCKOUT_SECONDS = 900` after `MAX_ARRIVAL_OTP_ATTEMPTS = 5` wrong attempts (returning HTTP `422 wrong_otp` for attempts `1..4` and `429` or `422 rule_violation` — confirm HTTP code matching `API_CONTRACTS.md` common codes `409`/`422`).
  - **Option B (In-memory per-process Map keyed by `(job_id, arrival_otp_hash)`):** Enforces `MAX_ARRIVAL_OTP_ATTEMPTS = 5` lockout in Node without altering `public.jobs` columns (resets on cold start).
- **Which option (`A` or `B`) do you approve, and on lockout should the API return `422` (`rule_violation` / `wrong_otp`) or `409` (`conflict`)?**

### Q4 (Conflict/Gap between `STATE_MACHINE.md` & `API_CONTRACTS.md`: `arrived_on_site -> in_progress`):
- `docs/STATE_MACHINE.md` defines two transitions: Transition 9 (`assigned -> arrived_on_site`, OTP verified) and Transition 16 (`arrived_on_site -> in_progress`, worker, guard `none`), followed by Transition 20 (`in_progress -> work_completed`, `after_photo_path` set). T07 `/api/uploads/presign` also restricts `after_photo` uploads to `status === 'in_progress'`.
- However, `docs/API_CONTRACTS.md` defines `POST /jobs/{id}/arrive` (`otp -> 200 {status}`) and `POST /jobs/{id}/complete` (`after_photo_path -> 200 {status}`), with **no `POST /jobs/{id}/start` endpoint** (and forbids adding unlisted endpoints without asking).
- Choose between:
  - **Option A (Recommended):** Inside `POST /api/jobs/[id]/arrive` (after OTP verification succeeds), call `transition_job(job_id, 'arrived_on_site')` and immediately `transition_job(job_id, 'in_progress')` in the same transaction, logging both `job_events` rows cleanly and returning `{ status: "in_progress" }` with zero unlisted endpoints.
  - **Option B:** Add `POST /jobs/{id}/start` (`W`, `none -> 200 {status}`) to `docs/API_CONTRACTS.md` for an explicit "Start Job" action between arrival and completion.
- **Which option (`A` or `B`) do you approve?**

### Q5 (Saving `after_photo_path` on `POST /api/jobs/[id]/complete` — Blocked by T01 grants & T04 `transition_job`):
- `giggs_app` has no `UPDATE` grant on `public.jobs`, and T04 `public.transition_job()` Transition 20 (`in_progress -> work_completed`) checks `IF v_job.after_photo_path IS NULL THEN RAISE EXCEPTION ...` without reading `after_photo_path` from `p_meta` or updating `jobs.after_photo_path`.
- **Proposed resolution:** In `db/migrations/202612010009_worker_flows.sql`, update `public.transition_job()` Transition 20 so it resolves `v_new_after_photo_path := COALESCE(v_job.after_photo_path, NULLIF(btrim(p_meta->>'after_photo_path'), ''))`, raises `P0001` if still `NULL` or non-canonical (preserving all existing T04 SQL tests), and writes `after_photo_path = v_new_after_photo_path` atomically alongside `status = 'work_completed'` and `completed_at = now()`. `POST /api/jobs/[id]/complete` runs `verifyUploadedObject()` (T07 HEAD check) strictly **before** opening the DB transaction.
- **Confirm updating `public.transition_job()` in `202612010009_worker_flows.sql`?**

### Q6 (Worker UI Routes & Loopback R2 Verification in Playwright E2E):
- **Routes:** Keep `NAV_ITEMS` (5 shell tabs) untouched and add dedicated worker pages at `/worker` (availability toggle + coordinates, `POLL_INTERVAL_MS` offers feed with Claim + `"already taken"` inline card state per `DESIGN.md` line 283, and assigned jobs list) and `/worker/jobs/[id]` (post-claim customer info + address, arrival OTP input with `type="tel"` / `autoComplete="one-time-code"`, release/cancel sheet, `after_photo` presigned upload + Complete Job CTA), while updating `/jobs` (`app/jobs/page.tsx`) for `worker` role to link to `/worker` and `/worker/jobs/[id]`.
- **Playwright E2E R2 upload (`after_photo`):** Local/CI runs lack live Cloudflare R2 credentials. Adding an explicitly loopback-only `R2_ENDPOINT_OVERRIDE` (allowed ONLY when matching `http://127.0.0.1:*` or `http://localhost:*` in `lib/storage.ts` / `lib/env.ts`, rejecting any remote URL) lets Playwright spin up an in-test Node HTTP S3-stub on `127.0.0.1` so the **real** `@aws-sdk/client-s3` presigner, browser `fetch(PUT)`, and server `verifyUploadedObject()` (`HEAD`) run end-to-end without weakening production R2 checks.
- **Confirm adding `/worker` + `/worker/jobs/[id]` and loopback-only `R2_ENDPOINT_OVERRIDE` for E2E?**

---

## 1. Proposed Files & Scope (`docs/TASKS.md` T09 + `docs/API_CONTRACTS.md`)

| File | Purpose |
|---|---|
| `db/migrations/202612010009_worker_flows.sql` | `set_worker_availability(...)`, extend `transition_job()` Transition 20 for `after_photo_path` (plus OTP attempt columns/reset if Q3=A) (`up` + `down`) |
| `docs/ARCHITECTURE.md` (+ `docs/schema.dbml` if Q3=A / `docs/API_CONTRACTS.md` if Q4=B) | Document `set_worker_availability()` and approved OTP/state behavior |
| `db/tests/010_worker_flows.sql` | SQL tests for `set_worker_availability()`, `transition_job()` Transition 20 `after_photo_path` persistence/guard, and role denials (`42501`) |
| `lib/config.ts` | Add `ARRIVAL_OTP_CONFIG` (`length: 4`, `maxAttempts: 5`, `lockoutSeconds: 900`) |
| `lib/api/errors.ts` | Add `"wrong_otp"` to `ApiErrorCode`; map OTP / worker availability `P0001` codes cleanly |
| `lib/otp.ts` | HMAC/SHA-256 OTP derivation & fixed-length `crypto.timingSafeEqual` verification helpers (depending on Q2/Q3) |
| `lib/storage.ts`, `lib/env.ts` | Optional strictly-loopback `R2_ENDPOINT_OVERRIDE` guard for E2E (pending Q6 approval) |
| `lib/api/handlers/workers.ts` | `createSetAvailabilityHandler` (`POST /api/workers/me/availability`) + `fetchWorkerProfile` |
| `lib/api/handlers/jobs.ts` | Reuse/extend `createClaimJobHandler` (hash generation for `claim_job`), `fetchSafeJobForActor` (customer-only OTP if Q2=A), add `createArriveJobHandler` (`POST /api/jobs/[id]/arrive`) & `createCompleteJobHandler` (`POST /api/jobs/[id]/complete`) |
| `app/api/workers/me/availability/route.ts` | `export const runtime = "nodejs"; export const POST = createSetAvailabilityHandler();` |
| `app/api/jobs/[id]/arrive/route.ts` | `export const runtime = "nodejs"; export const POST = createArriveJobHandler();` |
| `app/api/jobs/[id]/complete/route.ts` | `export const runtime = "nodejs"; export const POST = createCompleteJobHandler();` |
| *(Conditional per Q4=B)* `app/api/jobs/[id]/start/route.ts` | `export const runtime = "nodejs"; export const POST = createStartJobHandler();` |
| `app/jobs/page.tsx`, `components/jobs/JobTracker.tsx` | Link worker role cleanly to `/worker`; customer arrival OTP card when Q2=A & `status === "assigned"` |
| `app/worker/page.tsx` & `components/worker/WorkerDashboard.tsx` | Availability toggle + coordinates, `POLL_INTERVAL_MS` polling `GET /api/me/offers`, Offer cards (`DESIGN.md` line 283) with Claim CTA + `"already taken"` fallback, and assigned job links |
| `app/worker/jobs/[id]/page.tsx` & `components/worker/WorkerJobExecution.tsx` | Assigned job view revealing customer details post-claim, OTP input (`tel` / `one-time-code`), release/cancel sheet, `after_photo` presigned upload & Complete CTA |
| `tests/unit/worker.test.ts` | Unit tests for availability schema, OTP hashing/timingSafeEqual/lockout, `arrive`/`complete` validation, `wrong_otp` error mapping |
| `tests/integration/worker-api.test.ts` | Live Postgres integration tests (`giggs_app_local`, `assertLocalDbUrl`) for full happy path + `401`/`403`/`404`/`409`/`422 wrong_otp` + lockout + `after_photo` HEAD verification + anti-leakage |
| `tests/e2e/worker.spec.ts` | Idempotent Playwright E2E from customer booking -> worker availability -> offer -> claim -> arrival OTP -> `after_photo` presigned upload -> `work_completed`, verified across `320..1440` + axe WCAG 2.2 AA at `360` and `1280` |

---

## 2. Backend, OTP & Storage Invariants

1. **Strict Route Setup (`runtime = "nodejs"`):** All route handlers export `runtime = "nodejs"`, `await` Next.js 16 dynamic `params`, validate strict Zod 4 objects (rejecting unknown keys), authenticate with `resolveServerActor(defaultSessionVerifier, request)`, wrap Postgres access in `withActor()`, and set `Cache-Control: no-store` on dynamic responses.
2. **Reuse Prior Tasks:** Reuse T04 `transition_job()`, T05 `claim_job()` / `advance_wave()`, T06 `GET /api/me/offers`, `GET /api/jobs/[id]`, `worker_open_offers`, `assigned_worker_profiles`, T07 `CANONICAL_OBJECT_KEY_REGEX` + `verifyUploadedObject()` + `/api/uploads/presign`, and T08 `defaultSessionVerifier`, `getServerComponentActor`, and `formatRupees()`.
3. **OTP Security:** Plaintext OTP is never stored in Postgres (`jobs`, `job_events`, `job_messages`), never returned to workers, and never logged. Arrival verification hashes the submitted 4-digit string cleanly to a 32-byte SHA-256 buffer and compares against the 32-byte decoded `jobs.arrival_otp_hash` using `crypto.timingSafeEqual` (checking equal buffer length first).
4. **R2 Storage Verification:** `POST /api/jobs/[id]/complete` checks `parseCanonicalObjectKey(after_photo_path)` (`jobId === job.id && purpose === "after_photo"`) and awaits `verifyUploadedObject()` **before** starting the `transition_job` transaction so invalid/oversized/missing objects are rejected (`422`) and deleted cleanly without holding DB locks across network calls.
5. **Anti-Leakage:** APIs and RSC props omit `arrival_otp_hash`, `users.phone`, `kyc_provider_ref`, and `provider_fund_account_id`. Before claiming, workers read only redacted `worker_open_offers` (`service`, `approx_distance_km`, `offered_price`, `expires_at`).

---

## 3. UI & Design System Rules (`DESIGN.md`)

- Strictly `app/tokens.css` tokens (zero hardcoded colors, px sizes, or default Tailwind spacing/font/radius classes; must pass `guard-hardcoded.mjs` and `npm run design:lint`).
- Responsive mobile-first layout (`320`–`1440`) with zero horizontal scroll, `>= 48px` (`min-h-tap-min`) touch targets (`>= 44px` enforced), `3px` tertiary focus-visible rings, minimum `16px` input font sizes, and icon + text status indicators.
- Worker Offer Card follows `DESIGN.md` line 283: service name, approximate distance (never customer address pre-claim), offered price in `text-money`, countdown/expiry, primary `Claim` button, and collapsed `"already taken"` state on `409 already_taken`.
- Polling on `/worker` (`GET /api/me/offers`) and `/worker/jobs/[id]` (`GET /api/jobs/[id]`) uses `POLL_INTERVAL_MS` (`3000`) with `AbortController`, pauses on `visibilityState === "hidden"`, and stops on terminal job statuses.

---

## 4. Verification Plan

1. **`npm run db:reset` + `npm run db:types` + `npm run db:test`**: Applies `202612010009_worker_flows.sql`, regenerates `types/database.ts`, passes `001`–`010` SQL tests and all Vitest Postgres integration suites (`tests/integration/worker-api.test.ts` + prior suites).
2. **`npm run check`**: Passes `design:lint` (0 errors/warnings), token drift check, `guard-hardcoded.mjs`, `tsc --noEmit`, `eslint .`, and Vitest unit tests (`tests/unit/worker.test.ts` + prior suites).
3. **`npm run e2e` (twice consecutively)**: Runs full Playwright suite including `tests/e2e/worker.spec.ts` against live Docker Postgres across viewports `320..1440` with axe WCAG 2.2 AA audits at `360` and `1280`, clean fixture teardown in `afterAll`, and zero console/HTTP errors.

---

> **Waiting for your answers to Q1–Q6 and confirmation with the exact words: `APPROVED T09 PLAN`**
