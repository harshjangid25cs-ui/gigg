# Plan: Hardening Pass C (`hardening-pass-c`)

- **Workspace & Preconditions Verified:** `C:\dev\gigs`, `main` (`2c67ce6`), clean working tree, local Docker Postgres (`giggs_postgres`) healthy on port `5433`.
- **Scope Guardrail:** Strict pre-launch hardening across 5 targeted items: (1) Payout accounts onboarding & admin verification, (2) Fail-closed `RazorpayPaymentGateway` in production, (3) Lifecycle schedulers (`expire_stale_jobs`, `process_worker_no_shows`, 90-day retention + R2 deletion) and `ops-cron/` Cloudflare Worker template, (4) Server-side session revocation (`token_version`) & universal live role currency, and (5) Perimeter polish (proxy IP extraction, incidents/messages rate limits, magic-byte R2 guard + client EXIF stripping, account-scoped R2 CSP, minimal `/health`, and best-effort SOS WhatsApp alert). No SQL or code will be modified until **`APPROVED HARDENING PASS C`** and answers to Questions 1–4 are received.

---

## Docs & Source Files Audited Before Planning

- `AGENTS.md`, `DESIGN.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/STATE_MACHINE.md`, `docs/API_CONTRACTS.md`
- `lib/payments/razorpay.ts`, `lib/payments/payout-dispatcher.ts`
- `lib/api/handlers/tick.ts`, `lib/api/handlers/auth.ts`, `lib/api/handlers/incidents.ts`, `lib/api/handlers/messages.ts`, `lib/api/handlers/admin.ts`
- `lib/auth.ts`, `lib/server-auth.ts`, `lib/db.ts`, `lib/api/admin-auth.ts`, `lib/api/rate-limit.ts`, `lib/storage.ts`, `lib/security-headers.ts`, `lib/env.ts`, `lib/config.ts`
- `app/profile/page.tsx`, `components/profile/ProfileView.tsx`, `components/worker/WorkerJobExecution.tsx`, `components/jobs/JobSafetyControls.tsx`, `components/messages/JobMessageThread.tsx`
- `wa-worker/src/server.js`
- `db/migrations/202611300002_init_schema.sql`, `202611300004_rls_policies_and_views.sql`, `202612070019_company_admin_and_platform_settings.sql`, `202612100022_hardening_upi_and_rework_rls.sql`

---

## 1. [HIGH] Payout Accounts Onboarding & Admin Verification (`202612100025_hardening_pass_c.sql`)

### 1A. Schema & `SECURITY DEFINER` RPCs
- Extend `public.payout_accounts` with `account_holder_name varchar(120)` and grant column `SELECT (account_holder_name)` to `giggs_app` (matching existing `T01` column grants so `provider_fund_account_id` remains strictly inaccessible to `giggs_app`).
- Create `public.ops_audit_logs` (`id uuid PK`, `actor_user_id uuid NOT NULL`, `action varchar(64)`, `target_table varchar(64)`, `target_id uuid`, `metadata jsonb`, `created_at timestamptz`):
  - Owned by `giggs_owner`, `ENABLE ROW LEVEL SECURITY`, `super_admin` `SELECT` only (`giggs_app` has zero direct `INSERT/UPDATE/DELETE` grants).
- Add two `SECURITY DEFINER` RPCs (`giggs_owner`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC, giggs_wa_session`, `GRANT EXECUTE TO giggs_app`):
  1. `public.upsert_my_payout_account(p_upi_vpa text, p_account_holder_name text, p_account_last4 text)`:
     - Allows only `worker` and `society_admin` (`42501` otherwise), checking live DB `users.role` & `token_version`.
     - Accepts either a valid UPI VPA (`^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,40}$`, setting `account_type = 'upi'`) OR valid 4 numeric bank tail digits `^\d{4}$` (never storing full bank account numbers, setting `account_type = 'bank_account'`), validates non-empty `account_holder_name`, resets any prior default account for `user_id`, upserts/creates the new default row with `is_default = true, is_verified = false`, and returns safe non-secret columns (zero `provider_fund_account_id`).
  2. `public.admin_verify_payout_account(p_payout_account_id uuid, p_is_verified boolean, p_provider_fund_account_id text DEFAULT NULL)`:
     - Requires live `super_admin`, updates `is_verified` and optional `provider_fund_account_id`, clears `is_default` or verifies one default, inserts an entry into `public.ops_audit_logs`, and returns safe admin status fields.

### 1B. API Routes & `DESIGN.md`-Compliant UI
- `app/api/payout-accounts/route.ts`: `GET` (returns caller's safe `payout_accounts` rows for `worker` / `society_admin`, masking nothing needed while strictly excluding `provider_fund_account_id`) and `POST` (validates `z.strictObject`, calls `upsert_my_payout_account()`, returns `200`).
- `app/api/admin/payout-accounts/[id]/route.ts`: `PATCH` (live `super_admin`, calls `admin_verify_payout_account()`).
- Include `payoutAccounts` list in `fetchAdminOverviewData()` (safe masked fields + `has_fund_account: boolean` only — never returning raw `provider_fund_account_id` to client!) and add:
  - A token-compliant **Payout Account** form/status card in `components/profile/ProfileView.tsx` (for `worker` and `society_admin` roles, allowing submission of UPI VPA / account holder name / optional 4-digit bank tail and showing Pending Verification vs Verified badge).
  - A **Payout Accounts Verification** section inside `components/admin/AdminConsole.tsx` so `super_admin` can approve/reject accounts and attach fund account refs cleanly.

---

## 2. [HIGH] Fail-Closed `RazorpayPaymentGateway` in Production

- Update `RazorpayPaymentGateway.createOrder()` and `RazorpayPaymentGateway.createPayout()` in `lib/payments/razorpay.ts`:
  - Offline deterministic fake IDs (`order_*` / `pout_*`) are permitted **only** when `(env.NODE_ENV ?? process.env.NODE_ENV) === "test"` OR explicit `env.ALLOW_OFFLINE_PAYMENTS_DEV === "true"` under non-production (`NODE_ENV !== "production"`).
  - Whenever `NODE_ENV === "production"` and required credentials (`RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET`, or + `RAZORPAYX_ACCOUNT_NUMBER` for payouts) are missing, fail closed by throwing `PaymentGatewayUnavailableError` (`503`), preventing `dispatchQueuedPayouts()` from persisting fake `pout_*` IDs (Note: verify `dispatchQueuedPayouts()` catch behavior: wait — currently lines 104-108 of `payout-dispatcher.ts` set `targetStatus = "failed"` when `createPayout()` throws! Keeping `queued` payouts cleanly retryable or marking `failed` vs leaving `queued` when gateway is unconfigured: if `err instanceof PaymentGatewayUnavailableError`, leave payout `queued` or reset cleanly so temporary missing config does not burn payout retries! We will preserve `dispatchQueuedPayouts` leaving unconfigured payouts `queued` via skipping `mark_payout_dispatch_result` or not marking `'failed'` on config error!).
- See **Question 1** regarding an optional `admin_mark_payout_paid_manually(p_payout_id, p_utr_number)` RPC + `/admin` button for the Jaipur Direct UPI pilot.

---

## 3. [HIGH] Lifecycle Schedulers (`expire_stale`, `worker_no_show`, 90-Day Retention) & Cloudflare Cron Template

### 3A. Three `SECURITY DEFINER` System RPCs (`202612100025_hardening_pass_c.sql`)
All three enforce `public.app_user_id() IS NULL AND public.app_role() IS NULL`, owned by `giggs_owner`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC, giggs_wa_session`, `GRANT EXECUTE TO giggs_app`:
1. `public.expire_stale_jobs()` -> transitions `open` and `queued_for_drive` jobs where `expires_at <= now()` to `expired` via `transition_job()`, returning `expired_count`.
2. `public.process_worker_no_shows(p_arrival_grace_seconds integer DEFAULT 1800)`:
   - Selects `assigned` jobs where `claimed_at + make_interval(secs => p_arrival_grace_seconds) <= now()` (locked with `FOR UPDATE SKIP LOCKED`), transitions `assigned -> worker_no_show`, then per `docs/STATE_MACHINE.md` transitions `worker_no_show -> open` if `drive_id IS NULL AND expires_at > now()` (re-arming dispatch), or `worker_no_show -> expired` otherwise; increments a `no_show` metric/counter via `job_events` metadata. Returns `processed_count`.
3. `public.purge_expired_retention_data(p_retention_days integer DEFAULT 90)`:
   - Identifies `closed` jobs older than `p_retention_days` (`COALESCE(warranty_expires_at, completed_at, created_at) <= now() - interval '90 days'`) with **zero** non-resolved `disputes` and **zero** non-resolved `incidents`.
   - Phase 1 RPC (`get_retention_expired_r2_keys()` or two-phase `collect_expired_retention_batch()` + `finalize_expired_retention_batch(p_job_ids uuid[])`):
     - `tick.ts` collects expired R2 keys (`jobs.before_photo_path`, `jobs.after_photo_path`, `price_revisions.photo_path`, `warranty_claims.claim_photo_path`, `disputes.evidence_paths`, `job_messages.attachment_path`), deletes each object via `storage.deleteObject()` outside Postgres locks, and **only after R2 deletion succeeds**, calls `finalize_expired_retention_batch()` to null photo paths on `jobs`/`price_revisions`/`warranty_claims`/`disputes`, delete `job_messages`, and null `incidents.location` (`SET location = NULL`) for those finalized jobs! (Matching `docs/ARCHITECTURE.md:105`: *"Delete R2 objects past the retention window, then clear the keys and old message and incident data."*)

### 3B. Wire into `/api/internal/tick` + `ops-cron/` Cloudflare Worker
- Update `lib/api/handlers/tick.ts` to call `expire_stale_jobs()`, `process_worker_no_shows()`, `advance_wave()`, `release_warranty_hold()`, `prune_expired_rate_limits()`, two-phase retention R2 cleanup (when R2 credentials are configured, failing gracefully/non-destructively in offline tests without R2 env), and `dispatchQueuedPayouts()`.
- Add `ops-cron/src/index.js` + `ops-cron/wrangler.toml` + `ops-cron/README.md`: a standalone ₹0 Cloudflare Worker cron (`*/5 * * * *`) pinging `WA_WORKER_URL/health` and sending `POST <GIGGS_BASE_URL>/api/internal/tick` with `Authorization: Bearer <CRON_SECRET>`.

---

## 4. [MEDIUM–HIGH] Server-Side Session Revocation (`token_version`) & Universal Live Role Check

- **Schema (`202612100025_hardening_pass_c.sql`):**
  - Add `token_version integer NOT NULL DEFAULT 1 CHECK (token_version >= 1)` to `public.users`.
  - Add `SECURITY DEFINER` RPC `public.verify_live_session_state(p_user_id uuid)` (owned by `giggs_owner`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC, giggs_wa_session`, `GRANT EXECUTE TO giggs_app`) AND `public.bump_own_token_version()` (replaces direct client update so `POST /api/auth/logout` bumps `token_version = token_version + 1` safely even without direct `users` `UPDATE` grant!).
  - Update `public.admin_set_user_role()` to ALSO increment `token_version = token_version + 1` whenever `role` changes (immediately invalidating stale non-admin and admin cookies!).
  - Update `verify_otp_challenge()` and `complete_user_onboarding()` to return `token_version` so `verify-otp` & `onboarding` embed `tv` into `signSessionToken()`.
- **Auth & DB Context (`lib/auth.ts`, `lib/server-auth.ts`, `lib/api/handlers/auth.ts`):**
  - Add optional `tv?: number` (`tokenVersion?: number`) to signed JWT-like cookie payload in `signSessionToken()` / `verifySessionToken()` / `ActorContext` (keeping unit test `makeVerifier` mocks returning `{ userId, role }` compatible when `tokenVersion === undefined`).
  - Inside `resolveServerActor()` (and `getServerComponentActor()`), whenever `DATABASE_URL` / `dbClient` is active (skipping pure offline unit mocks without DB), call `verify_live_session_state(actor.userId)` (or check inside `withActor` when `tokenVersion !== undefined`) and throw:
    - `UnauthenticatedError` (`401`) if user missing OR `tv !== users.token_version` (e.g., logged-out or role-changed cookie!).
    - `ForbiddenRoleError` (`403`) if `actor.role !== users.role`.
  - Keep `assertLiveActorRole()` in `admin-auth.ts` as defense-in-depth on `super_admin` handlers.

---

## 5. [MEDIUM] Perimeter Polish

1. **Trusted Proxy IP Extraction (`lib/api/rate-limit.ts`):** Prefer platform-injected `x-vercel-forwarded-for` (rightmost/platform edge) or `cf-connecting-ip` (see Question 3), falling back to `x-real-ip` / `x-forwarded-for` only if configured or local dev/test.
2. **Remaining Rate Limits (`lib/api/handlers/incidents.ts`, `lib/api/handlers/messages.ts`):** Enforce `check_rate_limit()` on `POST /api/incidents` (`10 / 600s` per `actor.userId`) and `POST /api/jobs/[id]/messages` (`60 / 300s` per `actor.userId:jobId`).
3. **Upload Magic-Byte Verification & Client EXIF Stripping (`lib/storage.ts`, shared `lib/client-image.ts` used in upload components):**
   - Add optional `getObjectPrefix?(objectKey: string, maxBytes: number): Promise<Uint8Array | null>` to `StorageGateway`, implemented in `createR2StorageGateway()` via `GetObjectCommand` with `Range: "bytes=0-15"`.
   - Inside `verifyUploadedObject()`, when `storage.getObjectPrefix` is defined, assert real binary signatures matching `ContentType` (`FF D8 FF` for JPEG, `89 50 4E 47 0D 0A 1A 0A` for PNG, `RIFF....WEBP` for WebP); on mismatch, delete object and throw `422 rule_violation`.
   - Create `lib/client-image.ts` (`stripImageExifToFile(file)`) using HTML5 `<canvas>` re-encoding in browser components (`WorkerJobExecution.tsx`, `JobSafetyControls.tsx`, `JobMessageThread.tsx`) before uploading presigned images to R2 so EXIF GPS tags are removed automatically (falling back safely if non-browser/test stubbed).
4. **Account-Scoped R2 CSP (`lib/security-headers.ts`):** When `R2_ACCOUNT_ID` is a valid non-placeholder ID and `R2_ENDPOINT_OVERRIDE` is unset, emit `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com` instead of `https://*.r2.cloudflarestorage.com`.
5. **Minimal `/health` on `wa-worker` (`wa-worker/src/server.js`):** Unauthenticated `GET /health` returns strictly `{ ok: true }` (removing sender connection `status` & timestamp). Authenticated `GET /status` retains full status for Ops.
6. **Best-Effort SOS WhatsApp Alert (`lib/api/handlers/incidents.ts` + `lib/env.ts`):** Add optional `SUPER_ADMIN_ALERT_PHONE` in `lib/env.ts`. When an SOS (`incident_type === "sos"`) is created and both `SUPER_ADMIN_ALERT_PHONE` and `WhatsAppWorkerOtpProvider` are configured, fire a non-blocking best-effort WhatsApp alert (catching/ignoring transport errors so incident persistence always succeeds `201`).

---

## 6. Planned Docs & Verification Plan

- **Docs Sync:** Update `docs/SECURITY.md` (add `ops_audit_logs`, `payout_accounts` upsert/verify RPCs, `token_version` revocation, magic-byte check), `docs/API_CONTRACTS.md` (`/payout-accounts`, `/admin/payout-accounts/{id}`, optional `/admin/payouts/{id}/mark-paid`, updated `POST /internal/tick`), `docs/schema.dbml`, and `.env.example`.
- **SQL Tests (`db/tests/025_hardening_pass_c.sql`):** `upsert_my_payout_account` (`worker`/`society_admin` allowed, `customer` denied `42501`, raw bank digits rejected), `admin_verify_payout_account` (`ops_audit_logs` entry written), `expire_stale_jobs`, `process_worker_no_shows`, 90-day retention skip-on-open-dispute + final purge, `bump_own_token_version`, `admin_set_user_role` incrementing `token_version`.
- **Unit & Integration Tests:**
  - Fail-closed `RazorpayPaymentGateway` under `NODE_ENV=production` without keys.
  - Magic-byte check rejecting renamed `.txt`/polyglot `.jpg` (`422` + R2 object deleted).
  - Immediate `401` after `POST /api/auth/logout` cookie reuse & after non-admin `admin_set_user_role`.
  - `429 rate_limited` on `POST /api/incidents` and `POST /api/jobs/[id]/messages`.
  - Minimal `{ ok: true }` on `wa-worker` `GET /health` & SOS alert non-fatal behavior when worker is unreachable.
- **E2E (`npm run e2e` twice consecutively):** Worker payout-account submission in `/profile`, Admin verification in `/admin`, full regression across all specs + `npm run db:reset`, `npm run db:types`, `npm run check`, `npm run db:test`.

---

## 7. Questions Requiring Your Approval Before Coding

1. **Manual Payout Settlement Helper for Jaipur Direct UPI Pilot:** Should Pass C also include `public.admin_mark_payout_paid_manually(p_payout_id uuid, p_utr_number text)` + `POST /api/admin/payouts/[id]/mark-paid` + UI button in `/admin` (recording UTR + `ops_audit_logs` entry) so ops can settle queued worker payouts manually while `RAZORPAYX_ACCOUNT_NUMBER` is not configured, OR keep queued payouts strictly settled via RazorpayX / future webhook?
2. **Audit Log & Schema Additions (`ops_audit_logs`, `payout_accounts.account_holder_name`, `users.token_version`):** None of these three exist in `docs/schema.dbml` today. Confirm adding all three in `202612100025_hardening_pass_c.sql` and syncing `docs/schema.dbml` + `docs/SECURITY.md`.
3. **Proxy Header Trust Configuration (`lib/api/rate-limit.ts`):** When hosted on Vercel/Cloudflare, reading `x-vercel-forwarded-for` -> `cf-connecting-ip` -> `x-real-ip` -> `x-forwarded-for` only trusts spoofed `x-forwarded-for` if neither platform header exists. Should we also add an optional `TRUSTED_PROXY_HEADER` env var (defaulting to checking `x-vercel-forwarded-for`, then `cf-connecting-ip`, then `x-real-ip`, ignoring raw `x-forwarded-for` in `NODE_ENV === "production"` unless explicitly enabled)?
4. **Client EXIF Canvas Stripping in Playwright E2E:** E2E uploads in `worker.spec.ts` / `revisions.spec.ts` / `ratings-messages.spec.ts` upload small valid PNG/JPEG `Buffer` fixtures via `<input type="file">`. Confirm client-side `<canvas>` EXIF stripping only runs when browser Canvas returns a valid encoded `Blob` (`<= original` or valid type) with fallback to original `File` if headless canvas returns null, AND produces valid PNG/JPEG magic bytes matching `StorageGateway`?
