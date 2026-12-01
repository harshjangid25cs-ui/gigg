# Plan: T14 — Warranty Hold Release, Customer Warranty Claim, and Row-Lock Race

**Task id:** T14  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T14), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300002_init_schema.sql` (`warranty_holds`, `warranty_claims`, `hold_status`, `claim_status`), `202611300004_rls_policies_and_views.sql`, `202612010012_payments_and_webhooks.sql` (`transition_job`), `202612010013_payouts.sql` (`enqueue_payout`), `lib/storage.ts` (`CANONICAL_OBJECT_KEY_REGEX`, `parseCanonicalObjectKey`, `verifyUploadedObject`), `lib/api/handlers/uploads.ts` (`claim_photo` presign gate), `lib/api/handlers/files.ts` (`warranty_claims.claim_photo_path` sign-read), `lib/api/handlers/tick.ts`, `lib/money.ts` (`warrantyHoldReleaseKey`, `reworkWorkerPayoutKey`), `lib/auth.ts` (`defaultSessionVerifier`)  
**Provisional defaults used:** P-01 (`48` warranty hours), P-09 (ops assigns rework manually), P-11 (one claim per job), P-14 (`/api/internal/tick` scheduler), P-16 (transaction-local `app.user_id`/`app.role`; system mode via `withSystem()`)  
**Schema enum alignment note:** `docs/schema.dbml` & migrated Postgres types define `hold_status` strictly as `'held' | 'released_to_worker' | 'forfeited_for_rework'` (not `'frozen'` / `'released'`), and `claim_status` as `'under_review' | 'approved' | 'rejected' | 'resolved'`. Migration `014` uses these exact enums strictly per `.agents/rules/database.md` & `00-no-guessing.md`.

---

## 1. Exact Scope from `docs/TASKS.md` (T14), `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, and `docs/MONEY_FLOW.md`

### Reused Modules (Zero Duplication)
- **T04 (`transition_job`)**: Extended in migration `014` via `CREATE OR REPLACE FUNCTION` so transitions to `'closed'` populate `jobs.channel_closed_at = COALESCE(v_job.channel_closed_at, now())` per `docs/STATE_MACHINE.md`.
- **T06 (`POST /api/internal/tick` + `lib/api/cron-auth.ts`)**: Extends `createTickHandler` to execute `release_warranty_hold(NULL)` cleanly inside `withSystem()` before `dispatchQueuedPayouts()`.
- **T07 (`lib/storage.ts`, `/api/uploads/presign`, `/api/files/sign-read`)**: Reuses `CANONICAL_OBJECT_KEY_REGEX` (`purpose === "claim_photo"`, matching `job_id`), `parseCanonicalObjectKey()`, and `verifyUploadedObject()` before opening any Postgres transaction (`uploads.ts` and `files.ts` already enforce `claim_photo` upload in `paid_initial` and customer/worker/ops read scoping).
- **T08 (`defaultSessionVerifier`)**: Preserved fail-closed (`null -> 401`).
- **T11 (`warrantyHoldReleaseKey`) & T13 (`public.enqueue_payout`)**: Reuses `public.enqueue_payout(job_id, 'warranty_hold_release', worker_id, hold_amount, payment_id, NULL)` directly with deterministic key `{payment_id}:warranty_hold_release`.

### Proposed Files & Responsibilities
| File | Responsibility |
|---|---|
| `db/migrations/202612010014_warranty_holds_and_claims.sql` | Updates `public.transition_job()` to set `channel_closed_at` when transitioning to `'closed'`; adds `public.file_warranty_claim(p_job_id, p_reason, p_claim_photo_path)` (customer-only) and `public.release_warranty_hold(p_job_id DEFAULT NULL)` (system-only); `SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app` |
| `docs/ARCHITECTURE.md` | Updates `release_warranty_hold(job_id)` description/signature note if optional `NULL` batch parameter is approved |
| `db/tests/015_warranty_holds_and_claims.sql` | SQL tests proving: hold release before `release_at` does nothing; after `release_at` transitions `paid_initial -> closed`, sets `channel_closed_at`, sets `warranty_holds.status = 'released_to_worker'`, queues `{payment_id}:warranty_hold_release` payout, and is idempotent on repeat; `file_warranty_claim()` validates customer ownership, `paid_initial`, `now() < release_at`, photo key format, single claim per job, and rejects late claims (`409` / `P0001`) |
| `lib/api/errors.ts` | Maps claim/hold conflict reasons (`hold_already_released`, `claim_already_exists`, `warranty_window_expired`) cleanly to HTTP `409 conflict` |
| `lib/api/handlers/warranty.ts` | `createFileWarrantyClaimHandler()` for `POST /api/jobs/[id]/warranty-claims` (strict Zod schema, canonical `claim_photo` check + R2 `verifyUploadedObject()` before DB txn, calls `file_warranty_claim()`, returns `201 { claim_id }`, `Cache-Control: no-store`) |
| `app/api/jobs/[id]/warranty-claims/route.ts` | `export const runtime = "nodejs"; export const POST = createFileWarrantyClaimHandler();` |
| `lib/api/handlers/tick.ts` | Executes `release_warranty_hold(NULL)` inside `withSystem()` before `dispatchQueuedPayouts()`, returning `steps.release_warranty_hold: { released_count }` alongside `advance_wave` and `payouts` |
| `tests/unit/warranty.test.ts` | Unit tests for strict `warranty-claims` payload schema, `claim_photo` key/purpose guardrails, `hold_already_released`/`claim_already_exists`/`warranty_window_expired` -> `409` mappings, R2 HEAD rejection (and cleanup) before DB, and production fail-closed `401` |
| `tests/integration/warranty-race.test.ts` | Live Postgres integration tests (`giggs_app_local`, `assertLocalDbUrl`) proving: (1) expired hold release end-to-end via `/api/internal/tick` -> `closed` + `channel_closed_at` + `released_to_worker` + dispatched `warranty_hold_release` payout; (2) customer `POST /api/jobs/[id]/warranty-claims` with optional verified R2 `claim_photo_path` -> `warranty_claim_under_review`; (3) **Concurrent `Promise.all` race test** firing `POST /api/jobs/[id]/warranty-claims` and `POST /api/internal/tick` simultaneously at the 48-hour boundary across multiple iterations, asserting **strictly 1 wins** (`201` OR hold released -> `409`) and **zero** jobs ever end with both a claim AND a released hold / payout! |

*(If Q1 adds ops decision/rework routes or Q6 adds customer UI in T14, those approved files will be added before coding.)*

---

## 2. Concurrency, Lock Ordering & Money Invariants

1. **Deadlock-Free Lock Order (`jobs FOR UPDATE` First):** Both `file_warranty_claim()` and `release_warranty_hold()` acquire `SELECT ... FROM public.jobs WHERE id = p_job_id FOR UPDATE` FIRST, then `SELECT ... FROM public.warranty_holds WHERE job_id = p_job_id FOR UPDATE`, matching the global repo lock hierarchy (`jobs` -> `payments` / `warranty_holds` / `warranty_claims` / `payouts`) established in T04/T10/T12/T13 so concurrent ticks, payments, payouts, and claims can never deadlock. *(In `release_warranty_hold(NULL)` batch mode, due candidate `job_id`s are selected first, sorted deterministically by `job_id`, and each job is locked individually via `jobs FOR UPDATE` -> `warranty_holds FOR UPDATE`!)*
2. **Mutual Exclusion on 48-Hour Boundary:**
   - **Claim (`file_warranty_claim`)**: Checks `v_job.status = 'paid_initial'`, `v_hold.status = 'held'`, `NOT EXISTS (SELECT 1 FROM public.warranty_claims WHERE job_id = p_job_id)`, AND `now() < v_hold.release_at`. Inserts `warranty_claims (status = 'under_review')`, leaves `warranty_holds.status = 'held'` (until ops decides in T17), and calls `transition_job(p_job_id, 'warranty_claim_under_review')`.
   - **Release (`release_warranty_hold`)**: Re-checks under lock: `v_job.status = 'paid_initial'`, `v_hold.status = 'held'`, `v_hold.release_at <= now()`, and `NOT EXISTS (SELECT 1 FROM public.warranty_claims WHERE job_id = p_job_id)`. Updates `warranty_holds` (`status = 'released_to_worker'`, `settled_at = now()`), calls `public.enqueue_payout(v_job.id, 'warranty_hold_release', v_job.worker_id, v_hold.amount, v_hold.payment_id, NULL)` (`{payment_id}:warranty_hold_release`), and calls `transition_job(v_job.id, 'closed')` (setting `channel_closed_at = now()`).
   - Because both lock `jobs FOR UPDATE` -> `warranty_holds FOR UPDATE`, strictly **one** wins. If claim wins first, release skips safely (`0` released). If release wins first, late claim hits `409 conflict`.
3. **Storage Safety (`claim_photo_path`):** Strict `CANONICAL_OBJECT_KEY_REGEX` (`purpose === "claim_photo"` & matching `job_id`), `verifyUploadedObject()` against R2 BEFORE opening any Postgres transaction (`await storage.deleteObject` on invalid type/oversize).
4. **Runtime, Validation & Security Boundaries:** Route handlers use `export const runtime = "nodejs"`, `await context.params`, `defaultSessionVerifier`, strict Zod 4 `.strictObject()`, and `Cache-Control: no-store`. Never expose `provider_fund_account_id`, `users.phone`, `arrival_otp_hash`, or `kyc_provider_ref`.

---

## 3. Verification Plan

1. **`npm run db:reset` + `npm run db:types` + `npm run db:test`**: Applies migration `014`, runs `001`–`015` SQL tests and all Postgres integration suites including `tests/integration/warranty-race.test.ts` (concurrent `Promise.all` claim vs release race).
2. **`npm run check`**: Runs `design:lint`, token drift, hardcoded-values guard, `tsc --noEmit`, `eslint .`, and Vitest unit tests (`tests/unit/warranty.test.ts` + all prior unit suites).
3. **`npm run e2e`**: Runs full Playwright E2E regression suite (plus T14 claim E2E if Q6 adds UI).

---

## 4. Numbered Questions Before Writing Any Code

1. **Ops Claim Decision & Rework Boundary (T14 vs T17):** `docs/TASKS.md` assigns T14 strictly to *"Warranty hold: release, claim, row-lock race | Race test: release and claim fired together, exactly one wins"* and assigns *"Ops can decide claims, assign rework, resolve disputes"* (`POST /api/ops/claims/[id]/decision`, `assign-rework`) to **T17**. Should T14 cover `release_warranty_hold()`, `file_warranty_claim()`, `POST /api/jobs/[id]/warranty-claims`, `/api/internal/tick` hold release, and the race tests (leaving ops claim resolution + rework for T17) — **OR** should T14 also build ops claim decision (`decide_warranty_claim` + `POST /api/ops/claims/[id]/decision`) now?
2. **`O-07` Open Decision (Only Applicable If Ops Approval/Rework Settlement Is Included in T14):** If you keep ops claim approval/rework in T17, `O-07` (*"Where the leftover hold goes when rework cost is below the hold"*) remains deferred to T17 cleanly. If you DO want ops approval/rework inside T14 right now, please decide `O-07` before coding.
3. **`release_warranty_hold(p_job_id uuid DEFAULT NULL)` Signature & `transition_job` `channel_closed_at`:** Confirm extending `release_warranty_hold` with optional `p_job_id uuid DEFAULT NULL` (single-job release when non-null, batch sweep of all due holds when null for `/api/internal/tick`), documenting that in `docs/ARCHITECTURE.md`, and updating `transition_job()` to set `jobs.channel_closed_at = COALESCE(v_job.channel_closed_at, now())` on transitions into `'closed'` (Transitions 27, 29, 30, 32).
4. **Late Claim Past `release_at` HTTP Status (`409` vs `422`):** `docs/API_CONTRACTS.md` documents `409 hold already released or claim exists` for `POST /jobs/{id}/warranty-claims`. Confirm returning **`409 conflict`** when `now() >= release_at` (warranty window expired) as well as when the hold is already released or a claim already exists (and `422 rule_violation` / `409 conflict` if called before `paid_initial` or with invalid photo).
5. **Tick Step Placement (`steps.release_warranty_hold`):** While `docs/ARCHITECTURE.md` notes running hold release every 5th tick in production, `POST /api/internal/tick` takes no counter parameter and `idx_warranty_holds_status_release_at` makes scanning zero due holds instantaneous. Confirm running `release_warranty_hold(NULL)` idempotently on every `/api/internal/tick` (before `dispatchQueuedPayouts()`) so released holds are enqueued and dispatched in one tick.
6. **UI Scope for T14:** `docs/TASKS.md` T14 focuses on hold release, claim, and row-lock race, with no UI named. Confirm whether T14 stays backend/API/SQL/race-test focused (plus a full `npm run e2e` regression pass), OR whether you also want a "File Warranty Claim" UI section on `/jobs/[id]` (`JobTracker.tsx`) in T14.

---

> **Stopped before installing packages or writing any SQL or code. Reply with your answers to Q1–Q6 and the exact words: `APPROVED T14 PLAN`**
