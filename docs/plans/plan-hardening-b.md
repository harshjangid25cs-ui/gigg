# Plan: Hardening Pass B (`hardening-pass-b`)

- **Branch / Tree Verified:** `C:\dev\gigs`, `main` (`3055752`), clean working tree, local Docker Postgres (`giggs_postgres`) healthy on port `5433`.
- **Scope Guardrail:** Pass B covers HTTP security headers & CSP, ₹0 Postgres rate limiting, least-privilege `wa-worker` DB role & atomic session sync, secret decoupling (`ARRIVAL_OTP_SECRET`), live DB role revocation on privileged routes, DB-layer `payments` privacy for workers, and resolving the Razorpay customer checkout dead-end. No packages will be installed and no SQL or application code will be edited until **`APPROVED HARDENING PASS B`** and answers to Questions 1–4 are provided.

---

## Docs Read Before Planning

- `AGENTS.md`
- `docs/SECURITY.md`
- `docs/MONEY_FLOW.md`
- `docs/API_CONTRACTS.md`
- `node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md`
- `node_modules/next/dist/docs/01-app/02-guides/headers.md`
- `package.json`, `.env.example`
- `lib/env.ts`, `lib/auth.ts`, `lib/server-auth.ts`, `lib/otp.ts`, `lib/storage.ts`
- `lib/api/errors.ts`, `lib/api/cron-auth.ts`, `lib/api/handlers/jobs.ts`, `lib/api/handlers/drives.ts`, `lib/api/handlers/ops-whatsapp.ts`, `lib/api/handlers/ops.ts`, `lib/api/handlers/admin.ts`, `lib/api/handlers/payments.ts`, `lib/api/handlers/auth.ts`, `lib/api/handlers/uploads.ts`, `lib/api/handlers/tick.ts`
- `app/ops/page.tsx`, `app/admin/page.tsx`
- `components/jobs/JobPaymentPanel.tsx`, `components/ops/WhatsAppLinkerPanel.tsx`
- `wa-worker/src/pg-boot.js`, `wa-worker/src/server.js`, `scripts/db-reset.mjs`
- `db/migrations/202611300001_init_extensions_and_roles.sql`, `202611300002_init_schema.sql`, `202611300004_rls_policies_and_views.sql`, `202612070020_whatsapp_session_files_and_template.sql`
- `db/tests/005_rls_matrix.sql`, `tests/integration/rls.test.ts`, `tests/unit/ops-disputes.test.ts`, `playwright.config.ts`

---

## 1. [HIGH] HTTP Security Headers, CSP & ₹0 Postgres Rate Limiting

### 1A. HTTP Security Headers & Content-Security-Policy

Per `node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md` and `headers.md`:
- Next.js 16 App Router emits inline bootstrap/hydration `<script>` tags during SSR (`next start`). A static `script-src 'self'` without either a per-request cryptographic `'nonce-...'` (via `proxy.ts`, which replaced `middleware.ts` in Next.js 16) or `'unsafe-inline'` will block hydration under production `next start` (`npm run e2e`).
- Add `next.config.ts` with `headers()` for all routes (`/:path*`):
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
  - `X-Frame-Options: DENY`
  - `Strict-Transport-Security: max-age=31536000; includeSubDomains` (emitted when `process.env.NODE_ENV === "production"`).
  - Baseline `Content-Security-Policy` (or dynamic per-request CSP via `proxy.ts` if nonce mode is chosen in Question 3):
    - `default-src 'self'`
    - `base-uri 'self'`
    - `form-action 'self'`
    - `frame-ancestors 'none'`
    - `object-src 'none'`
    - `img-src 'self' data: blob: <R2_ORIGIN>` (allowing QR data URLs + configured R2 presigned origin, including `http://127.0.0.1:3006` when `R2_ENDPOINT` is loopback in E2E, or `https://*.r2.cloudflarestorage.com` when standard Cloudflare R2 is configured)
    - `connect-src 'self' <R2_ORIGIN>` (plus Razorpay telemetry/API origins ONLY if Question 1 picks Option A)
    - `style-src 'self' 'unsafe-inline'` (required for Next.js / React style attributes cleanly without breaking components)
    - `script-src` & `frame-src`: determined by Question 1 (Razorpay `https://checkout.razorpay.com`) & Question 3 (nonce `proxy.ts` vs static `'unsafe-inline'`).

### 1B. ₹0 Postgres Fixed-Window Rate Limiting

- **Migration (`db/migrations/202612100023_hardening_pass_b.sql`):**
  - Add table `public.rate_limit_buckets`:
    - `bucket text PRIMARY KEY`
    - `window_started_at timestamptz NOT NULL DEFAULT now()`
    - `hit_count integer NOT NULL DEFAULT 1 CHECK (hit_count >= 1)`
    - Enable RLS (`ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;`) with zero permissive policies and `REVOKE ALL FROM PUBLIC, giggs_app;` so `giggs_app` has zero direct table access.
  - Add `SECURITY DEFINER` RPC `public.check_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer)`:
    - Owned by `giggs_owner`, `SET search_path = public, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`.
    - Rejects non-positive `p_limit` or `p_window_seconds` and blank `p_bucket`.
    - Performs an atomic `INSERT ... ON CONFLICT (bucket) DO UPDATE` that resets `window_started_at = clock_timestamp()` and `hit_count = 1` when `clock_timestamp() >= rate_limit_buckets.window_started_at + make_interval(secs => p_window_seconds)`, otherwise increments `hit_count` up to `p_limit + 1` (preventing overflow and recording saturation cleanly).
    - Returns `(allowed boolean, remaining integer, retry_after_seconds integer)`.
- **Application Helper (`lib/api/rate-limit.ts`) & Error Handling (`lib/api/errors.ts`):**
  - Add `"rate_limited"` to `ApiErrorCode` (or map per Question 4) and pass `Retry-After` header via `HttpApiError` / `apiErrorResponse` when `status === 429`.
  - Extract client IP safely (`x-forwarded-for` first hop trimmed, fallback `x-real-ip`, fallback `"unknown"`).
  - Enforced across the 6 targeted handlers:
    1. `POST /api/auth/send-otp` (`lib/api/handlers/auth.ts`): `ip` bucket (`20` req / `900s`) + normalized `phone` bucket (`6` req / `900s`), complementing `otp_challenges` 30s cooldown.
    2. `POST /api/auth/verify-otp` (`lib/api/handlers/auth.ts`): `ip` bucket (`30` req / `900s`) + normalized `phone` bucket (`12` req / `900s`), complementing DB 5-attempt lockout.
    3. `POST /api/uploads/presign` (`lib/api/handlers/uploads.ts`): `actor.userId` bucket (`60` req / `300s`).
    4. `POST /api/files/sign-read` (`lib/api/handlers/uploads.ts`): `actor.userId` bucket (`120` req / `300s`).
    5. `POST /api/jobs/[id]/pay-upi` (`lib/api/handlers/payments.ts`): `actor.userId` bucket (`20` req / `600s`).
    6. `POST /api/internal/tick` (`lib/api/handlers/tick.ts`): `cron` global bucket (`60` req / `60s`, applied *after* `assertCronAuthorized` so invalid callers still get `401`).
  - **Test Isolation:** Unit tests inject a no-op / mock `rateLimiter` via handler `deps` (preserving `makeUnusedDbSpy()` behavior without spurious DB calls), and Playwright E2E `beforeAll`/cleanup clears `public.rate_limit_buckets` so repeated consecutive `npm run e2e` runs from `127.0.0.1` never trip cross-run limits.

---

## 2. [MEDIUM] Least-Privilege `wa-worker` DB Role, Atomic Session Sync & Sanitized Errors

### 2A. Dedicated Postgres Role `giggs_wa_session`

- **Migration (`db/migrations/202612100023_hardening_pass_b.sql`):**
  - Idempotently create `NOLOGIN` role `giggs_wa_session` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`).
  - Grant ONLY `USAGE ON SCHEMA public` and `SELECT, INSERT, UPDATE, DELETE ON TABLE public.wa_session_files` to `giggs_wa_session`.
  - `wa_session_files` keeps zero access for `PUBLIC` and `giggs_app`, and `giggs_wa_session` receives zero grants on `users`, `payments`, `jobs`, `otp_challenges`, or any other table/view/function.
- **Local Provisioning (`scripts/db-reset.mjs`):**
  - Provision `giggs_wa_session_local` (`LOGIN PASSWORD 'giggs_wa_session_local' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT IN ROLE giggs_wa_session`) alongside `giggs_app_local`.
- **Docs (`.env.example`, `wa-worker/README.md`):**
  - Update `.env.example` `WA_SESSION_DATABASE_URL` example to use `giggs_wa_session_local` for local dev and document the exact production Neon SQL for creating a login member of `giggs_wa_session` in `wa-worker/README.md`.

### 2B. Atomic Sync & Strict Env in `wa-worker/src/pg-boot.js`

- Remove the `process.env.MIGRATION_DATABASE_URL` fallback completely: `const DB_URL = process.env.WA_SESSION_DATABASE_URL || "";`.
- Wrap `syncSessionToPostgres()` inside an explicit transaction using `pool.connect()`:
  - `BEGIN` -> `INSERT ... ON CONFLICT (filename) DO UPDATE` for all active files -> `DELETE` stale filenames -> `COMMIT` (with `ROLLBACK` in `catch` and `client.release()` in `finally`) so a crash or error mid-sync never leaves torn WhatsApp key state in Postgres.

### 2C. Sanitized Errors & Rate Limiting in `wa-worker/src/server.js` + Redacting `workerUrl`

- In `wa-worker/src/server.js`:
  - Replace line 149-150 raw `err.message` HTTP `400` response with fixed safe error codes (`{ error: "worker_request_failed" }` / `{ error: "invalid_json" }`) and log full details strictly to server stdout/stderr.
  - Add an in-process per-route fixed-window rate limiter on `/link/qr` (`10 / 60s`), `/link/pairing-code` (`10 / 60s`), and `/send` (`60 / 60s`), returning HTTP `429` with `Retry-After` and `{ error: "rate_limited" }`.
- In `lib/api/handlers/ops-whatsapp.ts` & `components/ops/WhatsAppLinkerPanel.tsx`:
  - Remove `workerUrl` from `OpsWhatsappStateDto` and from `GET /api/ops/whatsapp` (`online`, `offline`, `auth_error` payloads) so the internal `WA_WORKER_URL` host/port is never leaked to the browser.
  - Update `components/ops/WhatsAppLinkerPanel.tsx` lines 383 & 414 to display clean status copy without referencing `state.workerUrl`.

---

## 3. [MEDIUM] Secret Decoupling, Live Role Revocation & DB-Layer Payment Privacy

### 3A. Decouple Arrival OTP Secret (`lib/env.ts`, `lib/api/handlers/jobs.ts`, `lib/api/handlers/drives.ts`)

- Add `getArrivalOtpSecret(envSource)` in `lib/env.ts` backed by `ARRIVAL_OTP_SECRET` (>= 32 chars).
- Replace `getSessionSigningSecret(...)` calls inside `createClaimJobHandler`, `fetchSafeJobForActor` (`lib/api/handlers/jobs.ts`), and `createClaimDriveHandler` (`lib/api/handlers/drives.ts`) with `getArrivalOtpSecret(...)`.
- See Question 2 regarding strict standalone requirement vs optional transition fallback when `ARRIVAL_OTP_SECRET` is unset.

### 3B. Live DB `public.users.role` Currency on `/api/admin/**`, `/api/ops/**` & SSR `/admin`, `/ops`

- Add `assertLiveSuperAdminActor(actor, trx)` (plus `verifyLiveSuperAdminRole(actor, dbClient)` in `lib/auth.ts` or `lib/api/admin-auth.ts`):
  - Queries `SELECT role FROM public.users WHERE id = ${actor.userId}::uuid` inside the transaction (valid under existing `users_select_own` RLS policy regardless of whether the user was demoted away from `super_admin`!).
  - If row is missing or `row.role !== "super_admin"`, immediately throws `ForbiddenRoleError("Live super_admin role required")`.
- Enforcement pattern that preserves unit test `makeUnusedDbSpy()` behavior:
  - Keep synchronous pre-check `assertSuperAdmin(actor)` first so non-`super_admin` tokens still reject immediately at zero DB cost (`tests/unit/admin.test.ts`, `tests/unit/ops-disputes.test.ts`).
  - Inside `withActor` (after `parseParams`/`parseStrictJsonBody` validation in `lib/api/handlers/admin.ts` and `lib/api/handlers/ops.ts`), call `await assertLiveSuperAdminActor(actor, trx)` before reading or mutating any privileged tables/RPCs.
  - In `lib/api/handlers/ops-whatsapp.ts` (`GET`/`POST /api/ops/whatsapp`), perform `await verifyLiveSuperAdminRole(actor, deps.dbClient)` after `assertSuperAdmin(actor)` and input parsing, before calling `WA_WORKER_URL`.
  - In `app/admin/page.tsx` and `app/ops/page.tsx`, verify live DB `role === "super_admin"` inside the initial `withActor(actor, ...)` call and render `"Access restricted"` if the user's DB role was demoted before cookie expiry.

### 3C. DB-Layer Payment Privacy for Workers (`public.payments` vs `public.worker_job_payments`)

- Note: Because all 4 `app.role` contexts share one Postgres login role (`giggs_app`), column-level `REVOKE SELECT (payer_vpa, utr_number, upi_rejection_reason) FROM giggs_app` would also break `customer` and `super_admin` reads of `public.payments`.
- Instead, align the schema strictly with `docs/SECURITY.md` (`payments`: `C: R own job`, `W: R amounts only for own job`, `O: R all`) in `db/migrations/202612100023_hardening_pass_b.sql`:
  1. Replace `payments_select_party` RLS policy on `public.payments` so ONLY `customer` (`(select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id())`) can read `public.payments` directly (`super_admin` retains `payments_select_ops`). Workers now read `0` rows from `public.payments`, blocking direct access to `payer_vpa`, `utr_number`, `upi_rejection_reason`, `upi_verified_by`, `upi_verified_at`, `gateway_txn_id`, and `gateway_order_id`.
  2. Create a `security_barrier = true` view `public.worker_job_payments` (`GRANT SELECT ON public.worker_job_payments TO giggs_app`) scoped strictly to `(select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id())` (plus `super_admin`), exposing ONLY safe amount/method/status columns:
     `id, job_id, attempt_number, total_amount, worker_share_bps, warranty_hold_bps, platform_fee_bps, worker_initial_payout, warranty_hold_amount, platform_gross_fee, payment_method, upi_adjustment_amount, status, created_at`.
  3. Update `db/types` (`npm run db:types`) and confirm no existing server handler breaks (`fetchSafeJobForActor` / `payments.ts` / `admin.ts` query `payments` as `customer`, `system`, or `super_admin`; worker views use payouts/earnings).

---

## 4. [HIGH] Razorpay Customer Checkout Dead-End (`components/jobs/JobPaymentPanel.tsx`)

Currently, when `active_payment_gateway` is `"razorpay"` (or customer chooses Razorpay in `"auto"`), `JobPaymentPanel.tsx` lines `466-491` create a gateway order and display `"Order ID: ... · Payment awaits Razorpay webhook confirmation."` with no payment button or `checkout.js` modal.

Two options are ready for Question 1:
- **Option A — Integrate Razorpay Standard Checkout (`checkout.js`):**
  - Add `NEXT_PUBLIC_RAZORPAY_KEY_ID` (safe public key ID only — `RAZORPAY_KEY_SECRET` stays strictly server-only) in `lib/env.ts` / `POST /api/jobs/[id]/pay` response (`checkout_key_id`), load `https://checkout.razorpay.com/v1/checkout.js` lazily when opening checkout, allow CSP `https://checkout.razorpay.com` (`script-src`, `frame-src`, `connect-src`), open the Razorpay modal with `order_id`, and show clear awaiting-webhook / retry state on modal dismissal. Fail closed with a clear operator message if `NEXT_PUBLIC_RAZORPAY_KEY_ID` is unset.
- **Option B — Gate `"razorpay"` Mode Until `checkout.js` Is Wired:**
  - Keep Direct UPI QR/UTR (`"direct_upi"`) as the active checkout path for the Jaipur pilot and cleanly gate `"razorpay"` selection behind `RAZORPAY_CHECKOUT_ENABLED` (or restrict `/admin` `active_payment_gateway` updates + `JobPaymentPanel.tsx` from presenting an unusable `"razorpay"` order screen unless configured), showing a clear disabled notice until live `checkout.js` credentials are provisioned.

---

## 5. Planned File Changes & Documentation Sync

- **Migrations & DB Reset:**
  - `db/migrations/202612100023_hardening_pass_b.sql` (`rate_limit_buckets`, `check_rate_limit()`, `giggs_wa_session` role + grants on `wa_session_files`, `payments_select_party` narrowed to `customer`, `worker_job_payments` security-barrier view)
  - `scripts/db-reset.mjs` (provision `giggs_wa_session_local`)
  - Regenerated `types/database.ts` via `npm run db:types`
- **Security Headers & Rate Limiting:**
  - `next.config.ts` (and `proxy.ts` if nonce CSP Option A is approved in Question 3)
  - `lib/api/rate-limit.ts`, `lib/api/errors.ts`
  - Wired into `lib/api/handlers/auth.ts`, `uploads.ts`, `payments.ts`, `tick.ts`
- **`wa-worker` & Ops Linker:**
  - `wa-worker/src/pg-boot.js`, `wa-worker/src/server.js`, `wa-worker/README.md`
  - `lib/api/handlers/ops-whatsapp.ts`, `components/ops/WhatsAppLinkerPanel.tsx`
- **Secrets, Live Role Currency & Razorpay:**
  - `lib/env.ts`, `.env.example`
  - `lib/api/handlers/jobs.ts`, `lib/api/handlers/drives.ts`
  - `lib/auth.ts` (or shared `lib/api/admin-auth.ts`), `lib/api/handlers/admin.ts`, `lib/api/handlers/ops.ts`, `lib/api/handlers/ops-whatsapp.ts`, `app/admin/page.tsx`, `app/ops/page.tsx`
  - `components/jobs/JobPaymentPanel.tsx` (and `lib/api/handlers/payments.ts` / `admin.ts` per Question 1)
- **Docs (`docs/`):**
  - `docs/SECURITY.md` (document `rate_limit_buckets`, `giggs_wa_session`, `worker_job_payments`, `payments` worker redaction, `ARRIVAL_OTP_SECRET`, HTTP security headers)
  - `docs/API_CONTRACTS.md` (document `429` rate limiting + `OpsWhatsappStateDto` omitting `workerUrl`)
  - `docs/schema.dbml` (sync `rate_limit_buckets` & `worker_job_payments`)

---

## 6. Verification Plan

1. **SQL Tests (`db/tests/023_hardening_pass_b.sql`):**
   - `check_rate_limit()` enforces fixed-window limits and resets cleanly after expiry; `giggs_app` cannot `SELECT/INSERT/UPDATE/DELETE` `rate_limit_buckets`.
   - `giggs_wa_session` can read/write `wa_session_files` and gets `permission denied` on `users`, `payments`, `jobs`, `otp_challenges`.
   - `worker` reads `0` rows from `public.payments` directly, can read amounts-only from `public.worker_job_payments` for assigned jobs only, and `worker_job_payments` exposes zero `payer_vpa` / `utr_number` / `upi_rejection_reason` columns.
2. **Vitest Unit & Live Postgres Integration Tests:**
   - Unit tests for `ARRIVAL_OTP_SECRET` fail-closed/decoupling (`lib/env.ts`), `check_rate_limit` `429` + `Retry-After` response formatting, `GET /api/ops/whatsapp` omitting `workerUrl`, and sanitized `wa-worker` error responses + rate limiting.
   - Integration tests against Docker Postgres covering:
     - `429` enforcement on rate-limited API routes (`/api/auth/send-otp`, `/api/uploads/presign`, etc.).
     - `giggs_wa_session_local` role isolation + atomic rollback/commit in `syncSessionToPostgres()`.
     - Immediate `403` on `/api/admin/**`, `/api/ops/**`, and `/api/ops/whatsapp` when a `super_admin` user's `public.users.role` is demoted in DB before cookie expiry.
     - Worker denied `public.payments` while allowed `worker_job_payments` with zero PII/UTR columns.
3. **Full Suite & Double E2E Pass:**
   - Run `npm run db:reset`, `npm run db:types`, `npm run check`, `npm run db:test`, and `npm run e2e` (twice consecutively, including verifying CSP / security headers on served pages and loopback R2 image reads).

---

## 7. Questions Requiring Your Approval Before Coding

1. **Razorpay Customer Checkout (`JobPaymentPanel.tsx`):** Choose **Option A** (wire Razorpay Standard Checkout `checkout.js` modal using `NEXT_PUBLIC_RAZORPAY_KEY_ID` + returned `order.id`) or **Option B** (gate `"razorpay"` mode until `checkout.js` credentials are ready so customers never hit a dead Order ID screen)?
2. **`ARRIVAL_OTP_SECRET` Transition Behavior:** Should `getArrivalOtpSecret()` strictly require `ARRIVAL_OTP_SECRET` (>= 32 chars, failing closed when unset — cleanest separation, requires setting `ARRIVAL_OTP_SECRET` in local `.env.local`/test setup), OR allow a temporary fallback to `SESSION_SIGNING_SECRET` only when `ARRIVAL_OTP_SECRET` is unset so un-migrated jobs keep verifying during secret rotation?
3. **CSP Mode in Next.js 16 (`next start`):** Should we implement **Option A** — per-request cryptographic nonces via Next.js 16 `proxy.ts` + `next.config.ts` static headers (strictest CSP, no `'unsafe-inline'` in `script-src`, keeps SSR dynamic), OR **Option B** — static `next.config.ts` `headers()` only with `'unsafe-inline'` in `script-src` for Next.js hydration scripts?
4. **Rate-Limit API Error Code:** Should HTTP `429` responses use a dedicated `"rate_limited"` code in `lib/api/errors.ts` + `docs/API_CONTRACTS.md` (with `Retry-After` header), or reuse an existing error code?
