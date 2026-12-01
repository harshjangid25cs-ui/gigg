# Plan: T16 — Ratings, Rating Triggers & (Optional Pending Confirmation) In-Job Messaging

- **Task ID:** `T16`
- **Status:** Draft — awaiting explicit approval (`APPROVED T16 PLAN`) and answers to Q1–Q5 before writing any SQL, API, or UI code.
- **Docs Read:**
  - `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T16), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`
  - `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`
- **Key Observation Before Starting:**
  - In `docs/TASKS.md`, **T16** is explicitly scoped to: *"Ratings and rating triggers | One rating per job; average and count update in the same transaction"*.
  - Meanwhile, **in-job messaging** (`GET /jobs/{id}/messages`, `POST /jobs/{id}/messages`, `/messages` navigation item already present in `components/shell/AppShell.tsx`, and `message_attachment` upload/sign-read logic already wired in `lib/api/handlers/uploads.ts` & `lib/api/handlers/files.ts`) is defined in `docs/API_CONTRACTS.md` and `docs/SECURITY.md` but is **not assigned to any numbered task (`T00`–`T20`) in `docs/TASKS.md`**.
  - Because `T16` could be strictly Ratings-only (per `docs/TASKS.md`) OR Ratings + In-Job Messaging (Option B below), this plan details **both deliverables cleanly** and highlights the exact decision + existing schema/RLS gaps in **Section 5 (Questions)** before any code is written.

---

## 1. Exact Scope (T16 Deliverables & Existing Asset Reuse)

### Part A — Core T16: Ratings & Rating Triggers (`docs/TASKS.md` T16 & `docs/API_CONTRACTS.md`)

1. **Database Migration (`db/migrations/202612010016_ratings.sql` — or `202612010016_ratings_and_messages.sql` if Option B)**
   - **Existing schema/RLS already present (`202611300002`, `202611300004`):**
     - `public.ratings (id uuid PK, job_id uuid UNIQUE NOT NULL REFERENCES jobs(id), score int NOT NULL CHECK (score BETWEEN 1 AND 5), comment text, created_at timestamptz NOT NULL DEFAULT now())`.
     - `GRANT SELECT ON public.ratings TO giggs_app` (no direct `INSERT`/`UPDATE`/`DELETE` grant per `docs/SECURITY.md`: *"I once via function; R own"*).
     - RLS policies `ratings_select_party` and `ratings_select_ops` already exist and remain untouched.
     - `public.worker_profiles` already holds `avg_rating numeric(3,2) NOT NULL DEFAULT 0` and `rating_count int NOT NULL DEFAULT 0`.
   - **New SQL objects for Ratings:**
     - `public.update_worker_rating_on_insert()` trigger function + `AFTER INSERT ON public.ratings FOR EACH ROW` trigger `trg_ratings_update_worker_profile`:
       - Looks up `worker_id` from `public.jobs WHERE id = NEW.job_id`.
       - Locks `public.worker_profiles WHERE user_id = v_worker_id FOR UPDATE`.
       - Recomputes exact `rating_count = COUNT(*)::int` and `avg_rating = COALESCE(ROUND(AVG(r.score)::numeric, 2), 0.00)` from `public.ratings r JOIN public.jobs j ON j.id = r.job_id WHERE j.worker_id = v_worker_id` inside the same transaction (eliminates incremental `numeric(3,2)` rounding drift).
     - `public.submit_rating(p_job_id uuid, p_score int, p_comment text DEFAULT NULL)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`):
       - Enforces `app_role() = 'customer'` & non-null `app_user_id()` (`42501`).
       - Locks `public.jobs WHERE id = p_job_id FOR UPDATE` first (`404 job not found` if missing).
       - Verifies `v_job.customer_id = v_actor_id` (`42501` if not caller's job).
       - Validates `p_score BETWEEN 1 AND 5` (`400 validation_failed` if invalid).
       - Validates `v_job.status IN ('paid_initial', 'closed') AND v_job.worker_id IS NOT NULL` (and `EXISTS (SELECT 1 FROM public.payments WHERE job_id = p_job_id AND status = 'paid')` per Q3) — else raises `P0001` (`422 job_not_payable_complete`).
       - Checks `EXISTS (SELECT 1 FROM public.ratings WHERE job_id = p_job_id)` -> raises `P0001` (`409 already_rated`) before insert, backed by `UNIQUE (job_id)` (`23505`).
       - Locks `public.worker_profiles WHERE user_id = v_job.worker_id FOR UPDATE` (`jobs` -> `worker_profiles` deterministic lock order prevents deadlocks across concurrent jobs for the same worker).
       - Inserts into `public.ratings` (firing `trg_ratings_update_worker_profile` atomically in the same transaction) and returns the inserted `public.ratings` row.
   - **Types Regeneration:** Run `npm run db:reset` + `npm run db:types` so `types/database.ts` stays synchronized cleanly.

2. **Backend Handler & API Route (`POST /api/jobs/[id]/ratings`)**
   - `lib/api/handlers/ratings.ts`: `createSubmitRatingHandler(deps = {})` + strict Zod schema `submitRatingBodySchema` (`score`: int `1..5`, optional trimmed `comment?: string` `min(1).max(1000)`).
   - `app/api/jobs/[id]/ratings/route.ts`: `export const runtime = "nodejs"`, delegates to `createSubmitRatingHandler()`. Returns `201 { rating_id, job_id, score, comment, created_at }` with `Cache-Control: no-store`.
   - `lib/api/errors.ts`: map `already_rated` -> `409 conflict` and `job_not_payable_complete` -> `422 rule_violation`.
   - `lib/api/handlers/jobs.ts`: include read-only `rating?: { id, score, comment, created_at } | null` on `SafeJobDto` returned by `fetchSafeJobForActor` (using existing `ratings_select_party` RLS).

3. **UI Components (Customer Rating Surface on `/jobs/[id]`)**
   - Extend `components/jobs/JobTracker.tsx` with a `Rate Worker` card when `isCustomer && (job.status === "paid_initial" || job.status === "closed") && !job.rating` (accessible 1–5 star/score radio buttons with `>= 48px` tap targets, labeled optional comment textarea, submit loading state, inline error banner), switching cleanly to a read-only submitted rating card once `job.rating` is present.

---

### Part B — If Option B Is Approved: In-Job Messaging (`job_messages` & `/messages`)

1. **Database Additions in Migration `016`**
   - **Composite Cursor Index (missing in `0002`):**
     - `CREATE INDEX idx_job_messages_job_created_id ON public.job_messages (job_id, created_at, id);`
   - **Non-empty Content Guard on `public.job_messages`:**
     - Add `CHECK (NULLIF(pg_catalog.btrim(body), '') IS NOT NULL OR attachment_path IS NOT NULL)` (and canonical key regex check when `attachment_path IS NOT NULL`).
   - **Fix Existing Rework-Worker RLS Gap on `public.job_messages` (discovered in `202611300004`):**
     - Update `job_messages_select_party` and `job_messages_insert_party_open` so that besides `j.customer_id = app_user_id()` and `j.worker_id = app_user_id()`, a `worker` who is `wc.rework_worker_id = app_user_id()` on `public.warranty_claims wc` (`wc.job_id = j.id` for `SELECT`; `wc.status = 'approved'` & `j.status = 'rework_in_progress'` for `INSERT`) is authorized, while `society_admin` remains strictly denied (`403`)!
     - Rework workers still rely on existing `job_messages_select_party` RLS (`WITH CHECK (channel_closed_at IS NULL)` stays intact so `db/tests/005_rls_matrix.sql` continues passing identically).
   - **Add `public.post_job_message(p_job_id uuid, p_body text DEFAULT NULL, p_attachment_path text DEFAULT NULL)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`):**
     - Locks `public.jobs WHERE id = p_job_id FOR UPDATE` (`404` if missing).
     - Verifies caller is `customer` (`customer_id`), original `worker` (`worker_id`), or assigned rework `worker` (`warranty_claims.rework_worker_id`); rejects `society_admin`, `super_admin`, or non-party callers with `42501` (`403 forbidden`).
     - Enforces `v_job.channel_closed_at IS NULL` AND non-terminal status (`v_job.status NOT IN ('closed', 'expired', 'cancelled_by_customer', 'cancelled_by_worker')`, and `status <> 'open'` for worker) — raising `P0001` (`channel_closed`) mapped to **`422 rule_violation`** per `docs/API_CONTRACTS.md` (instead of raw RLS `42501` / `403`).
     - Validates non-empty message (`body` or `attachment_path`) + `attachment_path` prefix (`jobs/{job_id}/message_attachment/{uuid}.{ext}`), inserts into `public.job_messages`, and returns the inserted row.

2. **Backend Handlers & Routes (`GET /api/jobs/[id]/messages`, `POST /api/jobs/[id]/messages`)**
   - `lib/api/handlers/messages.ts`:
     - `createListJobMessagesHandler(deps = {})` (`GET /api/jobs/[id]/messages`):
       - Supports optional query cursor `after_created_at` (ISO datetime) + `after_id` (UUID) paired strictly together (`400 validation_failed` if only one is supplied), plus optional bounded `limit` (default 50, max 100), ordering deterministically `ORDER BY jm.created_at ASC, jm.id ASC` with `(jm.created_at, jm.id) > ($afterCreatedAt, $afterId)`.
       - Authorizes customer, assigned worker, rework worker (`warranty_claims`), or `super_admin`; explicitly denies `society_admin` and non-party callers (`403 forbidden`).
       - Joins `public.public_profiles` (never `users` / `phone` / `arrival_otp_hash` / `kyc_provider_ref` / `provider_fund_account_id`) for `sender_name`.
       - Returns `200 { job_id, box_code, channel_closed_at, messages: [...], next_cursor }` with `Cache-Control: no-store`.
     - `createPostJobMessageHandler(deps = {})` (`POST /api/jobs/[id]/messages`):
       - Validates strict body `{ body?: string, attachment_key?: string }` (at least one present).
       - Maps `attachment_key` -> `job_messages.attachment_path`, validates `CANONICAL_OBJECT_KEY_REGEX`, and runs `verifyUploadedObject({ objectKey, expectedJobId: jobId, expectedPurpose: "message_attachment", storage })` **BEFORE opening any DB transaction**.
       - Executes `SELECT * FROM public.post_job_message(...)` inside `withActor()` and returns `201` with sender profile & cursor fields (`Cache-Control: no-store`).
     - `fetchMessagesInboxForActor(trx, actor)`: lists the caller's jobs eligible for messaging (`customer`, `worker`, including approved rework jobs via `warranty_claims`) with service name, counterparty name via `public.public_profiles`, `status`, `channel_closed_at`, and latest message preview for `/messages`.
   - Routes (`export const runtime = "nodejs"`):
     - `app/api/jobs/[id]/messages/route.ts` (`GET`, `POST`)
   - Reuse existing T07 endpoints & helpers directly without duplication:
     - `POST /api/uploads/presign` (already supports `purpose: "message_attachment"` for customer, assigned worker, and rework worker when `channelClosedAt === null`)
     - `POST /api/files/sign-read` (already supports reading `job_messages.attachment_path` — and benefits immediately from the `job_messages_select_party` rework-worker RLS fix!)
     - `uploadPresignedPhoto()` helper (`lib/upload-client.ts`) and `POLL_INTERVAL_MS` (`3000` from `lib/config.ts`).

3. **UI Components (`/messages` & Job Thread Integration)**
   - `app/messages/page.tsx`: Server Component using `getServerComponentActor()`, rendering sign-in / role-restricted cards when unauthenticated or non-party, or `<MessagesWorkspace />` when `customer` or `worker`.
   - `components/messages/JobMessageThread.tsx`: Reusable client chat panel polling `GET /api/jobs/[id]/messages` incrementally using `(after_created_at, after_id)` every `POLL_INTERVAL_MS = 3000` with `AbortController` + `document.visibilityState` pause, supporting text send, `message_attachment` image upload via `/api/uploads/presign`, signed preview via `/api/files/sign-read`, and a read-only closed banner when `channel_closed_at !== null` or job is terminal (`disables composer cleanly`).
   - `components/messages/MessagesWorkspace.tsx`: Mobile-first job thread selector + active `<JobMessageThread />` at `/messages`, paired with direct thread links/panel from `/jobs/[id]` (`JobTracker.tsx`) and `/worker/jobs/[id]` (`WorkerJobExecution.tsx`).

---

## 2. Backend, Security & Domain Invariants

- **Runtime & Auth:** Every route handler declares `export const runtime = "nodejs"`, awaits Next.js 16 `params`, validates JSON & query inputs with `z.strictObject` / strict Zod 4 schemas, resolves actor via `resolveServerActor(verifier, request)` (`defaultSessionVerifier`), runs all DB calls inside `withActor()`, and emits `Cache-Control: no-store` on dynamic responses.
- **SQL Function Hardening:** All new `SECURITY DEFINER` SQL functions use `SET search_path = public, pg_temp`, are owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`, and enforce explicit role/ownership checks (`42501`).
- **Ratings Concurrency & Math:**
  - `submit_rating()` locks `public.jobs FOR UPDATE` first, then `public.worker_profiles FOR UPDATE` (`jobs -> worker_profiles` order) so concurrent ratings for different jobs of the same worker never deadlock.
  - `trg_ratings_update_worker_profile` (`AFTER INSERT ON public.ratings`) runs in the same transaction, maintaining exact `avg_rating` (`numeric(3,2)`) and `rating_count`.
  - Uniqueness enforced both in guard (`409 already_rated`) and `UNIQUE (job_id)` constraint (`23505 -> 409 conflict`).
- **Messaging Concurrency, Cursor & Privacy (if Option B):**
  - `verifyUploadedObject()` runs strictly before opening any Postgres transaction (`HEAD` check on `purpose === "message_attachment"` + `job_id`).
  - Incremental polling uses compound `(created_at, id) > ($1, $2)` with `idx_job_messages_job_created_id` so concurrent messages at identical timestamps are never skipped or duplicated.
  - Read-only history remains accessible to customer, assigned worker, and rework worker after `channel_closed_at`, while writes reject with `422 rule_violation` (`channel_closed`) and `society_admin` is denied `403`.
  - Only `public.public_profiles` (`id`, `full_name`) is joined for sender display names — zero leakage of `users.phone`, `arrival_otp_hash`, `kyc_provider_ref`, or `provider_fund_account_id`.

---

## 3. UI & Accessibility Rules

- 100% `DESIGN.md` tokens (`bg-surface`, `bg-neutral`, `text-primary`, `text-secondary`, `bg-tertiary`, `text-on-tertiary`, `border-border`, `rounded-lg`, `p-md`, `gap-sm`, `min-h-tap-min`, etc.) — zero hardcoded hex colors, px values, or raw Tailwind palette classes (`guard-hardcoded.mjs` must pass).
- Touch targets `>= 48px` (`min-h-tap-min`, never `< 44px`) with `>= 8px` spacing (`gap-sm`), single column responsive layout `320px`–`1440px` without horizontal overflow.
- Live message/status polling uses `POLL_INTERVAL_MS = 3000` with `AbortController` cleanup and `document.visibilityState === "hidden"` pause.
- Zero serious/critical WCAG 2.2 AA violations under `@axe-core/playwright` at `360px` and `1280px`.

---

## 4. Verification Plan

1. **SQL Tests (`db/tests/017_ratings.sql` / `017_ratings_and_messages.sql`):**
   - Happy path rating in `paid_initial` and `closed`, verifying `worker_profiles.avg_rating` and `rating_count` update in the exact same transaction.
   - Exact rounding multi-rating precision test (`e.g. 5, 4, 4 -> avg 4.33, count 3`).
   - Duplicate rating rejection (`409` / `P0001 already_rated`), wrong-role (`worker`, `society_admin`, `super_admin`, unset actor `42501`), non-owner customer (`42501`), and invalid job statuses (`open`, `in_progress`, `work_completed`, `cancelled_by_customer`, `rework_in_progress`).
   - (If Option B:) `post_job_message` happy path for customer, assigned worker, and rework worker; identical-timestamp `(created_at, id)` cursor continuity; `channel_closed_at IS NOT NULL` / terminal status write rejection (`P0001 channel_closed`) while read-only SELECT remains allowed; `society_admin` denied (`42501`); rework worker `job_messages` RLS allow + unrelated worker deny.
2. **Offline Unit Tests (`tests/unit/`):**
   - Schema validation (`score` bounds `0`/`6`/float rejected, empty message without attachment rejected, mismatched `attachment_key` job/purpose rejected, strict unknown field rejection).
   - Route handler fail-closed auth (`401`/`403`), cursor query validation (`after_created_at` without `after_id` rejected `400`), pre-tx R2 `HEAD` verification failure before `withActor`, error mappings (`already_rated -> 409`, `job_not_payable_complete -> 422`, `channel_closed -> 422`).
3. **Live Postgres Integration Tests (`tests/integration/`):**
   - `giggs_app_local` pool + `assertLocalDbUrl`:
     - End-to-end `POST /api/jobs/[id]/ratings` happy path -> `worker_profiles.avg_rating` & `rating_count` updated atomically + `GET /api/jobs/[id]` exposes submitted `rating`, plus `401`, `403` (worker/other customer), `404`, `409` duplicate rating, `422` non-payable status, and concurrent double-rating race (`Promise.allSettled` -> strictly 1 `201` and 1 `409`).
     - (If Option B:) `GET`/`POST /api/jobs/[id]/messages` covering customer, assigned worker, rework worker, compound `(created_at, id)` pagination with equal timestamps, `attachment_key` with real R2 stub `HEAD` check, closed-channel `422` write rejection + read-only history preserved, `society_admin` `403` denial, and anti-leakage assertions ensuring zero `phone`/`arrival_otp_hash`/`kyc_provider_ref`/`provider_fund_account_id` appear in responses.
4. **End-to-End Playwright (`tests/e2e/`):**
   - Verify `npm run check`, `npm run db:reset`, `npm run db:types`, `npm run db:test`, and `npm run e2e` **twice in a row cleanly** with axe WCAG 2.2 AA (`360px` & `1280px`) and `320px`–`1440px` responsive overflow checks.

---

## 5. Questions Requiring Your Decision Before Coding

1. **T16 Scope Boundary (`docs/TASKS.md` vs. `job_messages` / `/messages`):**
   - `docs/TASKS.md` defines **T16** strictly as *"Ratings and rating triggers | One rating per job; average and count update in the same transaction"*, whereas `job_messages` (`GET`/`POST /jobs/{id}/messages` and `/messages`) is contracted in `docs/API_CONTRACTS.md` and linked in `AppShell.tsx` without a dedicated row in `docs/TASKS.md`.
   - **Option A:** Implement **Ratings & rating triggers ONLY** (`POST /api/jobs/[id]/ratings`, trigger + `submit_rating()`, Rating UI in `/jobs/[id]`), keeping T16 strictly aligned to `docs/TASKS.md`.
   - **Option B (Recommended if closing remaining customer/worker UX before T17 ops):** Implement **BOTH** Ratings (`T16`) AND In-Job Messaging (`GET`/`POST /api/jobs/[id]/messages`, `post_job_message()`, `idx_job_messages_job_created_id`, rework-worker RLS fix, and `/messages` UI + job thread embed) in T16, and update `docs/TASKS.md` / `docs/ARCHITECTURE.md` cleanly.
   - Which option should T16 implement (**Option A** or **Option B**)?

2. **New SQL Function Names (`docs/ARCHITECTURE.md`):**
   - `docs/ARCHITECTURE.md` notes function names are fixed and lists none for ratings or messages yet.
   - Do you approve adding and documenting `public.submit_rating(p_job_id uuid, p_score int, p_comment text DEFAULT NULL)` and `public.update_worker_rating_on_insert()` (plus `public.post_job_message(p_job_id uuid, p_body text DEFAULT NULL, p_attachment_path text DEFAULT NULL)` if **Option B** is chosen) in `docs/ARCHITECTURE.md`?

3. **Rating Payable-Complete Guard (`docs/STATE_MACHINE.md` vs. `docs/API_CONTRACTS.md`):**
   - `docs/STATE_MACHINE.md` allows rating only when `status IN ('paid_initial', 'closed')`, and `docs/API_CONTRACTS.md` specifies `422 job not payable-complete`.
   - Should `submit_rating()` require **both** `status IN ('paid_initial', 'closed')` AND an existing `'paid'` row in `public.payments` (`EXISTS (SELECT 1 FROM public.payments WHERE job_id = p_job_id AND status = 'paid')`) so a job closed without payment (e.g., cancelled or unpaid dispute resolution) cannot be rated?

4. **`POST /api/jobs/[id]/ratings` Success Response Payload:**
   - `docs/API_CONTRACTS.md` specifies `201` without naming response fields. Is `201 { rating_id, job_id, score, comment, created_at }` acceptable?

5. **(Applicable only if Option B is chosen) `channel_closed_at` & Terminal-Status Message Writes:**
   - Currently `transition_job()` sets `channel_closed_at` only on transitions into `'closed'` (not `'expired'`, `'cancelled_by_customer'`, or `'cancelled_by_worker'`). Meanwhile `uploads.ts` already blocks `message_attachment` on all terminal statuses.
   - Should `post_job_message()` reject writes with `422 rule_violation` (`channel_closed`) whenever `channel_closed_at IS NOT NULL OR status IN ('closed', 'expired', 'cancelled_by_customer', 'cancelled_by_worker')` (and should `transition_job()` also stamp `channel_closed_at` on `'expired'` / `'cancelled_by_*'`)?
