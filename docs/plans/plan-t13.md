# Plan: T13 — Payout Queue, Deterministic Idempotency Keys, Dispatch & Webhook Settlement

**Task id:** T13  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T13), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `docs/PRD.md`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300001_init_extensions_and_roles.sql`, `202611300002_init_schema.sql` (`payout_accounts`, `payouts`, `warranty_holds`, `webhook_events`), `202611300004_rls_policies_and_views.sql` (`payout_accounts`/`payouts` RLS), `202612010012_payments_and_webhooks.sql`, `lib/config.ts`, `lib/money.ts`, `lib/env.ts`, `lib/auth.ts`, `lib/db.ts`, `lib/api/cron-auth.ts`, `lib/api/handlers/tick.ts`, `lib/api/handlers/payments.ts`, `lib/payments/gateway.ts`, `lib/payments/razorpay.ts`, `app/api/internal/tick/route.ts`, `app/api/webhooks/[provider]/route.ts`, `tests/integration/polling-api.test.ts`  
**Provisional defaults used:** P-01 (`48` warranty hours), P-02 (`8000` / `800` / `1200` bps), P-07 (society commission from platform fee), P-14 (external `/api/internal/tick` scheduler), P-16 (transaction-local `app.user_id`/`app.role`; system mode via `withSystem()`)  
**Decided choices referenced:** `D-04` (`pg` Pool + Kysely, Node.js runtime, dbmate SQL migrations), `D-08` (Razorpay behind `PaymentGateway` adapter)

---

## 1. Exact Scope from `docs/TASKS.md` (T13), `docs/API_CONTRACTS.md`, and `docs/MONEY_FLOW.md`

### Reused Modules (Zero Duplication)
- **T04 (`transition_job`) & T12 (`apply_payment_success`, `record_webhook_event`, `mark_webhook_event_processed`)**: Preserve canonical state transitions and signed webhook deduplication/audit trail.
- **T06 (`POST /api/internal/tick` + `lib/api/cron-auth.ts` `assertCronAuthorized`)**: Extend existing bearer-protected cron endpoint inside `withSystem()`.
- **T08 (`defaultSessionVerifier`)**: Preserved unchanged (`null -> 401`).
- **T11 (`lib/money.ts`)**: Reuse `workerInitialPayoutKey`, `warrantyHoldReleaseKey`, `societyAdminCommissionKey`, `reworkWorkerPayoutKey`, and `MONEY_CONFIG` directly.
- **T12 (`PaymentGateway` / `RazorpayPaymentGateway`)**: Extend existing gateway interface and Razorpay adapter in `lib/payments/`.

### Proposed Files & Responsibilities
| File | Responsibility |
|---|---|
| `db/migrations/202612010013_payout_queue.sql` | Adds canonical idempotent `enqueue_payout(...)`, system-only `claim_queued_payouts(...)`, `mark_payout_dispatch_result(...)`, and `apply_payout_webhook(...)` (all `SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO giggs_app` with strict actor/role checks); updates `apply_payment_success` cleanly via `CREATE OR REPLACE FUNCTION` to delegate initial payout inserts to `enqueue_payout(...)` |
| `docs/ARCHITECTURE.md` | Documents the T13 payout queue SQL functions cleanly in the fixed function registry |
| `db/tests/014_payout_queue.sql` | SQL tests proving: repeating `enqueue_payout(...)` across all 4 `payout_type`s creates strictly 1 row; non-system callers get `42501` on dispatch/settlement functions; missing `payout_account_id` is safely skipped; `claim_queued_payouts()` ignores `processing`/`paid` rows; `apply_payout_webhook()` settles `processing -> paid`/`failed` idempotently |
| `lib/env.ts`, `.env.example` | Adds optional `RAZORPAYX_ACCOUNT_NUMBER` to `paymentEnvSchema` + commented placeholder in `.env.example` (never exposed under `NEXT_PUBLIC_`; `getRuntimeEnv()` unchanged) |
| `lib/payments/gateway.ts`, `lib/payments/razorpay.ts` | Adds `createPayout(...)` (forwarding `X-Payout-Idempotency: idempotencyKey`; deterministic offline `pout_<hmac>` when live RazorpayX creds are unset; live HTTP `POST https://api.razorpay.com/v1/payouts` when configured) and parses RazorpayX `payout.processed`, `payout.failed`, and `payout.reversed` webhooks cleanly |
| `lib/payments/payout-dispatcher.ts` | Shared server helper `dispatchQueuedPayouts({ dbClient, gateway, envSource, limit })` that claims batches in `withSystem()`, handles missing `payout_account_id` gracefully without crashing the batch, dispatches outside long DB locks, passes deterministic T11 keys, and records `processing`/`provider_ref` cleanly |
| `lib/api/handlers/tick.ts` | Extends `createTickHandler()` (`POST /api/internal/tick`) to run `dispatchQueuedPayouts()` alongside `advance_wave`, returning `{ steps: { advance_wave: ..., payouts: ... } }` |
| `lib/api/handlers/payments.ts` | Extends `createWebhookHandler()` (`POST /api/webhooks/[provider]`) to settle `payout.processed` / `payout.failed` / `payout.reversed` inside the deduplicated `withSystem()` transaction |
| `tests/unit/payouts.test.ts` | Unit tests covering `X-Payout-Idempotency` header generation, RazorpayX payout webhook HMAC verification + payload parsing (`payout.processed`, `payout.failed`, `payout.reversed`), missing-account skip resilience, and fail-closed signature rejection |
| `tests/integration/payout-queue.test.ts` | Live Postgres integration tests (`giggs_app_local`, `assertLocalDbUrl`) proving: repeated `enqueue_payout` / `apply_payment_success` creates strictly 1 payout; double/concurrent `POST /api/internal/tick` never dispatches a second payout; `payout_account_id IS NULL` rows stay `queued` without crashing sibling payouts; later verified `payout_accounts` binding + dispatch succeeds cleanly; `provider_fund_account_id` is never exposed to clients or `giggs_app` direct SELECTs |

---

## 2. Concurrency, Money & Security Invariants

1. **Deadlock-Free Lock Order:** Every SQL function mutating `public.payouts` resolves `job_id` first (without locking `payouts` first) and acquires `SELECT ... FROM public.jobs WHERE id = ... FOR UPDATE` BEFORE locking/updating `public.payouts`, `public.warranty_holds`, or `public.warranty_claims`. Batch claim (`claim_queued_payouts`) locks candidate jobs/payouts deterministically (`ORDER BY py.created_at, py.id` + `SKIP LOCKED`) so concurrent `/api/internal/tick` runs cannot double-claim or deadlock.
2. **Short Transactions (Network Outside Locks):** `dispatchQueuedPayouts()` commits the `'queued' -> 'processing'` claim transaction BEFORE calling the external RazorpayX HTTP API (`.agents/rules/database.md` rule 15: never hold DB locks across network calls), then persists `provider_ref` / `'failed'` in a fast follow-up `mark_payout_dispatch_result()` transaction.
3. **Deterministic Idempotency Keys (`docs/MONEY_FLOW.md`):**
   - `worker_initial` -> `{payment_id}:worker_initial`
   - `warranty_hold_release` -> `{payment_id}:warranty_hold_release`
   - `society_admin_commission` -> `{payment_id}:society_admin_commission`
   - `rework_worker` -> `{claim_id}:rework_worker`
   Enforced both in SQL (`UNIQUE (idempotency_key)`, `idx_unique_core_payout`, `idx_unique_rework_payout`) and at RazorpayX HTTP boundary (`X-Payout-Idempotency`).
4. **Hold Release Boundary (T13 vs T14):** T13 prepares the shared idempotent `enqueue_payout()` path (including `warranty_hold_release` and `rework_worker` keys), while `release_warranty_hold()` + `file_warranty_claim()` (and their `jobs FOR UPDATE` -> `warranty_holds FOR UPDATE` race) remain in T14 per `docs/TASKS.md` (unless you direct otherwise in Q2).
5. **Sensitive Columns & Role Boundaries:**
   - `giggs_app` lacks `SELECT` on `payout_accounts.provider_fund_account_id` (`202611300002` column grant). Only `SECURITY DEFINER` `claim_queued_payouts()` (asserting `app_user_id() IS NULL AND app_role() IS NULL`) reads `provider_fund_account_id` inside `withSystem()` strictly to call the gateway adapter; it is never logged or returned in HTTP responses.
   - `users.phone`, `arrival_otp_hash`, `kyc_provider_ref`, and `webhook_events` are never exposed to any client.
   - Route handlers remain `export const runtime = "nodejs"` (`D-04`), validate inputs via strict Zod 4 schemas, and return `Cache-Control: no-store`.

---

## 3. Verification Plan

1. **`npm run db:reset` + `npm run db:types` + `npm run db:test`**: Applies `202612010013_payout_queue.sql`, passes `001`–`014` SQL tests and all Vitest Postgres integration suites (`tests/integration/payout-queue.test.ts`, double-tick idempotency, concurrent tick race, unverified account skipping).
2. **`npm run check`**: Passes `design:lint` (0 errors), token drift, hardcoded-values guard, `tsc --noEmit`, `eslint .`, and all unit suites (`tests/unit/payouts.test.ts`).
3. **`npm run e2e`**: Runs the full Playwright E2E regression suite cleanly.

---

## 4. Questions & Decisions Needed Before Code

1. **New SQL Function Names (`docs/ARCHITECTURE.md`):** Because `docs/ARCHITECTURE.md` fixes SQL function names ("do not rename or add others without asking"), please confirm adding:
   - `public.enqueue_payout(p_job_id, p_payout_type, p_recipient_user_id, p_amount, p_payment_id, p_claim_id)`
   - `public.claim_queued_payouts(p_limit)`
   - `public.mark_payout_dispatch_result(p_payout_id, p_status, p_provider_ref)`
   - `public.apply_payout_webhook(p_payout_id, p_provider_ref, p_status, p_idempotency_key)`
   (plus updating `apply_payment_success` in `013` to call `enqueue_payout`) and documenting them in `docs/ARCHITECTURE.md`.
2. **T13 vs T14 Scope Boundary (Hold Release & Tick):** Confirm keeping `release_warranty_hold()` and `file_warranty_claim()` (48h hold release vs last-second claim race) strictly in **T14** per `docs/TASKS.md`, while wiring `dispatchQueuedPayouts()` into `POST /api/internal/tick` (`steps.payouts`) now in **T13**?
3. **RazorpayX Config & Offline Settlement Behavior:**
   - Confirm adding optional `RAZORPAYX_ACCOUNT_NUMBER` to `paymentEnvSchema` / `.env.example` for live RazorpayX `POST /v1/payouts` calls (`Basic Auth` with `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`).
   - When live RazorpayX credentials are unset (offline/dev mode): confirm whether dispatching a queued payout should generate a deterministic offline `provider_ref` (`pout_<hmac>`) and leave status at `'processing'` until a `payout.processed` / `payout.failed` webhook arrives (**mirroring real async RazorpayX behavior**), or settle directly to `'paid'` in offline mode?
4. **Missing Verified `payout_account_id` & `'failed'` Payouts:**
   - When a queued payout has `payout_account_id IS NULL`, confirm having `claim_queued_payouts()` automatically bind a newly-verified default `payout_accounts` row (`is_verified = true`, `ORDER BY is_default DESC, created_at ASC`) if one now exists for `recipient_user_id`, and otherwise skip it cleanly (`skipped_unverified`, keeping `status = 'queued'`) without failing the batch.
   - Confirm keeping `'failed'` payouts untouched by subsequent `/api/internal/tick` runs (no automatic re-dispatch without explicit retry/resolution).
5. **No New Public Endpoints or UI in T13:** `docs/API_CONTRACTS.md` has no `/payouts` or `/payout-accounts` endpoints and `docs/TASKS.md` T13 lists no UI. Confirm keeping T13 backend/SQL/tick/webhook + tests only (with a full `npm run e2e` regression pass).

---

> **Stopped before installing packages or writing any SQL or code. Reply with your answers to Q1–Q5 and the exact words: `APPROVED T13 PLAN`**
