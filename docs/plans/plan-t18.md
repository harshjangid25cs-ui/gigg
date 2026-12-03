# Plan: T18 — WhatsApp OTP Auth (`O-03`), Onboarding, `/profile`, and Ops WhatsApp Linker

- **Task ID:** `T18`
- **Status:** Draft — awaiting explicit user reply `APPROVED T18 PLAN` and answers to Q1–Q5 before installing packages or writing any SQL, API, or UI code.
- **Docs & Code Read:**
  - `AGENTS.md`, `DESIGN.md`, `docs/DECISIONS.md`, `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/SECURITY.md`, `docs/schema.dbml`, `docs/plans/plan-t17.md`
  - `.agents/rules/security.md`, `.agents/rules/database.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`, `.agents/skills/add-migration/SKILL.md`, `.agents/skills/write-rls-policy/SKILL.md`
  - `lib/auth.ts`, `lib/server-auth.ts`, `lib/env.ts`, `lib/db.ts`, `lib/config.ts`, `lib/api/validation.ts`, `lib/api/errors.ts`, `lib/api/handlers/ops.ts`
  - `app/globals.css`, `app/ops/page.tsx`, `app/jobs/new/page.tsx`, `components/shell/AppShell.tsx`, `components/ops/OpsConsole.tsx`, `tests/e2e/booking.spec.ts`
  - `db/migrations/202611300002_init_schema.sql`, `202611300003_identity_functions.sql`, `202611300004_rls_policies_and_views.sql`, `202612010017_disputes_incidents_ops.sql`
  - Read-only reference (`C:\dev\tripmate-ref`): `whatsapp-otp-auth/worker/src/{server.js,whatsapp.js,render-boot.js}`, `src/lib/wa-auth/{crypto.ts,phone.ts,worker.ts,session.ts}`, `src/app/api/auth/{send-otp,verify-otp}/route.ts`, `src/app/api/admin/whatsapp/route.ts`, `src/components/features/admin/WhatsAppView.tsx`, `src/components/features/auth/WhatsAppLogin.tsx`.

---

## 1. Exact Scope (Migration, Transport Adapter, Routes, UI & Tests)

### A. Provider Abstraction (`lib/auth/otp-provider.ts` & `lib/env.ts`)
- **`OtpTransportProvider` interface:**
  ```ts
  export interface OtpTransportProvider {
    readonly id: string;
    sendOtp(input: { phoneE164: string; phoneDigits10: string; code: string; name?: string }): Promise<void>;
  }
  ```
- **`WhatsAppWorkerOtpProvider`:**
  - Server-only `POST ${WA_WORKER_URL}/send` with `Authorization: Bearer ${WA_WORKER_SECRET}`, `AbortSignal.timeout(10_000)`, `cache: "no-store"`, zero CORS headers.
  - Sends formatted WhatsApp OTP message (`Giggs` copy, 5-minute TTL notice). Never logs raw OTPs or phone numbers in production.
- **`OfflineTestOtpProvider` (CI / Vitest / Playwright):**
  - Activated via explicit dependency injection or offline mode when `OTP_TRANSPORT=offline` (non-production only) so automated tests run 100% locally with zero external socket dependency while still executing real HMAC hashing, Postgres rate limits, cooldowns, lockouts, and signed cookies.
- **Env validation (`lib/env.ts`):**
  - Fail-closed accessors with zero hardcoded fallback secrets:
    - `getOtpHmacSecret(envSource)`: requires `OTP_HMAC_SECRET` length `>= 32` chars; returns `null` if unset/short (causing `/api/auth/send-otp` and `/api/auth/verify-otp` to fail closed).
    - `getWhatsappWorkerEnv(envSource)`: validates `WA_WORKER_URL` (`z.url()`) and `WA_WORKER_SECRET` (length `>= 32`). Fail closed if missing when invoking WhatsApp transport or `/api/ops/whatsapp`.

### B. Database Migration (`db/migrations/202612010018_whatsapp_otp_auth.sql`)
1. **Enums & `public.users` Role/Onboarding Support (subject to Q2 & Q3):**
   - `CREATE TYPE public.app_role AS ENUM ('customer', 'worker', 'society_admin', 'super_admin');`
   - `ALTER TABLE public.users ADD COLUMN role public.app_role NOT NULL DEFAULT 'customer', ADD COLUMN onboarded_at timestamptz NULL;`
   - Keep existing `GRANT SELECT ON public.users TO giggs_app` unchanged; `giggs_app` receives **no** direct `INSERT`/`UPDATE` grant on `public.users` (all auth mutations happen strictly via `SECURITY DEFINER` SQL functions).
   - `public.public_profiles` view continues to expose only `id, full_name` (never `phone`, `role`, or `onboarded_at`).
2. **`public.otp_challenges` Table (Keyed Digests Only — Zero Plaintext OTPs):**
   - Columns:
     - `phone varchar PRIMARY KEY` (`CHECK (phone ~ '^\+91[6-9][0-9]{9}$')`)
     - `code_hash text NOT NULL` (hex HMAC-SHA256 using `OTP_HMAC_SECRET`; cleared to `''` on consume/expire/lock)
     - `expires_at timestamptz NOT NULL`
     - `attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0)`
     - `last_sent_at timestamptz` (nullable so `clear_otp_cooldown_on_send_failure` can restore retryability cleanly)
     - `window_started_at timestamptz NOT NULL DEFAULT now()`
     - `hourly_send_count int NOT NULL DEFAULT 0 CHECK (hourly_send_count >= 0)`
     - `created_at timestamptz NOT NULL DEFAULT now()`
   - **RLS (`docs/SECURITY.md`):** `ALTER TABLE public.otp_challenges ENABLE ROW LEVEL SECURITY;`, `OWNER TO giggs_owner`, `REVOKE ALL ON public.otp_challenges FROM PUBLIC, giggs_app;` — **zero** `SELECT`/`INSERT`/`UPDATE`/`DELETE` policies for `giggs_app` (accessible exclusively inside `SECURITY DEFINER` auth functions).
3. **`SECURITY DEFINER` SQL Functions** (`SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app`):
   - `public.issue_otp_challenge(p_phone varchar, p_code_hash text, p_ttl_seconds int DEFAULT 300, p_cooldown_seconds int DEFAULT 30, p_max_per_hour int DEFAULT 5) RETURNS TABLE (issued boolean, retry_after_seconds int, reason text)`
     - System/unauthenticated auth path only (`IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN RAISE EXCEPTION ... '42501'`). (Wait: or allow unauthenticated pre-login; let's keep `app_user_id() IS NULL AND app_role() IS NULL` check inside `withSystem()` so logged-in sessions cannot abuse it arbitrarily, or allow strictly inside `withSystem()`!)
     - Locks existing row `FOR UPDATE`, resets `hourly_send_count` if `window_started_at <= now() - interval '1 hour'`, rejects with `issued = false, reason = 'cooldown'` if inside `30s` cooldown or `'hourly_limit'` if `hourly_send_count >= p_max_per_hour`. Otherwise upserts `code_hash`, `expires_at`, resets `attempts = 0`, increments `hourly_send_count`, sets `last_sent_at = now()`.
   - `public.clear_otp_cooldown_on_send_failure(p_phone varchar, p_code_hash text) RETURNS void`
     - System/auth path only (`withSystem()`). Clears `code_hash = ''`, `last_sent_at = NULL`, and decrements `hourly_send_count = GREATEST(hourly_send_count - 1, 0)` **only** when the stored `code_hash` matches the failed delivery attempt so delivery failures do not lock the user out for 30s (`tripmate-ref` bug fixed).
   - `public.verify_otp_challenge(p_phone varchar, p_code_hash text, p_max_attempts int DEFAULT 5) RETURNS TABLE (status text, user_id uuid, role public.app_role, full_name varchar, is_new_user boolean, needs_onboarding boolean)`
     - System/auth path only (`withSystem()`). Locks `otp_challenges WHERE phone = p_phone FOR UPDATE`:
       - Missing/blank `code_hash` -> `'none'`
       - `expires_at < now()` -> clears `code_hash = ''`, resets `attempts = 0` -> `'expired'`
       - `attempts >= p_max_attempts` -> clears `code_hash = ''` -> `'locked'`
       - `code_hash <> p_code_hash` -> increments `attempts = attempts + 1` -> `'invalid'`
       - Match -> consumes challenge (`code_hash = ''`, `attempts = 0`, `expires_at = now() - interval '1 second'`), locks or creates `public.users (full_name = 'Giggs User', phone = p_phone, role = 'customer')` using atomic `INSERT ... ON CONFLICT (phone) DO NOTHING` + `SELECT ... FOR UPDATE`, returns authoritative `(user_id, role, full_name, is_new_user, needs_onboarding = (onboarded_at IS NULL))`.
   - `public.complete_user_onboarding(p_full_name varchar, p_role public.app_role) RETURNS TABLE (id uuid, full_name varchar, phone varchar, role public.app_role, onboarded_at timestamptz)`
     - Reads actor exclusively from `public.app_user_id()` and `public.app_role()` (`42501` if unset).
     - Enforces `p_role IN ('customer', 'worker')` — strictly rejects `'super_admin'` and `'society_admin'` (`422 rule_violation` / `403 forbidden`).
     - Locks `public.users WHERE id = v_actor_id FOR UPDATE`; rejects if `onboarded_at IS NOT NULL` (`409 conflict`) so role cannot be switched post-onboarding via this endpoint.
     - Updates `full_name = clean_name`, `role = p_role`, `onboarded_at = now()`.
     - *(Pending Q3)* If `p_role = 'worker'`, inserts `public.worker_profiles (user_id, kyc_status = 'pending') ON CONFLICT (user_id) DO NOTHING`.

### C. Shared Handlers & Route Handlers (`export const runtime = "nodejs"`, `Cache-Control: no-store`)
Reusing `resolveServerActor`, `defaultSessionVerifier`, `signSessionToken`, `SESSION_COOKIE_NAME`, `withActor`, `withSystem`, `parseStrictJsonBody`, `apiErrorResponse`, `HttpApiError`:

1. **`lib/api/handlers/auth.ts`**:
   - **`POST /api/auth/send-otp`** (`app/api/auth/send-otp/route.ts`):
     - Strict Zod body `{ phone: string }` (normalizes `/^[6-9]\d{9}$/` or `+91[6-9]\d{9}` to canonical `+91XXXXXXXXXX`; rejects invalid formats with `400 validation_failed`).
     - Requires `OTP_HMAC_SECRET >= 32` chars (fails closed `500` if unconfigured).
     - Generates 6-digit code via `crypto.randomInt(100000, 1000000)`, hashes via HMAC-SHA256 (`otp:${phoneE164}:${code}`).
     - Calls `issue_otp_challenge` inside `withSystem()`. Returns `429 rule_violation` (or `429`) with `retry_after_seconds` on cooldown/hourly cap.
     - Sends via `OtpTransportProvider.sendOtp(...)` **outside** open DB transactions (`.agents/rules/database.md` L15).
     - On send failure, opens short `withSystem()` tx calling `clear_otp_cooldown_on_send_failure(phone, codeHash)` and returns `502`/`503` error. Never includes `devOtp` in HTTP responses.
   - **`POST /api/auth/verify-otp`** (`app/api/auth/verify-otp/route.ts`):
     - Strict Zod body `{ phone: string, otp: /^\d{6}$/ }`.
     - Requires both `OTP_HMAC_SECRET >= 32` and `SESSION_SIGNING_SECRET >= 32` (fails closed).
     - Calls `verify_otp_challenge` inside `withSystem()`. Maps `'none' | 'expired' | 'invalid'` -> `400 validation_failed` (or `422`), `'locked'` -> `429` (`too_many_attempts`).
     - Reads authoritative `{ user_id, role, full_name, needs_onboarding }` strictly from DB result (never from request body).
     - Mints `giggs_session` token via `signSessionToken({ userId, role, expSeconds }, sessionSecret)` (e.g. 7-day or 30-day TTL in `lib/config.ts`) and sets `HttpOnly; SameSite=Lax; Path=/; Secure (prod)` cookie.
     - Returns `200 { user: { id, full_name, role }, needs_onboarding }`.
   - **`POST /api/auth/onboarding`** (`app/api/auth/onboarding/route.ts`):
     - Verifies session via `resolveServerActor(verifier, request)`.
     - Strict Zod body `{ full_name: string (min 2, max 80), role: z.enum(["customer", "worker"]) }` (rejects `super_admin` / `society_admin` at both Zod and SQL layers).
     - Calls `complete_user_onboarding` inside `withActor(actor, ...)`.
     - Re-mints `giggs_session` cookie with the DB-confirmed `role` so subsequent requests carry the updated signed session claim immediately.
     - Returns `200 { user: { id, full_name, role, onboarded_at } }`.
   - **`POST /api/auth/logout`** (`app/api/auth/logout/route.ts`):
     - Clears `giggs_session` cookie (`maxAge: 0`, `httpOnly: true`, `sameSite: "lax"`, `path: "/"`), returns `200 { ok: true }`.
   - **`GET /api/me`** (`app/api/me/route.ts` — already listed in `docs/API_CONTRACTS.md` L38):
     - Verifies session via `resolveServerActor`, loads `{ id, full_name, role }` from `public.users` via `withActor`, returns `200 { id, full_name, role }` (or `401` if unauthenticated).
2. **`lib/api/handlers/ops-whatsapp.ts`**:
   - **`GET /api/ops/whatsapp` & `POST /api/ops/whatsapp`** (`app/api/ops/whatsapp/route.ts`):
     - Requires `actor.role === "super_admin"` (`403 forbidden` otherwise).
     - Reads `WA_WORKER_URL` & `WA_WORKER_SECRET` via `getWhatsappWorkerEnv()` (fails closed if unset).
     - `GET`: fetches `${WA_WORKER_URL}/status` (4s timeout) and returns normalized worker state (`{ workerOnline, status, phone, qrDataUrl, pairingCode }`) without ever returning `WA_WORKER_SECRET` or internal host secrets.
     - `POST`: strict discriminated Zod union on `action`:
       - `{ action: "link_qr", forceNew?: boolean }` -> `POST ${WA_WORKER_URL}/link/qr`
       - `{ action: "link_pairing", phone: /^[6-9]\d{9}$/ }` -> `POST ${WA_WORKER_URL}/link/pairing-code`
       - `{ action: "logout" }` -> `POST ${WA_WORKER_URL}/logout`
       - `{ action: "test_send", to: /^[6-9]\d{9}$/, text: string (1..500) }` -> `POST ${WA_WORKER_URL}/send`

### D. UI Screens (100% `DESIGN.md` Tokens, Responsive `320px`–`1440px`, `>= 48px` Touch Targets, WCAG 2.2 AA)
- **`app/login/page.tsx` + `components/auth/WhatsAppLoginForm.tsx`:**
  - SSR checks `getServerComponentActor()` -> redirects authenticated users away from `/login` (unless switching account).
  - Step 1: `+91` prefixed Indian mobile input (`type="tel"`, `inputMode="numeric"`, `autoComplete="tel-national"`, min height `48px`, `16px+` text so mobile Safari/Chrome doesn't zoom), labeled field above input (`DESIGN.md` rule).
  - Step 2: 6-digit OTP input (`inputMode="numeric"`, `autoComplete="one-time-code"`), 30s countdown resend button, clear inline error banner (`badge-danger` / `text-danger`), loading spinner + disabled button while submitting. Redirects to `/onboarding` if `needs_onboarding === true`, else role landing (`/jobs`, `/worker`, `/drives`, `/ops`).
- **`app/onboarding/page.tsx` + `components/auth/OnboardingForm.tsx`:**
  - Server-gated via `getServerComponentActor()`. Redirects unauthenticated users to `/login`; redirects already-onboarded users (`onboarded_at !== null`) to `/profile`.
  - Allows setting `full_name` and choosing between **"Book Home Services (Customer)"** and **"Work on Giggs (Service Professional)"** (`48px` radio/card buttons with visible `3px` tertiary focus ring, zero admin options).
- **`app/profile/page.tsx` + `components/profile/ProfileView.tsx`:**
  - Eliminates the final `AppShell` navigation 404.
  - Unauthenticated state renders clear `"Sign in required"` card with `href="/login"` primary button.
  - Authenticated state queries inside `withActor(actor, ...)` for:
    - Identity card: `full_name`, role badge, masked phone (`+91 ••••••1234` via helper — never leaking counterparty phones elsewhere), member-since date (`Asia/Kolkata`).
    - Role-specific summary:
      - `customer`: approved/pending society memberships (`society_members` + `societies`), quick links to `/jobs`, `/drives`.
      - `worker`: `worker_profiles` KYC status badge (`pending` / `verified` / `rejected`), `avg_rating` / `rating_count`, `payout_accounts` summary (last4 / VPA only — **never** `provider_fund_account_id`), settled payout total (`en-IN` rupees via `formatRupees`), quick link to `/worker`.
      - `society_admin`: managed `societies` summary & link to `/drives`.
      - `super_admin`: link to `/ops`.
    - Explicit **Sign out** button calling `POST /api/auth/logout` and redirecting to `/login`.
- **Ops WhatsApp Linker (`components/ops/WhatsAppLinkerPanel.tsx` integrated into `components/ops/OpsConsole.tsx`):**
  - Adds a `"whatsapp"` tab to `OpsConsole.tsx` alongside Claims, Disputes, Incidents.
  - Shows live worker status badge (`CONNECTED` / `QR_READY` / `PAIRING_CODE_READY` / `DISCONNECTED` / `OFFLINE`), manual refresh button, 8-digit pairing code form, QR code viewer (`<img>` using worker `qrDataUrl` with explicit `width={320} height={320}`), Disconnect button with confirmation sheet (`DESIGN.md` danger action rule), and Test Send form.
- **E2E Exclusion Cleanup:**
  - Remove `/profile` (and confirm whether `/drives`/`/messages` should also be removed) from `UNBUILT_SHELL_PREFETCHES` in `tests/e2e/booking.spec.ts` so every `AppShell` nav route is verified non-404.

---

## 2. Standalone Worker Packaging Decision (Question 1)

`C:\dev\tripmate-ref\whatsapp-otp-auth\worker\` currently runs `berryprotocol` (`0.1.10`) + `qrcode` + `@supabase/supabase-js` (`render-boot.js` syncing auth files to Supabase `wa_session_files`) and emits `access-control-allow-origin: *` in `server.js`.
- **Option A (Keep Worker External — Recommended):** Giggs connects strictly over HTTPS/HTTP to `WA_WORKER_URL` using `Bearer WA_WORKER_SECRET` via `WhatsAppWorkerOtpProvider` and `/api/ops/whatsapp`. Keeps Next.js `package.json` free of `berryprotocol`/SQLite dependencies and honors Hard Rule 10 (no extra dependencies unless approved).
- **Option B (Port Worker into `services/wa-otp-worker/` inside `C:\dev\gigs`):** Copy and harden the standalone Node worker into `services/wa-otp-worker/` with its own `package.json`, replace `@supabase/supabase-js` session backup with `pg` (reading `DATABASE_URL` / a new `wa_session_files` table or volume), and strip CORS headers (`access-control-allow-origin: *`) + unauthenticated exposure.

*(See Q1 below before writing any worker files.)*

---

## 3. Security & Invariant Checklist

- **Session Authority (`docs/SECURITY.md`):** `actor.userId` and `actor.role` come strictly from `giggs_session` HMAC-SHA256 (`lib/auth.ts`) or, during login/onboarding, directly from the DB transaction (`public.users`). Client bodies never supply `user_id`, and `complete_user_onboarding` strictly forbids `'super_admin'` and `'society_admin'`.
- **Fail-Closed Secrets:** Unset/short `< 32`-char `OTP_HMAC_SECRET`, `SESSION_SIGNING_SECRET`, or `WA_WORKER_SECRET` causes explicit denial (`401`/`500`), never a hardcoded fallback string.
- **No Plaintext OTPs or Phone Leaks:** Only keyed HMAC-SHA256 hashes sit in `public.otp_challenges`; HTTP responses never include `devOtp`; `public.otp_challenges` has RLS enabled with **zero** grants to `giggs_app`.
- **Transaction Discipline:** External HTTP calls (`WhatsAppWorkerOtpProvider.sendOtp`, `/api/ops/whatsapp` proxy calls) execute **outside** database transactions (`.agents/rules/database.md` L15).
- **UI Tokens:** Zero hardcoded hex values, pixel sizes, or spacing outside `DESIGN.md` / `app/tokens.css`.

---

## 4. Verification Plan

1. **SQL Tests (`db/tests/t18_whatsapp_otp_auth.sql`):**
   - Run `npm run db:reset`, `npm run db:test`, `npm run db:types`.
   - Assert `otp_challenges` denies direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` for `customer`, `worker`, `society_admin`, `super_admin`, and unset actor (`giggs_app`).
   - Assert `issue_otp_challenge` enforces 30s cooldown & hourly cap, and `clear_otp_cooldown_on_send_failure` resets cooldown only when `code_hash` matches.
   - Assert `verify_otp_challenge` enforces expiry, locks out on 5th failed attempt, and creates `public.users` once on concurrency/repeat.
   - Assert `complete_user_onboarding` succeeds once for `'customer'` or `'worker'`, fails with `409` on second call, and rejects `'super_admin'` / `'society_admin'` / unset actor (`42501`/`422`).
2. **Unit Tests (`tests/unit/t18-otp-auth.test.ts`):**
   - Fail-closed behavior when `OTP_HMAC_SECRET`, `SESSION_SIGNING_SECRET`, or `WA_WORKER_SECRET` is unset or `< 32` chars.
   - Indian `+91` / 10-digit normalization and invalid phone rejection (`400`).
   - Cooldown rollback when `OtpTransportProvider.sendOtp` throws (`502/503`), plus confirming HTTP responses never leak `devOtp`.
   - Role escalation rejection on `/api/auth/onboarding` and `403` on `/api/ops/whatsapp` for non-`super_admin`.
3. **Live Postgres Integration Tests (`tests/integration/t18-auth.test.ts`):**
   - End-to-end against Docker Postgres (`5433`): `send-otp` -> 5 wrong OTP attempts -> lockout (`429`) -> resend after cooldown -> valid `verify-otp` -> `giggs_session` cookie accepted by `GET /api/me` -> `onboarding` (`'customer'` & `'worker'`) -> repeat onboarding blocked (`409`) -> `POST /api/auth/logout` clears cookie -> `/api/ops/whatsapp` returns `403` for `customer`/`worker`/`society_admin` and proxies cleanly for `super_admin` against a mock local HTTP server.
4. **Playwright E2E (`tests/e2e/auth.spec.ts` + updated `tests/e2e/booking.spec.ts`):**
   - Run full E2E suite (`npm run e2e`) **twice in a row** for idempotency.
   - Flow: `/login` -> enter `+91` mobile -> receive/read OTP via offline test bridge -> verify -> redirect to `/onboarding` -> pick name & role -> redirect to `/profile` -> verify masked phone, role summary, and Sign Out -> verify redirect to `/login` & cleared cookie.
   - Check Ops WhatsApp Linker section on `/ops` under `super_admin` session (clean zero console/404 errors).
   - Axe WCAG 2.2 AA scan + horizontal-overflow checks at `320`, `360`, `390`, `768`, `1024`, and `1440` widths.
   - Run `npm run design:lint` and `npm run check` (`typecheck + lint + unit`) and paste real outputs.

---

## 5. Questions Requiring Approval Before Any Code

1. **Q1 — Standalone Worker Packaging:** Should the `berryprotocol` WhatsApp worker remain external to this repo (configured via `WA_WORKER_URL` + `WA_WORKER_SECRET` — **Option A, recommended**) OR be ported into `services/wa-otp-worker/` inside `C:\dev\gigs` with Supabase replaced by Postgres (`pg`) and CORS stripped (**Option B**)?
2. **Q2 — `public.users` Role & Onboarding Schema (`O-03` / `docs/schema.dbml`):** `public.users` currently has `(id, full_name, phone, created_at)` and no `role` or `onboarded_at` column. Approve adding:
   - `public.app_role` enum (`'customer' | 'worker' | 'society_admin' | 'super_admin'`),
   - `users.role public.app_role NOT NULL DEFAULT 'customer'` and `users.onboarded_at timestamptz NULL` (with `giggs_app` having **no** `UPDATE` grant on `users`, so `role` can only change via `complete_user_onboarding` once or ops DB admin), and
   - canonical E.164 phone format `'+91' || 10_digits` (matching `tests/e2e/booking.spec.ts` `'+917900000099'`)?
3. **Q3 — Worker Profile Auto-Row on Onboarding:** When a new user chooses `'worker'` in `POST /api/auth/onboarding`, should `complete_user_onboarding()` also create `public.worker_profiles (user_id, kyc_status = 'pending')` (`ON CONFLICT DO NOTHING`) so `/profile` and `/worker` immediately display their pending KYC status while keeping job claims blocked until verified?
4. **Q4 — Doc & Contract Updates (`AGENTS.md` Hard Rule 1 & Skills):** Approve updating:
   - `docs/DECISIONS.md` (add `D-10` resolving `O-03`: WhatsApp/OTP behind `OtpTransportProvider` + HMAC `giggs_session` cookie),
   - `docs/API_CONTRACTS.md` (add `POST /auth/send-otp`, `POST /auth/verify-otp`, `POST /auth/onboarding`, `POST /auth/logout`, `GET/POST /ops/whatsapp`, and confirm implementing `GET /api/me` which is already listed),
   - `docs/ARCHITECTURE.md` (document `issue_otp_challenge`, `clear_otp_cooldown_on_send_failure`, `verify_otp_challenge`, `complete_user_onboarding`),
   - `docs/SECURITY.md` (add `otp_challenges` = none for all roles, server only), and
   - `docs/schema.dbml` (`app_role`, `users.role`, `users.onboarded_at`, `otp_challenges`)?
5. **Q5 — Ops QR Rendering & Dependencies:** `WA_WORKER_URL` returns a base64 PNG `qrDataUrl` directly from `/link/qr` and `/status`, so `/ops` can render it with a standard `<img width={320} height={320}>` with **zero** new npm dependencies in the Next.js app. Confirm keeping Next.js `package.json` dependencies unchanged?
