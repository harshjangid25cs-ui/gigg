# Plan: T08 — Booking Endpoint (`POST /api/jobs`), `create_job()` SQL Function, and Customer Booking UI

**Task id:** T08  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T08), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `lib/config.ts`, `lib/auth.ts`, `lib/db.ts`, `lib/storage.ts`, `lib/api/errors.ts`, `lib/api/validation.ts`, `lib/api/handlers/jobs.ts`, `app/layout.tsx`, `app/page.tsx`, `app/tokens.css`, `components/shell/AppShell.tsx`, `scripts/guard-hardcoded.mjs`, `tests/e2e/shell.spec.ts`, `playwright.config.ts`  
**Provisional defaults used:** P-10 (dispatch Wave 1), P-17 (`POLL_INTERVAL_MS = 3000`), P-18 (`advance_wave` on booking + poll)

---

## Ambiguities, Missing Functions & Open Decisions (Questions before Code)

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **no SQL or code will be written until you answer Q1–Q6 and reply `APPROVED T08 PLAN`.**

### Q1 (Missing SQL Function — Blocking): Adding `public.create_job(...)`
- `docs/SECURITY.md` marks `jobs | C: I via function` (`giggs_app` has no direct `INSERT` grant on `public.jobs`), `docs/ARCHITECTURE.md` line 38 states booking inserts the job and Wave 1 offers in one transaction, yet `docs/ARCHITECTURE.md` ("names are fixed; do not rename or add others without asking") does not yet list a booking SQL function.
- **Proposed resolution:** Add `public.create_job(...)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `GRANT EXECUTE TO giggs_app`) in a new migration `db/migrations/202612010008_booking_function.sql` and document it in `docs/ARCHITECTURE.md`.
- Inside `create_job`, atomically:
  1. Require `app_role() = 'customer'` (`42501`).
  2. Look up `public.services` (`is_active = true` -> else `P0001 'service_inactive'`), snapshot `base_price = s.base_rate`.
  3. Generate unique 12-char `box_code` via `pgcrypto`.
  4. If `drive_id IS NULL`: require `service_address` or `flat_id`, insert `status = 'open'`, `expires_at = now() + 3h`, and call `public.advance_wave(v_job_id, p_dispatch_config)` in the same transaction.
  5. If `drive_id IS NOT NULL`: require `flat_id`, lock/verify `drives` (`skill_id = s.skill_id`, `status = 'collecting'` -> else `409 drive not collecting`), verify `society_members` (`user_id = actor`, `flat_id`, `status = 'approved'`, matching `drives.society_id` -> else `403 not approved member for drive`), insert `status = 'queued_for_drive'`.
- Confirm adding `public.create_job(...)`?

### Q2 (`O-03` Auth Provider vs Playwright E2E `E2E books a job` — Blocking): How browser pages & E2E authenticate
- `O-03` ("Auth provider") is open, and `unconfiguredAuthVerifier` currently returns `null` (`401`) on every route in `next start` (`playwright.config.ts`).
- For `tests/e2e/booking.spec.ts` to test real end-to-end UI + `POST /api/jobs` + `GET /api/jobs/[id]` against Next.js + Docker Postgres (without adding any spoofable header or weakening production auth):
  - **Option A (Test-gated HMAC server cookie verifier):** Add a signed session cookie verifier in `lib/auth.ts` (`readSignedSessionCookie`) that verifies a server-side HMAC-SHA256 signature with `crypto.timingSafeEqual` against an optional env var `SESSION_SIGNING_SECRET`. When `SESSION_SIGNING_SECRET` is unset (production default until `O-03` is resolved), it stays strictly fail-closed (`null -> 401`). Playwright E2E sets `SESSION_SIGNING_SECRET` in the test process/webServer env to sign a real cookie for the seeded test customer in `tests/e2e/`, allowing full live Server Component + `POST /api/jobs` + `GET /api/jobs/[id]` E2E execution against Postgres with zero client-spoofable identity.
  - **Option B:** Keep `unconfiguredAuthVerifier` returning `null` unconditionally; test `POST /api/jobs` + `GET /api/me/jobs` against real Docker Postgres in Vitest integration tests (`tests/integration/booking-api.test.ts`), and test the Next.js UI booking flow in Playwright using mocked API responses (`page.route`) + static/mocked service list.
- Which option (`A` or `B`) do you approve? *(Option A still leaves `O-03` open and fails closed whenever `SESSION_SIGNING_SECRET` is absent.)*

### Q3 (Conflict between `API_CONTRACTS.md` & `.agents/rules/storage.md`): `before_photo_path?` on `POST /api/jobs`
- `docs/API_CONTRACTS.md` line 10 lists `before_photo_path?` on `POST /jobs`.
- However, `.agents/rules/storage.md` requires keys to follow `jobs/{job_id}/before_photo/{uuid}.{ext}` and `POST /uploads/presign` (T07) requires the `job_id` to already exist in Postgres before issuing a presigned PUT URL!
- Thus a newly booked job cannot have an already-uploaded `jobs/{job_id}/before_photo/...` object before `POST /jobs` creates `job_id`.
- **Proposed handling:** Accept optional `before_photo_path` in the schema; if provided, pass it through `verifyUploadedObject({ objectKey, expectedJobId: placeholder/reject })`—or if `before_photo_path` is provided on `POST /jobs` reject with `422 rule_violation` explaining photo uploads require an existing job via `/uploads/presign` (while UI creates the job first, then offers photo upload once T09/job actions use it, or omits `before_photo_path` in the initial `POST /jobs` request). Alternatively, should `POST /jobs` accept an optional pre-generated client `job_id`? (Remember `AGENTS.md` / `schema.dbml` don't take client IDs.) Please confirm rejecting any non-null `before_photo_path` without a valid existing verified object (`422`), and keeping booking form UI text + location first.

### Q4 (`O-04` Maps Provider is Open): Location selection in Customer Booking UI
- `O-04` ("Maps provider") has no default, so no map SDK will be added.
- In `/jobs/new`, confirm providing:
  - Service selector (showing active rate-card `services` with ₹ `base_rate` & `visit_fee` formatted in `en-IN` `money` typography),
  - `service_address` text input (labeled, min 16px input font),
  - **"Use my location"** button (`navigator.geolocation`) plus accessible Latitude / Longitude numeric inputs (with Bengaluru or explicit coordinates entered directly / prefillable in tests, validated `-90..90` and `-180..180`).
- Confirm this UI approach while `O-04` remains open?

### Q5 (Scope): Additional routes in T08 (`GET /api/me/jobs`, `POST /api/jobs/[id]/cancel`)
- In T06, `GET /api/me/jobs` (`Role: C, W`, optional `status`) was explicitly deferred to T08 (`TASKS.md`: `POST /jobs per contract; E2E books a job`). We will include `GET /api/me/jobs` in T08 to power `/jobs` (`app/jobs/page.tsx`).
- What about `POST /api/jobs/[id]/cancel` (`C, W`, `reason`, `200 { status }`, `409 transition not allowed`)? Including `POST /api/jobs/[id]/cancel` lets the `/jobs/[id]` tracking page provide a real Cancel Booking danger-sheet flow (per `DESIGN.md` line 278: *"Danger button: destructive actions only (cancel job, reject). Ask for confirmation in a sheet"*), reusing T04's `transition_job()`. Should we include `POST /api/jobs/[id]/cancel` in T08, or defer it to T09?

### Q6 (`P0001` error messages in `lib/api/errors.ts`):
- `create_job()` raises:
  - `'service_inactive: ...'` / `'drive_skill_mismatch: ...'` -> map to HTTP **422** (`rule_violation`)
  - `'drive_not_collecting: ...'` -> map to HTTP **409** (`conflict`)
  - `'not_approved_member: ...'` (`42501`) -> map to HTTP **403** (`forbidden`)
- Confirm adding these message patterns to `mapApiError` in `lib/api/errors.ts`?

---

## 1. Proposed Files & Scope

| File | Purpose |
|---|---|
| `db/migrations/202612010008_booking_function.sql` | `public.create_job(...)` (`SECURITY DEFINER`, `up` + `down`) |
| `docs/ARCHITECTURE.md` | Document `create_job(...)` in the fixed DB functions table |
| `db/tests/009_booking.sql` | SQL tests for direct booking (`open` + Wave 1), drive booking (`queued_for_drive`), inactive service (`P0001`), non-collecting drive (`P0001`), unapproved member (`42501`), and worker/unset denial (`42501`) |
| `lib/config.ts` | Add `POLL_INTERVAL_MS = 3000` (`P-17`) |
| `lib/format.ts` | Shared `formatRupeesFromPaise()` / `formatRupees()` (`en-IN` ₹ formatting per `.agents/rules/frontend.md` line 14) |
| `lib/api/errors.ts` | Add `service_inactive` / `drive_skill_mismatch` -> `422 rule_violation` mappings |
| `lib/api/handlers/jobs.ts` | Add `createPostJobHandler`, `createGetMyJobsHandler` (and `createCancelJobHandler` if confirmed in Q5) |
| `app/api/jobs/route.ts` | `export const runtime = "nodejs"; export const POST = createPostJobHandler();` |
| `app/api/me/jobs/route.ts` | `export const runtime = "nodejs"; export const GET = createGetMyJobsHandler();` |
| *(Conditional per Q5)* `app/api/jobs/[id]/cancel/route.ts` | `export const runtime = "nodejs"; export const POST = createCancelJobHandler();` |
| `app/jobs/page.tsx` & `components/jobs/JobsList.tsx` | Customer jobs list + Book a Service CTA (loading/empty/error states) |
| `app/jobs/new/page.tsx` & `components/jobs/BookJobForm.tsx` | Server-loaded service catalog + booking form (`POST /api/jobs`) |
| `app/jobs/[id]/page.tsx` & `components/jobs/JobTracker.tsx` | Live status stepper polling `GET /api/jobs/[id]` every `3000` ms (pauses when hidden, stops on terminal) + assigned worker card (+ cancel sheet if Q5 approved) |
| `tests/unit/booking.test.ts` | Unit tests for `createJobBodySchema`, coordinate validation, money formatting, and new `mapApiError` cases |
| `tests/integration/booking-api.test.ts` | Live Postgres integration tests for `POST /api/jobs`, `GET /api/me/jobs`, price tampering immunity, `403`/`409`/`422`, and anti-leakage |
| `tests/e2e/booking.spec.ts` | Playwright E2E across 320, 360, 390, 768, 1024, 1440 + axe WCAG 2.2 AA audit + full booking journey |

---

## 2. Backend & Security Invariants

1. **Strict Zod 4 validation:**
   - `location: z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })`
   - `service_id: z.uuid()`, `service_address?: z.string().trim().min(1).max(500)`, `flat_id?: z.uuid()`, `drive_id?: z.uuid()`, `scheduled_for?: z.iso.datetime()`, `before_photo_path?: z.string().min(1)`.
   - Rejects unknown fields (`base_price`, `final_price`, `customer_id`, `status`) with `400 validation_failed`.
2. **Server-side rate-card pricing & PostGIS order:**
   - `create_job()` computes `base_price` exclusively from `public.services.base_rate` and constructs geography with `public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::geography`.
3. **Photo key verification:**
   - Any saved `before_photo_path` must pass `verifyUploadedObject()` (`lib/storage.ts`) before persisting.
4. **No secret/PII leakage:**
   - Responses omit `arrival_otp_hash`, `users.phone`, `kyc_provider_ref`, and `provider_fund_account_id`; `GET /api/me/jobs` & `GET /api/jobs/[id]` return `Cache-Control: no-store`.
5. **Reusing prior tasks:**
   - Reuses T05 `advance_wave()` inside `create_job()` for direct bookings, T04 `transition_job()` for cancellation, T06 error/validation helpers & `GET /api/jobs/[id]`, and T07 `verifyUploadedObject()`.

---

## 3. UI & Design System Rules (`DESIGN.md`)

- Built strictly with tokens from `app/tokens.css` (colors: `primary`, `on-primary`, `secondary`, `tertiary`, `tertiary-container`, `on-tertiary`, `neutral`, `surface`, `border`, `success*`, `warning*`, `danger*`, `disabled*`; typography: `text-h1`, `text-h1-lg`, `text-h2`, `text-h3`, `text-body-md`, `text-body-sm`, `text-label-lg`, `text-label-sm`, `text-money`; spacing: `xs..2xl`, `tap-min`; radii: `sm|md|lg|full`).
- Zero hardcoded hex colors, numeric spacing (`p-4`, `gap-4`), default palette classes, default font sizes, or `100vh` (verified by `guard-hardcoded.mjs`).
- Interactive controls `>= 48px` (`min-h-tap-min`), 3px tertiary focus ring (`focus-visible`), minimum `16px` input text (`text-body-md`), mobile-first single column expanding at `md`/`lg`, zero horizontal scroll at 320px–1440px, and status colors always paired with icon + text label.
- Polling in `JobTracker.tsx` uses `POLL_INTERVAL_MS` (`3000`), pauses on `document.visibilityState === "hidden"`, and stops cleanly on terminal statuses.

---

## 4. Verification Plan

1. **`npm run db:reset` + `npm run db:types` + `npm run db:test`**:
   - Applies `202612010008_booking_function.sql`, passes `001`–`009` SQL suites and Vitest Postgres integration suite (`tests/integration/booking-api.test.ts` + all prior suites).
2. **`npm run check`**:
   - Passes `design:lint` (0 errors), token drift check, `guard-hardcoded.mjs`, `tsc --noEmit`, `eslint .`, and unit tests (`tests/unit/booking.test.ts` + all prior unit suites).
3. **`npm run e2e`**:
   - Runs `tests/e2e/booking.spec.ts` + `tests/e2e/shell.spec.ts` across viewports `320, 360, 390, 768, 1024, 1440` with zero horizontal scroll, `>= 44px` touch targets, zero console errors, zero serious/critical axe WCAG 2.2 AA violations, and verified customer booking flow.

---

> **Waiting for your answers to Q1–Q6 and confirmation with the exact words: `APPROVED T08 PLAN`**
