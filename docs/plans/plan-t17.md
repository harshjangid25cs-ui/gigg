# Plan: T17 — Disputes, Incidents (SOS & Report), and Ops Console

- **Task ID:** `T17`
- **Status:** Draft — awaiting explicit approval (`APPROVED T17 PLAN`) and answers to Q1–Q6 before writing any SQL, API, or UI code.
- **Docs Read:**
  - `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T17), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`
  - `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`

---

## 1. Exact Scope (Migrations, Handlers, Routes & UI)

### A. Database Migration (`db/migrations/202612010017_disputes_incidents_ops.sql`)
1. **Schema Note on Auditability:** `docs/schema.dbml` contains `public.job_events` (`job_id, from_status, to_status, actor_user_id, metadata jsonb`) — there is **no** `admin_audit_logs` table in `docs/schema.dbml`. Per Hard Rule 1, we will not invent an unlisted table; all ops decisions record `actor_user_id` (`app_user_id()`) and rationale/amounts in `job_events.metadata`, `warranty_claims.reviewed_by`, and `disputes.resolved_by`/`resolution`.
2. **RLS Additions for Rework Workers & All-Role Incidents:**
   - Extend `disputes_select_party` and `disputes_insert_party` (`202611300004`) so approved rework workers (`warranty_claims.rework_worker_id = app_user_id()`) can open/view disputes on `rework_in_progress` jobs cleanly (`STATE_MACHINE.md` Transition 31).
   - Add `incidents_insert_ops` / handle via `SECURITY DEFINER` `file_incident()` so all roles (`customer`, `worker`, `society_admin`, `super_admin`) match `API_CONTRACTS.md` (`Role: any`).
3. **New `SECURITY DEFINER` SQL Functions** (`SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`):
   - `public.decide_warranty_claim(p_claim_id uuid, p_decision text)` — `super_admin` only (`42501`):
     - Resolves job ID, locks `public.jobs FOR UPDATE` **first**, then `public.warranty_claims FOR UPDATE` and `public.warranty_holds FOR UPDATE`.
     - Rejects non-`'under_review'` claims with `409 already_decided`.
     - `'approve'`: marks `warranty_claims` `'approved'`, `reviewed_by = app_user_id()`. Job remains `warranty_claim_under_review` awaiting `assign_rework`.
     - `'reject'`: marks `warranty_claims` `'rejected'`, `reviewed_by = app_user_id()`, `resolved_at = now()`; updates `warranty_holds` `'held' -> 'released_to_worker'`, `settled_at = now()`; delegates payout creation to existing `public.enqueue_payout(job_id, 'warranty_hold_release', orig_worker_id, hold.amount, hold.payment_id, NULL)` (key `{payment_id}:warranty_hold_release`); calls `public.transition_job(job_id, 'closed', meta)` (`channel_closed_at` set, Transition 29).
   - `public.assign_rework(p_claim_id uuid, p_worker_id uuid)` *(already named in `docs/ARCHITECTURE.md`)* — `super_admin` only (`42501`):
     - Resolves job ID, locks `public.jobs FOR UPDATE` **first**, then `public.warranty_claims FOR UPDATE` and `public.warranty_holds FOR UPDATE`.
     - Enforces `claim.status = 'approved'`, `job.status = 'warranty_claim_under_review'`, and `claim.rework_worker_id IS NULL` (`409` if already assigned / wrong state).
     - Enforces worker eligibility (`worker_profiles.kyc_status = 'verified'` and `worker_skills.skill_id = service.skill_id AND skill_level >= service.required_level`; `422 worker_not_eligible` if unmet).
     - Updates `warranty_claims.rework_worker_id = p_worker_id`, marks `warranty_holds.status = 'forfeited_for_rework', settled_at = now()`, and calls `public.transition_job(job_id, 'rework_in_progress', meta)` (Transition 28).
   - `public.complete_warranty_rework(p_claim_id uuid, p_rework_cost numeric(10,2) DEFAULT NULL)` *(subject to Q1 & Q2 approval)* — `super_admin` only (`42501`):
     - Locks `public.jobs FOR UPDATE` **first**, then `warranty_claims FOR UPDATE`, `warranty_holds FOR UPDATE`.
     - Enforces `claim.status = 'approved'`, `claim.rework_worker_id IS NOT NULL`, `job.status = 'rework_in_progress'`, `hold.status = 'forfeited_for_rework'`.
     - Computes exact integer/numeric settlement: `effective_cost = COALESCE(p_rework_cost, hold.amount)` (exact `O-07` rule per Q1), `platform_topup = GREATEST(effective_cost - hold.amount, 0)`.
     - Calls `public.enqueue_payout(job_id, 'rework_worker', claim.rework_worker_id, effective_cost, NULL, claim.id)` (deterministic key `{claim_id}:rework_worker`).
     - Marks `warranty_claims` `'resolved'`, `rework_cost = effective_cost`, `platform_topup`, `resolved_at = now()`; transitions job `'rework_in_progress' -> 'closed'` (Transition 30).
   - `public.open_job_dispute(p_job_id uuid, p_reason text, p_evidence_paths jsonb DEFAULT NULL)` — `customer`, `worker` (assigned or approved rework worker), or `super_admin` (`payment_failed` only per Transition 25):
     - Locks `public.jobs FOR UPDATE` **first**.
     - Verifies party/role permission against `STATE_MACHINE.md` Transitions 21 (`in_progress`), 25 (`payment_failed`), 31 (`rework_in_progress`) (`42501` if unauthorized, `409` if state not allowed).
     - Validates every key in `p_evidence_paths` matches `^jobs/<job_id>/dispute_evidence/<uuid>\.(jpg|png|webp)$`.
     - Inserts `public.disputes (status = 'open')` and calls `public.transition_job(p_job_id, 'disputed', jsonb_build_object('dispute_id', dispute_id, 'reason', reason))`.
   - `public.resolve_dispute(p_dispute_id uuid, p_resolution text, p_refund_amount numeric(10,2) DEFAULT NULL)` — `super_admin` only (`42501`):
     - Resolves `job_id`, locks `public.jobs FOR UPDATE` **first**, then `public.disputes FOR UPDATE`.
     - Rejects non-open/non-under_review disputes (`409 already_resolved`).
     - Validates `p_refund_amount` against an existing `'paid'` `payments` row (`p_refund_amount > 0 AND p_refund_amount <= payment.total_amount`, raising `422` if unpaid or out of range).
     - If `p_refund_amount > 0`: inserts into `public.refunds` with deterministic key `{payment_id}:refund` (`ON CONFLICT (idempotency_key) DO NOTHING`), sets `dispute.status = 'resolved'`, `resolved_by = app_user_id()`, `resolved_at = now()`, `resolution = clean_resolution`.
     - Transitions `public.jobs` `'disputed' -> 'closed'` via `public.transition_job(...)` (Transition 32, setting `channel_closed_at`).
   - `public.file_incident(p_incident_type public.incident_type, p_job_id uuid DEFAULT NULL, p_description text DEFAULT NULL, p_lng double precision DEFAULT NULL, p_lat double precision DEFAULT NULL)`:
     - Allows any authenticated role (`customer`, `worker`, `society_admin`, `super_admin`), checks `job_id` participation if provided (`customer_id`, `worker_id`, rework worker, or society admin drive/society member/ops), stores optional `ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography`, inserts `incidents` (`status = 'open'`), and returns `incident_id`.
   - *(Subject to Q2 approval)* `public.update_incident_status(p_incident_id uuid, p_status public.incident_status)` — `super_admin` only (`42501`), moves `open -> investigating | resolved` (or `investigating -> resolved`) setting `resolved_at`.

### B. Backend Handlers & Routes (`export const runtime = "nodejs"`)
Reusing `resolveServerActor`, `defaultSessionVerifier`, `withActor`, `parseParams`, `parseStrictJsonBody`, `apiErrorResponse`, `verifyUploadedObject`, `CANONICAL_OBJECT_KEY_REGEX`, `refundIdempotencyKey` (`lib/money.ts`):
- **Party Endpoints:**
  - `lib/api/handlers/disputes.ts` -> `app/api/jobs/[id]/disputes/route.ts` (`POST`)
    - Validates `evidence_paths` (`dispute_evidence` + `job_id`) and executes `verifyUploadedObject()` against R2 **BEFORE opening any DB transaction**.
  - `lib/api/handlers/incidents.ts` -> `app/api/incidents/route.ts` (`POST`)
- **Ops Endpoints (`super_admin` strictly enforced in handler AND SQL):**
  - `lib/api/handlers/ops.ts`:
    - `app/api/ops/claims/route.ts` (`GET`, optional `?status=`)
    - `app/api/ops/claims/[id]/decision/route.ts` (`POST`)
    - `app/api/ops/claims/[id]/assign-rework/route.ts` (`POST`)
    - `app/api/ops/claims/[id]/complete-rework/route.ts` (`POST`, pending Q2)
    - `app/api/ops/disputes/route.ts` (`GET`, optional `?status=`)
    - `app/api/ops/disputes/[id]/resolve/route.ts` (`POST`)
    - `app/api/ops/incidents/route.ts` (`GET`, optional `?status=`)
    - `app/api/ops/incidents/[id]/resolve/route.ts` (`POST`, pending Q2)
- `lib/api/errors.ts`: map `already_decided` / `already_resolved` -> `409 conflict`, `worker_not_eligible` / `refund_not_allowed` / `invalid_rework_cost` -> `422 rule_violation`, `(claim|dispute|incident|worker) not found` -> `404 not_found`.

### C. UI Pages & Components (100% `DESIGN.md` tokens)
- `app/ops/page.tsx`: SSR (`getServerComponentActor()`), gates strictly on `actor.role === "super_admin"` (`403`/Access restricted card otherwise).
- `components/ops/OpsConsole.tsx`:
  - Responsive layout up to `1440px` (`DESIGN.md` allows `1440px` for ops tables: real `<table>` from `md` and stacked labeled cards below `md`!).
  - Tabs/sections for **Claims**, **Disputes**, and **Incidents**, with signed R2 photo previews via `POST /api/files/sign-read`, claim Approve/Reject buttons, eligible worker dropdown + Assign Rework, Confirm Rework Complete (pending Q2), Dispute resolution form (`resolution` + optional `refund_amount`), and Incident status action (pending Q2).
- *(Subject to Q6)* **Customer/Worker Job Action Triggers:**
  - Warranty Claim sheet + Open Dispute sheet + floating accessible `sos-button` (`56px`, `bg-danger text-on-danger`, `rounded-full`) on `components/jobs/JobTracker.tsx` and `components/worker/WorkerJobExecution.tsx` calling `/api/jobs/[id]/warranty-claims`, `/api/jobs/[id]/disputes`, and `/api/incidents`.

---

## 2. Security, Lock Ordering & Money Invariants

- **Strict Role Isolation:** Every `/api/ops/**` route rejects non-`super_admin` callers with `403 forbidden` before querying DB, AND every ops SQL function rejects non-`super_admin` callers (`42501`). Ops reads use `withActor(actor, ...)` (so RLS ops policies enforce `super_admin` as well). Non-ops roles never receive `users.phone`, `arrival_otp_hash`, `kyc_provider_ref`, or `provider_fund_account_id`.
- **Deadlock-Free Lock Order:** Always `SELECT ... FROM public.jobs WHERE id = ... FOR UPDATE` **before** locking `warranty_claims`, `warranty_holds`, `disputes`, `payments`, `payouts`, or `refunds`.
- **Pre-Tx R2 Verification:** All `evidence_paths` on `POST /api/jobs/[id]/disputes` are format-checked (`CANONICAL_OBJECT_KEY_REGEX`, `purpose === "dispute_evidence"`, matching `job_id`) and verified via `verifyUploadedObject()` against R2 before `withActor()` opens a DB transaction.
- **Integer-Paisa Money Safety:** Any rupees input (`rework_cost?` / `refund_amount?`) is converted/validated server-side with `rupeesToPaise()`, capped/verified in Postgres `numeric(10,2)` constraints, and routed exclusively through `public.enqueue_payout()` and `refundIdempotencyKey` (`{payment_id}:refund`). Zero amount parameters exist on `decide_warranty_claim` or `assign_rework`.

---

## 3. UI & Accessibility Rules

- 100% `DESIGN.md` tokens (zero raw hex/px colors or non-token spacing; passes `guard-hardcoded.mjs`).
- Ops data renders as stacked labeled cards below `md` (`320px`, `360px`, `390px`) and real accessible `<table>` from `md` (`768px`, `1024px`, `1440px`) with zero horizontal overflow.
- All buttons/inputs `>= 48px` (`min-h-tap-min`) with `gap-sm` (`8px`), lazy R2 evidence previews with explicit `width`/`height`, and `0` serious/critical WCAG 2.2 AA violations via `@axe-core/playwright` at `360px` and `1280px`.

---

## 4. Verification Plan

1. **SQL Tests (`db/tests/018_disputes_incidents_ops.sql`):**
   - Non-`super_admin` (`customer`, `worker`, `society_admin`, unset actor) denied `42501` across all ops functions & `/ops` queues.
   - `decide_warranty_claim` (`reject` releases hold -> `warranty_hold_release` payout + `closed` + `channel_closed_at`; `approve` moves claim `approved`; second call -> `already_decided`).
   - `assign_rework` (`verified` skilled worker -> `rework_in_progress` + `forfeited_for_rework`; unqualified/unverified worker -> `worker_not_eligible`).
   - `complete_warranty_rework` (exact hold cost, `topup > 0`, and `O-07` behavior; `{claim_id}:rework_worker` payout idempotent).
   - `open_job_dispute` (`in_progress`, `payment_failed`, `rework_in_progress` including rework worker; disallowed state rejected) + `resolve_dispute` (with & without `refund_amount`, deterministic `{payment_id}:refund`, double resolve -> `already_resolved`).
   - `file_incident` across roles + job link ownership check.
2. **Offline Unit Tests (`tests/unit/ops-disputes.test.ts`):**
   - Zod schemas (`decision`, `worker_id`, `rework_cost`, `resolution`, `refund_amount`, `evidence_paths`, `incident_type`, coordinates).
   - `401` unauthenticated & `403` non-`super_admin` fail-closed across all `/api/ops/**` production exports, pre-tx R2 `HEAD` failure before `withActor`, error mappings (`409` / `422` / `404`).
3. **Live Postgres Integration Tests (`tests/integration/ops-disputes.test.ts`):**
   - `Promise.all` concurrent `decide_warranty_claim` (1x `200`, 1x `409`), `Promise.all` concurrent `resolve_dispute` (1x `200`, 1x `409`), claim reject -> payout release, claim approve -> rework assign -> rework complete, dispute open with R2 `HEAD` check -> resolve with deterministic refund, cross-role `403` isolation, and anti-leakage checks.
4. **End-to-End Playwright (`tests/e2e/ops.spec.ts` + full `npm run e2e` twice cleanly):**
   - Unauthenticated & non-ops `/ops` access denied (`Sign in required` / `Access restricted`).
   - Ops logs into `/ops`, reviews claim & signed R2 photo, rejects claim 1 (releases hold + closes job), approves claim 2 + assigns rework + confirms rework, resolves dispute with refund, inspects incident, passes axe WCAG 2.2 AA at `360px` & `1280px` and `320px`–`1440px` responsive card/table checks, repeated cleanly twice in a row.

---

## 5. Questions Requiring Your Decision Before Coding

1. **Open Decision `O-07` (Leftover Hold When `rework_cost < hold.amount`, and Where `rework_cost` Is Provided):**
   - `docs/DECISIONS.md` (`O-07`) and `docs/MONEY_FLOW.md` line 35 leave unassigned where `hold.amount - rework_cost` goes if rework costs less than the forfeited warranty hold.
   - **Option A (Resolve `O-07` -> Retained by Platform):** Allow optional `rework_cost` (rupees, default `hold.amount`). Any `rework_cost > hold.amount` sets `platform_topup = rework_cost - hold.amount`; any `rework_cost < hold.amount` leaves the remainder retained by the Giggs platform (`platform_topup = 0`, no refund payout to original worker). Record `O-07` resolved in `docs/DECISIONS.md`.
   - **Option B (Resolve `O-07` -> Released to Original Worker):** Same, except any unused `hold.amount - rework_cost` enqueues a `warranty_hold_release` payout (`hold.amount - rework_cost`) to the original worker. Record `O-07` resolved in `docs/DECISIONS.md`.
   - **Option C (Keep `O-07` Open -> Enforce `rework_cost >= hold.amount`):** Default `rework_cost = hold.amount` when omitted, and reject `rework_cost < hold.amount` with `422 rule_violation` until `O-07` is decided later.
   - Which option (**A**, **B**, or **C**) should T17 implement, and should optional `rework_cost` be passed on `complete-rework` (Q2) or on `assign-rework`?

2. **Contract Additions for Transition 30 (`rework_in_progress -> closed`) & Incident Resolution:**
   - `docs/STATE_MACHINE.md` Transition 30 (`ops` confirms rework -> `rework_worker` payout + `closed`) and `docs/SECURITY.md` (`incidents`: `O = RU`) have no listed endpoint in `docs/API_CONTRACTS.md` yet.
   - Do you approve adding `POST /api/ops/claims/[id]/complete-rework` (`super_admin`, optional `rework_cost?`) and `POST /api/ops/incidents/[id]/resolve` (`super_admin`, `{ status: "investigating" | "resolved" }`) to `docs/API_CONTRACTS.md` and `docs/ARCHITECTURE.md` (`public.complete_warranty_rework`, `public.update_incident_status`, `public.decide_warranty_claim`, `public.open_job_dispute`, `public.resolve_dispute`, `public.file_incident`)?

3. **Worker Rework Assignment Eligibility (`POST /api/ops/claims/[id]/assign-rework`):**
   - Since `docs/DECISIONS.md` (`P-09`) says warranty rework is assigned manually by ops, should `assign_rework()` require `worker_profiles.kyc_status = 'verified'` + matching `worker_skills.skill_id = services.skill_id` with `skill_level >= services.required_level` (allowing either a different eligible worker OR the original worker, without blocking on live `is_available = true`), and may `GET /api/ops/claims` / `/ops` SSR include matching verified worker options for the Ops assignment selector?

4. **Open Decision `O-10` (SOS Delivery Path):**
   - Confirm: In T17, `POST /api/incidents` (`Role: any`, including `incident_type: "sos" | "safety" | "misconduct" | "fraud"`) saves the incident row with optional `job_id`, `description`, and PostGIS `location`, surfacing immediately in `GET /api/ops/incidents` & `/ops`, while external SMS/call/push SOS alerting remains deferred under `O-10`.

5. **Dispute Refund Semantics (`POST /api/ops/disputes/[id]/resolve`):**
   - Confirm: Optional `refund_amount?` (rupees, converted to paise on server) must be `> 0` and `<= paid_payment.total_amount` (`422` if no `'paid'` payment exists on the job), creates a `'queued'` row in `public.refunds` with deterministic key `{payment_id}:refund`, and transitions `disputed -> closed` (leaving gateway refund API dispatch + webhook -> `payments.status = 'refunded'` in `MONEY_FLOW.md` for gateway webhook integration unless you want `createRefund()` on `PaymentGateway` wired in T17 now).

6. **Job Screen UI Triggers vs. `/ops`-Only UI:**
   - **Option A:** Build `/ops` Console UI (`app/ops/page.tsx`) **plus** Customer/Worker triggers (`Report / SOS` `sos-button`, `Open Dispute` sheet with `dispute_evidence` photo upload, and Customer `File Warranty Claim` sheet) on `/jobs/[id]` and `/worker/jobs/[id]`.
   - **Option B:** Build `/ops` Console UI (`app/ops/page.tsx`) only, keeping `/jobs/[id]` and `/worker/jobs/[id]` unchanged (filing via API/SQL in tests).
   - Which option (**A** or **B**) do you want for T17 UI?
