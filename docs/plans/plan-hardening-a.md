# Implementation Plan: `hardening-pass-a` (Release Blockers)

**Task ID:** `hardening-pass-a`  
**Scope:** Strictly the four Pass A release blockers (Pass B will handle CSP/rate-limiting, `wa-worker` least-privilege DB role, `ARRIVAL_OTP_SECRET` decoupling, session role revocation, and Razorpay `checkout.js` separately).  
**Status:** Pending user approval (`APPROVED HARDENING PASS A`)

---

## 0. Docs & Code Read Before Planning

- **Specs:** `AGENTS.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/STATE_MACHINE.md`, `docs/API_CONTRACTS.md`
- **Migrations & SQL:** `db/migrations/202611300004_rls_policies_and_views.sql` (`jobs_select_worker`), `db/migrations/202612010007_polling_views.sql` (`assigned_worker_profiles`), `db/migrations/202612010012_payments_and_webhooks.sql` (`apply_payment_success`), `db/migrations/202612010013_payouts.sql` (`claim_queued_payouts`), `db/migrations/202612010014_warranty_holds_and_claims.sql` (`file_warranty_claim`), `db/migrations/202612010017_disputes_incidents_ops.sql` (`assign_warranty_rework`, `complete_warranty_rework`), `db/migrations/202612010018_whatsapp_otp_auth.sql`, `db/migrations/202612070021_direct_upi_gateway.sql`
- **Handlers, Libs & UI:** `lib/auth/otp-provider.ts`, `lib/api/handlers/auth.ts`, `lib/api/handlers/jobs.ts`, `lib/api/handlers/uploads.ts`, `lib/api/handlers/ops.ts`, `lib/api/handlers/messages.ts`, `lib/api/handlers/payments.ts`, `lib/api/handlers/admin.ts`, `lib/platform-settings.ts`, `lib/platform-settings-types.ts`, `components/worker/WorkerDashboard.tsx`, `components/worker/WorkerJobExecution.tsx`, `components/admin/AdminUpiPanel.tsx`, `components/jobs/JobPaymentPanel.tsx`
- **Existing Tests Impacted:** `tests/unit/t18-otp-auth.test.ts`, `tests/unit/upi.test.ts`, `tests/integration/upi-api.test.ts`, `tests/e2e/direct-upi.spec.ts`, `db/tests/022_direct_upi_gateway.sql`

---

## 1. [CRITICAL] Direct UPI Fail-Closed Settlement

### 1.1 New SQL Migration: `db/migrations/202612100022_hardening_upi_and_rework_rls.sql`
All new/updated functions will follow repo rules: `SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, and strict lock ordering (`public.jobs` `FOR UPDATE` before `payments`, `warranty_holds`, `warranty_claims`, `payouts`).

1. **Disable `upi_auto_confirm` at schema & data level:**
   - `ALTER TABLE public.platform_settings ALTER COLUMN upi_auto_confirm SET DEFAULT false;`
   - `UPDATE public.platform_settings SET upi_auto_confirm = false WHERE upi_auto_confirm IS DISTINCT FROM false;`
   - Update `public.admin_update_platform_settings(jsonb)` (and `createUpdatePlatformSettingsHandler` in `lib/api/handlers/admin.ts`) so attempting to set `upi_auto_confirm = true` is rejected with `422 rule_violation` (`Direct UPI self-confirmation is permanently disabled; admin or bank verification is required`).

2. **Extract private settlement helper `_internal_apply_payment_success()` (no GUC mutation hacks):**
   - Create `public._internal_apply_payment_success(p_payment_id uuid, p_gateway_txn_id text, p_warranty_hours int, p_gateway_order_id text)`:
     - Owned by `giggs_owner`, `SECURITY DEFINER`, `SET search_path = public, pg_temp`.
     - `REVOKE ALL ON FUNCTION public._internal_apply_payment_success(...) FROM PUBLIC, giggs_app;` (**NOT** granted to `giggs_app`).
     - Performs the atomic settlement (`jobs -> payments` lock order, idempotency checks, `payments.status = 'paid'`, `warranty_holds` insert, `payouts` enqueue, and job transition `work_completed -> paid_initial` directly or via internal status update + transition check without toggling `app.user_id`/`app.role`).
     - Enforces fail-closed Direct UPI guard inside `_internal_apply_payment_success()`:
       `IF v_payment.payment_method = 'direct_upi_utr' AND v_payment.upi_verification_status IS DISTINCT FROM 'verified' THEN RAISE EXCEPTION 'rule_violation: Direct UPI payment % must be verified before settlement', v_payment.id USING ERRCODE = 'P0001'; END IF;`
     - Wait: since `transition_job()` enforces role `IS NULL` for `work_completed -> paid_initial`, `_internal_apply_payment_success()` can update `jobs.status = 'paid_initial'`, `warranty_expires_at`, and `job_events`? Better: per `AGENTS.md` Hard Rule #2 ("Never write `UPDATE jobs SET status` anywhere else — only `transition_job()`"), `_internal_apply_payment_success()` can pass a transaction-local `app.internal_settlement = 'true'` or `transition_job()` can accept `paid_initial` ONLY when called by `_internal_apply_payment_success()` / system context — wait: or `transition_job()` accepts `v_role IS NULL` OR (`v_role = 'super_admin' AND v_payment.payment_method = 'direct_upi_utr' AND v_payment.upi_verification_status = 'verified'`). Updating `transition_job()` (`paid_initial` from `work_completed`) to allow `(v_role IS NULL) OR (v_role = 'super_admin' AND COALESCE(p_meta->>'reason', '') = 'upi_utr_verified' AND EXISTS (...))` keeps 100% compliance with Hard Rule #2 (`transition_job()` remains the sole updater of `jobs.status`, logs `job_events`, and sets `warranty_expires_at`) **without** ever calling `set_config('app.user_id', '', true)` / `set_config('app.role', '', true)`!
   - Update `public.apply_payment_success(...)` (`GRANT EXECUTE TO giggs_app`) to verify `app_user_id() IS NULL AND app_role() IS NULL` and delegate cleanly to `public._internal_apply_payment_success(...)`.

3. **Make `submit_direct_upi_payment()` strictly pending-only:**
   - Remove the `IF v_ps.upi_auto_confirm THEN ... apply_payment_success(...) END IF;` block completely.
   - Remove all `set_config('app.user_id', '', true)` / `set_config('app.role', '', true)` GUC mutation calls.
   - `submit_direct_upi_payment()` strictly validates the 12-digit UTR, validates/normalizes `payer_vpa`, prevents duplicate active UTR replay, inserts/updates the `pending` payment (`payment_method = 'direct_upi_utr'`, `upi_verification_status = 'pending_verification'`, `status = 'pending'`), keeps `jobs.status = 'work_completed'`, creates **zero** `warranty_holds` and **zero** `payouts`, and always returns `auto_confirmed = false`.

4. **Harden `admin_verify_upi_payment()`, `claim_queued_payouts()`, and `file_warranty_claim()`:**
   - `admin_verify_upi_payment(..., 'verified')`: checks `super_admin`, updates `upi_verification_status = 'verified'`, `upi_verified_by = v_actor_id`, `upi_verified_at = now()`, then calls `public._internal_apply_payment_success(v_payment.id, 'UPI_UTR_' || v_payment.utr_number, v_warranty_hours, NULL)` directly in the same transaction — zero GUC reset hacks.
   - `admin_verify_upi_payment(..., 'rejected')`: rejects the `pending` payment (`status = 'failed'`, `upi_verification_status = 'rejected'`), cleans up any un-disbursed queued rows if present, and transitions `work_completed -> payment_failed` (`v_role = 'super_admin'` allowed in `transition_job()` when `reason = 'upi_utr_rejected'`, just like `021`).
   - `claim_queued_payouts()`: add defense-in-depth `NOT EXISTS` filter so any queued payout tied to a `direct_upi_utr` payment (or job with an unverified `direct_upi_utr` payment) is never claimed unless `py_src.payment_method <> 'direct_upi_utr' OR (py_src.upi_verification_status = 'verified' AND py_src.status = 'paid')`.
   - `file_warranty_claim()`: add defense-in-depth check ensuring that if the job's settled payment is `direct_upi_utr`, `upi_verification_status = 'verified'` and `status = 'paid'`.

### 1.2 Settings Loader & Checkout UI Updates
- `lib/platform-settings-types.ts`: Set `DEFAULT_PUBLIC_PLATFORM_SETTINGS.upi_auto_confirm = false`.
- `lib/platform-settings.ts`:
  - Fix `getPublicPlatformSettings(dbClient?, options?)`: remove silent `catch { return DEFAULT_PUBLIC_PLATFORM_SETTINGS; }` when Postgres is configured (`DATABASE_URL` or `dbClient` present). Propagate the DB error in fail-closed callers like `POST /api/jobs/[id]/pay`, and never return `upi_auto_confirm: true` on fallback.
  - Ensure `upi_auto_confirm` always normalizes to `false` (or reflects DB row, which is forced `false`).
- `components/admin/AdminUpiPanel.tsx`:
  - Remove/disable the active `"Auto-confirm valid 12-digit UTR submissions"` checkbox and replace it with a read-only security notice stating all 12-digit Direct UPI UTRs require admin verification before settlement (`upi_auto_confirm` forced `false`).
- `components/jobs/JobPaymentPanel.tsx`:
  - Update helper copy so `activeDirectUpi` always shows manual audit guidance (never `"Instant mode active: Submitting your valid 12-digit UTR immediately unlocks payment"`), and keep existing `pending_verification` banner active while awaiting admin verification.
- `lib/api/handlers/admin.ts`:
  - Reject `upi_auto_confirm: true` cleanly in `createUpdatePlatformSettingsHandler` (`422 rule_violation`).

---

## 2. [HIGH] Fail-Closed OTP Transport (`lib/auth/otp-provider.ts` & `lib/api/handlers/auth.ts`)

1. **`lib/auth/otp-provider.ts`:**
   - Introduce `OtpTransportUnavailableError` (maps cleanly to HTTP `503` in `apiErrorResponse` or explicitly handled in `createSendOtpHandler`).
   - Update `createDefaultOtpProvider(envSource)`:
     - If `getWhatsappWorkerEnv(envSource)` returns valid `{ url, secret }`, return `new WhatsAppWorkerOtpProvider(workerEnv)`.
     - Read `nodeEnv = envSource.NODE_ENV ?? process.env.NODE_ENV` and `allowDevOffline = envSource.ALLOW_OFFLINE_OTP_DEV === "true"`.
     - If `nodeEnv === "production"`: NEVER return `OfflineTestOtpProvider` (even if `ALLOW_OFFLINE_OTP_DEV === "true"`); throw `OtpTransportUnavailableError`.
     - Allow `new OfflineTestOtpProvider()` **only** when `nodeEnv === "test"` OR (`allowDevOffline && nodeEnv !== "production"`).
     - In all other environments with missing `WA_WORKER_URL` / `WA_WORKER_SECRET` (e.g., `development` without `ALLOW_OFFLINE_OTP_DEV=true`, or unset `NODE_ENV`), throw `OtpTransportUnavailableError`.
2. **`lib/api/handlers/auth.ts` (`createSendOtpHandler`):**
   - Resolve `provider = deps.otpProvider ?? createDefaultOtpProvider(envSource)` **before** calling `issue_otp_challenge()` inside `withSystem(...)` (inside a `try/catch` returning HTTP `503` with `Cache-Control: no-store` if `OtpTransportUnavailableError` is thrown).
   - Also keep `clear_otp_cooldown_on_send_failure()` rollback in the `provider.sendOtp()` catch block so any transport failure (whether `503` or `502`) never leaves an orphaned challenge row or 30s cooldown lock.
3. **`.env.example`:**
   - Document `# ALLOW_OFFLINE_OTP_DEV="true"` clearly as non-production local-dev only (rejected when `NODE_ENV=production`).

---

## 3. [HIGH] Rework Worker RLS, Job List & Execution UI

1. **Postgres RLS & Cycle-Breaking Helper (`202612100022_hardening_upi_and_rework_rls.sql`):**
   - Create `public.is_rework_worker_for_job(p_job_id uuid) RETURNS boolean` (`STABLE SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`):
     checks `public.app_user_id() IS NOT NULL AND public.app_role() = 'worker' AND EXISTS (SELECT 1 FROM public.warranty_claims wc WHERE wc.job_id = p_job_id AND wc.rework_worker_id = public.app_user_id() AND wc.status IN ('approved'::public.claim_status, 'resolved'::public.claim_status))`.
   - Using `SECURITY DEFINER` prevents `42P17 infinite recursion` between `jobs_select_worker` (`jobs -> warranty_claims`) and `warranty_claims_select_worker` (`warranty_claims -> jobs`).
   - Replace `jobs_select_worker` policy on `public.jobs`:
     `(select public.app_role()) = 'worker' AND status <> 'open'::public.job_status AND (worker_id = (select public.app_user_id()) OR public.is_rework_worker_for_job(id))`

2. **API Handlers (`lib/api/handlers/jobs.ts`, `lib/api/handlers/messages.ts`):**
   - **`fetchJobsListForActor()`:**
     - For `actor.role === "worker"`, update `ownerPredicate` to:
       `(j.worker_id = ${actor.userId}::uuid OR EXISTS (SELECT 1 FROM public.warranty_claims wc WHERE wc.job_id = j.id AND wc.rework_worker_id = ${actor.userId}::uuid))`
     - Add `LEFT JOIN public.warranty_claims rw ON rw.job_id = j.id AND rw.rework_worker_id = ${actor.userId}::uuid` (for worker queries) and return `is_rework_assignment: Boolean(row.is_rework_assignment)`.
   - **`fetchSafeJobForActor()`:**
     - Works under updated `jobs_select_worker` RLS so `app/worker/jobs/[id]/page.tsx` and `GET /api/jobs/[id]` return `200` (not `404`) for `rework_worker_id !== jobs.worker_id`.
     - Ensures `arrival_otp` remains `null` for workers, `latest_payment` remains customer-only, and `warranty_claim` + `customer.full_name` + `service_address` are visible to the assigned rework worker.
   - **`fetchInboxThreadsForActor()` (`lib/api/handlers/messages.ts`):**
     - Ensure rework workers do not get duplicate inbox entries now that `public.jobs` is readable via `jobs_select_worker` (filter `directRes` strictly by `j.worker_id = actor.userId` while `reworkRes` handles `wc.rework_worker_id = actor.userId`, or unify cleanly with `role_in_job: "rework_worker"` and real `box_code`).

3. **Worker UI (`components/worker/WorkerDashboard.tsx` & `components/worker/WorkerJobExecution.tsx`):**
   - `WorkerDashboard.tsx`: On cards in `"Your Assigned Jobs"`, show `<Badge variant="warning">Rework Assigned</Badge>` (`data-testid="worker-rework-badge"`) whenever `job.is_rework_assignment === true`.
   - `WorkerJobExecution.tsx`: Add a dedicated `job.status === "rework_in_progress"` card (100% `DESIGN.md` semantic tokens, zero hardcoded hex/px values, `>= 44px` interactive targets):
     - Clearly displays `"Warranty Rework Assigned"` header + warranty claim reason (`job.warranty_claim?.reason`).
     - Notes that `super_admin` confirms final rework settlement in Ops (`/ops` -> `POST /api/ops/claims/[id]/complete-rework`).
     - Reuses existing `uploadPresignedPhoto("after_photo", file)` (`/api/uploads/presign`, already permitted for `rework_worker` in `rework_in_progress` at `lib/api/handlers/uploads.ts:92`) so the rework worker can upload an After-Work Rework Photo (`data-testid="rework-after-photo-input"`, upload confirmation banner `data-testid="rework-photo-uploaded"` showing uploaded status and reminding worker to notify ops/customer in Messages). Zero new settlement endpoints or mutations added on worker side.

---

## 4. [LOW–MEDIUM] Quick Bug & Doc Cleanup

1. **`components/admin/AdminUpiPanel.tsx`:**
   - Remove static mount-only `priceByJob` prefill or fall back at render/submit time via `const draftPrice = priceByJob[job.id] ?? String(job.final_price ?? job.base_price)` (using `useState<Record<string, string>>({})` for unsaved edits only, and clearing `delete next[jobId]` after `onRefreshOverview()` succeeds).
2. **`lib/api/handlers/jobs.ts` (`createPostJobHandler`):**
   - Check `if (body.before_photo_path)` and throw `HttpApiError(422, "rule_violation", ...)` **before** calling `verifyUploadedObject()`, eliminating wasted R2 `HeadObject` calls (and synthetic `00000000-...` key deletion) on rejected requests.
3. **Documentation Alignment:**
   - `docs/API_CONTRACTS.md`: Correct `POST /files/sign-read` Role column from `C, W, A, O` to `C, W, O` (matching `lib/api/handlers/files.ts:52` and `docs/SECURITY.md`), and note Direct UPI UTR manual verification.
   - `docs/MONEY_FLOW.md`: Remove references to customer UTR self-confirm/auto-confirm unlocking `paid_initial` prior to admin verification.
   - `AGENTS.md`: Update Auth line (resolved `O-03`: WhatsApp OTP + HMAC-SHA256 `giggs_session` cookie + external/local `wa-worker`), summarize `019`–`021` + Pass A additions, and fill in pinned stack versions from `package.json`.

---

## 5. Verification Plan

1. **Database & Unit & Integration Tests:**
   - Update `db/tests/022_direct_upi_gateway.sql`, `tests/integration/upi-api.test.ts`, and `tests/e2e/direct-upi.spec.ts` to assert fail-closed Direct UPI behavior (`submit_direct_upi_payment` keeps `payments.status = 'pending'`, `jobs.status = 'work_completed'`, zero `warranty_holds` / `payouts`, `auto_confirmed = false`; `upi_auto_confirm = true` rejected; admin verify settles to `paid_initial`; admin reject moves `work_completed -> payment_failed`).
   - Add DB test assertions in `db/tests/023_hardening_upi_and_rework_rls.sql` (or extend `018`/`022`) proving:
     - Unverified `direct_upi_utr` cannot be settled via `_internal_apply_payment_success` / `apply_payment_success`, cannot unlock payouts in `claim_queued_payouts`, and cannot receive warranty claims.
     - Rework worker (`rework_worker_id !== jobs.worker_id`) can `SELECT` the job in `public.jobs`, sees it in `fetchJobsListForActor`, and can read `GET /api/jobs/[id]` (`200`, not `404`), while an unrelated worker still gets `0` rows (`404`).
   - Add unit tests in `tests/unit/t18-otp-auth.test.ts` proving:
     - `createDefaultOtpProvider({ NODE_ENV: "production" })` and `createDefaultOtpProvider({ NODE_ENV: "production", ALLOW_OFFLINE_OTP_DEV: "true" })` fail closed, and `createSendOtpHandler({ envSource: { OTP_HMAC_SECRET: ..., NODE_ENV: "production" } })` returns `503` without writing an orphaned challenge/cooldown.
   - Add integration/E2E coverage in `tests/integration/` and `tests/e2e/` confirming rework worker sees `Rework Assigned` on `/worker`, opens `/worker/jobs/[id]` (`200`), and sees the `rework_in_progress` execution card with R2 upload controls (`axe` WCAG 2.2 AA clean).
2. **Command Sequence (post-edits):**
   - `npm run db:reset`
   - `npm run db:types`
   - `npm run db:test`
   - `npm run check` (runs `design:lint`, token drift, hardcoded guard, `tsc --noEmit`, `eslint .`, Vitest unit suite)
   - `npm run e2e` (**twice consecutively** to prove idempotency)

---

## 6. Questions Before Implementation

1. **`admin_update_platform_settings` & `upi_auto_confirm` UI Control:** Should we reject `upi_auto_confirm: true` at the SQL + API boundary (`422 rule_violation`) and replace the checkbox in `AdminUpiPanel.tsx` with a read-only `"Manual / Admin UTR Verification Enforced"` card (Recommended), or keep the boolean setting in the form disabled/locked `false`?
2. **`getPublicPlatformSettings()` DB Failure Handling:** Many unauthenticated SSR pages (including `/` in `app/layout.tsx` and `app/page.tsx`) call `getPublicPlatformSettings()`. Should we throw on DB errors strictly in fail-closed server/checkout contexts (like `getPublicPlatformSettings({ failClosed: true })` in `POST /api/jobs/[id]/pay` while `DEFAULT_PUBLIC_PLATFORM_SETTINGS.upi_auto_confirm` is also `false`), so marketing pages degrade gracefully while checkout fails closed, OR fail closed on all SSR callers when `DATABASE_URL` is configured?
3. **Rework `after_photo` Persistence:** Notice `lib/api/handlers/uploads.ts:92` permits `rework_worker` to presign `after_photo` during `rework_in_progress`, and Pass A asks to keep `POST /api/ops/claims/[id]/complete-rework` as the sole settlement endpoint without altering API contracts. Should the `rework_in_progress` card in `WorkerJobExecution.tsx` upload the photo to R2 via `/api/uploads/presign` and show confirmation in the UI (note: `jobs.after_photo_path` already holds the original job photo, and `warranty_claims` has no `rework_photo_path` column), or also allow attaching the uploaded R2 key into `job_messages` (`POST /api/jobs/[id]/messages`) so ops and the customer can inspect the rework photo immediately?
