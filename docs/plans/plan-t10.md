# Plan: T10 — Price Revision Flow (`POST /api/jobs/[id]/revisions`, `POST /api/revisions/[id]/respond`, UI)

**Task id:** T10  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T10), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300002_init_schema.sql`, `202611300004_rls_policies_and_views.sql`, `202611300005_state_machine.sql`, `202612010009_worker_flows.sql`, `lib/format.ts`, `lib/storage.ts`, `lib/api/errors.ts`, `lib/api/handlers/jobs.ts`, `lib/api/handlers/uploads.ts`, `lib/api/handlers/files.ts`, `components/jobs/JobTracker.tsx`, `components/worker/WorkerJobExecution.tsx`  
**Provisional defaults used:** P-05 (split applies to `visit_fee` when a revised quote is rejected), P-06 (`price_revisions.proposed_amount` is the new total price, not a delta), P-16 (`app.user_id` / `app.role` transaction-local settings), P-17 (`POLL_INTERVAL_MS = 3000`), P-21 (`300s` presign TTL; `image/jpeg`, `image/png`, `image/webp`)

---

## Ambiguities, Missing Functions & Open Decisions (Questions before Code)

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **no SQL or code will be written until you answer Q1–Q5 and reply `APPROVED T10 PLAN`.**

### Q1 (Missing SQL Functions & Constraint — Blocking): `propose_price_revision()`, `respond_to_price_revision()`, and One-Pending Partial Index
- `docs/SECURITY.md` specifies `price_revisions | C: respond via function | W: I via function on own job`, and `db/migrations/202611300002_init_schema.sql` grants `giggs_app` only `SELECT` (zero `INSERT`/`UPDATE` grant) on `public.price_revisions`.
- Meanwhile `docs/ARCHITECTURE.md` ("Database functions (names are fixed; do not rename or add others without asking)") does not yet define a propose or respond SQL function, and `public.price_revisions` lacks a partial unique index enforcing at most one `'pending'` revision per job.
- **Proposed migration (`db/migrations/202612010010_price_revisions.sql`):**
  1. Add partial unique index `idx_price_revisions_one_pending_per_job ON public.price_revisions(job_id) WHERE status = 'pending'`.
  2. Add `public.propose_price_revision(p_job_id uuid, p_proposed_amount numeric(10,2), p_reason text, p_photo_path text DEFAULT NULL)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`): verifies `worker` role & ownership under `SELECT ... FOR UPDATE` on `jobs`, requires `status = 'in_progress'`, ensures no `pending` revision exists (`409` on conflict), validates `p_proposed_amount > 0`, non-empty `reason`, and canonical `jobs/{job_id}/revision_photo/...` format if `p_photo_path` is provided, inserts into `price_revisions`, and calls T04 `public.transition_job(p_job_id, 'price_revision_pending', ...)`.
  3. Add `public.respond_to_price_revision(p_revision_id uuid, p_decision text)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`): verifies `customer` role, locks `price_revisions` + `jobs` `FOR UPDATE`, ensures customer ownership and `v_rev.status = 'pending'` (`P0001 'already_responded: ...' -> 409 conflict`), and calls T04 `public.transition_job(...)` (`'in_progress'` on `approve`, `'work_completed'` on `reject`), letting `transition_job()` update `price_revisions.status`, `responded_by`, `responded_at`, `jobs.final_price`, `jobs.completed_at`, and trigger `job_events`.
- **Confirm adding these two SQL functions, the partial unique index, and updating `docs/ARCHITECTURE.md` + `docs/schema.dbml`?**

### Q2 (Response Shape & Amount/Multi-Revision Rules):
1. **`POST /api/revisions/[id]/respond` `status` field:** `docs/API_CONTRACTS.md` line 15 specifies `200 {status, final_price}`. Should `status` return:
   - **Option A:** Revision decision status (`"approved"` | `"rejected"`, matching `POST /members/{id}/decision`), OR
   - **Option B:** Resulting job status (`"in_progress"` | `"work_completed"`, matching `/cancel`, `/arrive`, `/complete`)?
   *(We can also avoid ambiguity if you prefer returning `{ status, job_status, final_price }` or strictly `{ status, final_price }` per Option A or B.)*
2. **Proposed amount bounds:** `docs/schema.dbml` enforces `proposed_amount > 0` (`numeric(10,2)`). Can `proposed_amount` be any positive rupee amount with at most 2 decimal places (`> 0` and `<= 99999999.99` validated in integer paise > 0 via `rupeesToPaise`), or must it differ from / exceed `base_price`?
3. **Sequential revisions after approval:** Should a job allow another price revision if an earlier revision was already `'approved'` and the job returned to `'in_progress'` (enforcing "at most 1 `'pending'` revision at a time"), or strictly max 1 total revision per job?

### Q3 (`GET /api/jobs/[id]` Read Model for Polling UI):
- `docs/API_CONTRACTS.md` lists no standalone `GET /jobs/{id}/revisions` endpoint; both Customer (`/jobs/[id]`) and Worker (`/worker/jobs/[id]`) poll `GET /api/jobs/[id]` every `POLL_INTERVAL_MS = 3000`.
- **Proposed:** Extend `fetchSafeJobForActor()` (`GET /api/jobs/[id]`) to return:
  - `visit_fee`: numeric rupee amount from `public.services.visit_fee` (so Customer UI shows exact `visit_fee` before confirming rejection per `DESIGN.md` line 278), and
  - `price_revision`: the latest `price_revisions` row for the job (`{ id, proposed_amount, reason, photo_path, status, created_at, responded_at }`) or `null` if none (protected by `price_revisions` RLS).
- **Confirm adding `visit_fee` and `price_revision` to `GET /api/jobs/[id]`?**

### Q4 (Conflict/Permission HTTP Codes & Evidence Image Preview):
- Confirm error mapping matching prior tasks (`T06`–`T09`):
  - `POST /api/jobs/[id]/revisions`: non-worker -> `403 forbidden`; job hidden by RLS / unassigned -> `404 not_found`; job status != `'in_progress'` -> `409 conflict`; invalid `proposed_amount`/`photo_path`/failed R2 `verifyUploadedObject` -> `422 rule_violation`; malformed/extra JSON fields -> `400 validation_failed`.
  - `POST /api/revisions/[id]/respond`: non-customer -> `403 forbidden`; revision hidden by RLS / another customer's job -> `404 not_found`; revision already `'approved'`/`'rejected'` or job not `'price_revision_pending'` -> `409 conflict`.
  - On `/jobs/[id]`, when `price_revision.photo_path` is set, display an image preview loaded via T07's `POST /api/files/sign-read` with explicit dimensions and `loading="lazy"`.

### Q5 (UI Behavior & Scope on `/worker/jobs/[id]` and `/jobs/[id]`):
- **Worker (`/worker/jobs/[id]`):** While `status === "in_progress"`, allow expanding/submitting a "Propose Price Revision" form (`proposed_amount` new total in ₹, `reason`, optional `revision_photo` uploaded via `/api/uploads/presign` + R2 PUT before calling `POST /api/jobs/[id]/revisions`); while `status === "price_revision_pending"`, show pending quote status and pause completion until resolved.
- **Customer (`/jobs/[id]`):** When `status === "price_revision_pending"` and `price_revision` is pending, display the revised quote card (with current rate-card vs proposed new total in `text-money`, reason, optional signed photo), primary **"Approve New Price"** CTA, and danger **"Reject & Pay Visit Fee"** button opening an accessible confirmation sheet showing exact `visit_fee`. On reject (`work_completed`), `final_price = visit_fee` renders cleanly.
- **Confirm this UI flow & Playwright E2E coverage (testing both Approve + completion and Reject + `visit_fee` paths)?**

---

## 1. Proposed Files & Scope (`docs/TASKS.md` T10 + `docs/API_CONTRACTS.md`)

| File | Purpose |
|---|---|
| `db/migrations/202612010010_price_revisions.sql` | Unique partial index `WHERE status = 'pending'`, `propose_price_revision(...)`, `respond_to_price_revision(...)` (`up` + `down`) |
| `docs/ARCHITECTURE.md`, `docs/schema.dbml`, `types/database.ts` | Document functions + unique index; regenerate DB types via `npm run db:types` |
| `db/tests/011_price_revisions.sql` | SQL tests covering propose, approve (`final_price = proposed_amount`), reject (`final_price = visit_fee`, `completed_at` set), double-pending rejection, double-response `409`, non-`in_progress` denial, and customer/worker/unset role denials |
| `lib/format.ts`, `lib/api/errors.ts` | Reuse `rupeesToPaise` / `formatRupees`; add `already_responded` (`409 conflict`) & invalid revision amount (`422 rule_violation`) mappings |
| `lib/api/handlers/revisions.ts` | `createProposeRevisionHandler` (`POST /api/jobs/[id]/revisions`) & `createRespondRevisionHandler` (`POST /api/revisions/[id]/respond`) |
| `lib/api/handlers/jobs.ts` | Extend `fetchSafeJobForActor()` with `visit_fee` and latest `price_revision` projection |
| `app/api/jobs/[id]/revisions/route.ts` | `export const runtime = "nodejs"; export const POST = createProposeRevisionHandler();` |
| `app/api/revisions/[id]/respond/route.ts` | `export const runtime = "nodejs"; export const POST = createRespondRevisionHandler();` |
| `components/worker/WorkerJobExecution.tsx`, `components/jobs/JobTracker.tsx` | Worker revision form (with optional `revision_photo` R2 PUT) & pending card; Customer Approve / Reject-with-sheet card & signed photo preview |
| `tests/unit/revisions.test.ts` | Offline unit tests for strict Zod schemas, paise/2-decimal validation, and error mappings |
| `tests/integration/revisions-api.test.ts` | Live Docker Postgres integration tests (`giggs_app_local`) for full approve & reject paths, concurrent/duplicate respond `409`, `401`/`403`/`404`/`422`, R2 `revision_photo` `verifyUploadedObject()`, and anti-leakage |
| `tests/e2e/revisions.spec.ts` | Idempotent Playwright E2E tests covering both Approve (worker upload `revision_photo` -> customer views signed photo & approves -> worker completes at revised `final_price`) and Reject (customer rejects in sheet -> `work_completed` with `final_price = visit_fee`), responsive `320..1440`, and WCAG 2.2 AA axe checks at `360` & `1280` |

---

## 2. Backend, Money & Security Invariants

1. **Strict Route Setup (`runtime = "nodejs"`):** Route handlers use `await params`, strict Zod 4 schemas (`.strictObject`), `resolveServerActor(defaultSessionVerifier, request)`, `withActor()` transaction-local RLS context, and `Cache-Control: no-store`.
2. **Money & Arithmetic (`docs/MONEY_FLOW.md` & `.agents/rules/money.md`):** `proposed_amount` validated in integer paise (`> 0`, at most 2 decimal places, finite, `<= 99_999_999.99`). `jobs.final_price` is NEVER writable by `giggs_app` directly and NEVER read from a client approval request — only T04's `transition_job()` copies `price_revisions.proposed_amount` (approve) or `services.visit_fee` (reject) atomically under `FOR UPDATE` row locking.
3. **Storage Verification:** Optional `photo_path` on `POST /api/jobs/[id]/revisions` must pass `parseCanonicalObjectKey()` (`jobId === id && purpose === "revision_photo"`) and T07's `verifyUploadedObject()` (`HEAD`) **before** starting the DB transaction. Customer UI previews evidence solely via T07 `POST /api/files/sign-read`.
4. **Anti-Leakage:** APIs and RSC props omit `arrival_otp_hash`, `users.phone`, `kyc_provider_ref`, and `provider_fund_account_id`.

---

## 3. UI & Accessibility Rules (`DESIGN.md`)

- Strictly `app/tokens.css` tokens (`guard-hardcoded.mjs` & `design:lint` zero errors).
- Responsive `320px–1440px`, `min-h-tap-min` (`>= 48px`) interactive targets, `3px` tertiary focus rings, icon + text status pairs, money formatted in `en-IN` `text-money` (`formatRupees`), and confirmation bottom-sheet/dialog on Reject (`Escape` / backdrop close).
- Polling uses `POLL_INTERVAL_MS = 3000`, `AbortController`, visibility pause, and stops on terminal job statuses.

---

## 4. Verification Plan

1. **`npm run db:reset` + `npm run db:types` + `npm run db:test`**: Applies `202612010010_price_revisions.sql`, regenerates `types/database.ts`, passes `001`–`011` SQL suites and all Vitest integration suites (`tests/integration/revisions-api.test.ts` + prior suites).
2. **`npm run check`**: Passes `design:lint`, token drift check, `guard-hardcoded.mjs`, `tsc --noEmit`, `eslint .`, and Vitest unit tests (`tests/unit/revisions.test.ts` + prior suites).
3. **`npm run e2e` (twice consecutively)**: Runs full Playwright suite including `tests/e2e/revisions.spec.ts` against live Docker Postgres + loopback R2, clean fixture teardown in `afterAll`, and zero serious/critical WCAG 2.2 AA violations.

---

> **Waiting for your answers to Q1–Q5 and confirmation with the exact words: `APPROVED T10 PLAN`**
