# Plan: T12 — Payment Attempt (`POST /api/jobs/[id]/pay`), Webhook Handler (`POST /api/webhooks/[provider]`), & SQL State/Ledger Functions

**Task id:** T12  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T12), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300002_init_schema.sql` (`payments`, `warranty_holds`, `payouts`, `webhook_events`), `202611300004_rls_policies_and_views.sql`, `202612010009_worker_flows.sql`, `202612010011_money_split.sql`, `lib/config.ts`, `lib/money.ts`, `lib/format.ts`, `lib/auth.ts`, `lib/db.ts`, `lib/env.ts`, `lib/api/errors.ts`, `types/database.ts`  
**Provisional defaults used:** P-01 (`48` warranty hours), P-02 (`8000` / `800` / `1200` bps), P-05 (split applies to `visit_fee`), P-07 (`society_admin_commission` out of `platform_gross_fee`), P-16 (transaction-local `app.user_id`/`app.role`; system mode via `withSystem()`)  
**Open decisions affecting T12:** `O-01` (Payment gateway & payout provider — explicitly required by `TASKS.md` T12), `O-05` (GST & gateway fee treatment)

---

## Ambiguities, Schema Checks, Open Decisions & Questions before Code

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **no packages will be installed and no SQL or code will be written until you answer Q1–Q6 and reply `APPROVED T12 PLAN`.**

### Q1 (`O-01` Open Decision — Blocking): Payment Gateway Provider & Adapter Architecture (`lib/payments/`)
- `docs/TASKS.md` line 19 states T12 *"Needs O-01 answered"*, and `docs/DECISIONS.md` marks `O-01 Payment gateway and payout provider` as Open (no default).
- **Proposed architecture (`PaymentGateway` interface + Razorpay implementation using Node built-in `crypto`, zero new npm packages):**
  - Keep a clean provider-agnostic interface in `lib/payments/gateway.ts`:
    - `createOrder({ paymentId, jobId, attemptNumber, amountPaise, currency: "INR" }) -> Promise<GatewayOrder>`
    - `verifyAndParseWebhook({ rawBody, headers, secret }) -> VerifiedWebhookEvent | null` (uses `crypto.createHmac("sha256", ...)` + `crypto.timingSafeEqual`)
  - Ship default provider **`razorpay`** (`POST /api/webhooks/razorpay` -> unsupported `[provider]` slugs return `404 not_found`):
    - Order creation in local/test runs returns a deterministic offline Razorpay-shaped order (`{ id: "order_<...>", amount: amountPaise, currency: "INR", receipt: paymentId }`) when live Razorpay API credentials (`RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`) are unset (fail-closed or live Basic Auth HTTP `POST https://api.razorpay.com/v1/orders` if credentials are configured!).
    - Webhook handler verifies `x-razorpay-signature` against raw body bytes using `PAYMENT_WEBHOOK_SECRET` (or `RAZORPAY_WEBHOOK_SECRET`) via `crypto.timingSafeEqual`, **strictly failing closed with HTTP `400 bad signature` / `401` if unset, missing, or mismatched**.
- **Questions:**
  1. Confirm adopting **Razorpay** behind a provider-agnostic `PaymentGateway` adapter (`lib/payments/`) for `O-01` (and recording this in `docs/DECISIONS.md`), or name an alternate provider?
  2. Confirm server env var names in `lib/env.ts` / `.env.example` (keep `getRuntimeEnv()` requiring `DATABASE_URL` only; add `getPaymentEnv()` with `RAZORPAY_WEBHOOK_SECRET`, optional `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` so webhook endpoints fail closed if secret is unset while non-payment routes still run without merchant secrets)?
  3. Confirm zero new npm packages are needed (pure Node `node:crypto` + `fetch`).

### Q2 (`O-05` Open Decision): `gateway_fee` & `gst_amount` on Capture
- `docs/DECISIONS.md` keeps `O-05` ("GST and tax treatment of the platform fee and gateway fee") open.
- Schema columns `payments.gateway_fee` and `payments.gst_amount` default to `0` (`NOT NULL DEFAULT 0`).
- **Confirm leaving `gateway_fee = 0` and `gst_amount = 0` in T12** (unless explicitly supplied by a verified future fee calculation once `O-05` is decided), while preserving `platform_net_revenue = platform_gross_fee - gateway_fee - gst_amount - society_admin_commission` cleanly?

### Q3 (Exact DB Schema Names & Optional `gateway_order_id` Column):
Notice actual migrated column & enum names in `202611300002_init_schema.sql` / `types/database.ts`:
- `webhook_events`: uses column **`external_event_id`** (`UNIQUE (provider, external_event_id)`), NOT `provider_event_id`.
- `payment_status` enum: **`'pending' | 'paid' | 'failed' | 'refunded'`** — NOT `'succeeded'`! We will use `'paid'::public.payment_status` strictly per the schema enum.
- Meanwhile `payments` currently has `gateway_txn_id varchar UNIQUE` (set on payment capture/failure webhook), and NO `gateway_order_id` column.
- **Question:** For `POST /api/jobs/[id]/pay` returning `201 { payment_id, gateway_order }` (`API_CONTRACTS.md`):
  - **Option A (No migration change to `payments` columns):** Send `payment_id` + `job_id` in `gateway_order.receipt` / `notes` (`order_...` derived/created by `PaymentGateway`), and match webhooks primarily by `payment_id` (plus `gateway_txn_id`).
  - **Option B (Add `gateway_order_id varchar UNIQUE` to `public.payments` in migration `012`):** Persist `gateway_order_id` alongside `attempt_number` so webhook events containing only `order_id` + `gateway_txn_id` can also resolve the exact `payments` row cleanly!
- **Which option (`A` or `B`) do you approve?** *(Option B makes real Razorpay `payment.captured` webhooks resolvable even when merchant `notes` are absent.)*

### Q4 (T12 vs T13 Boundary — `payouts` Queueing Inside `apply_payment_success` & `payout_accounts`):
- `docs/ARCHITECTURE.md` describes `apply_payment_success(payment_id)` as: *"Creates the warranty hold, queues payouts, transitions the job."*
- `docs/TASKS.md` separates **T12** (*"Payment attempt and webhook handler | Duplicate webhook changes nothing; retry creates attempt 2"*) from **T13** (*"Payout queue with deterministic idempotency keys | Repeating the same call never creates a second payout (test)"*).
- Furthermore, `payouts.payout_account_id` is nullable (`REFERENCES public.payout_accounts(id)`), whereas `payouts.recipient_user_id` is `NOT NULL` and `payouts.amount CHECK (amount > 0)`. Look up default verified payout account if one exists (else `NULL`, pending payout account onboarding), skip creating zero-amount rows (`amount > 0`), and use deterministic T11 keys (`{payment_id}:worker_initial`, `{payment_id}:society_admin_commission`) with `ON CONFLICT DO NOTHING`!
- **Question:** Should T12's `apply_payment_success(payment_id)` enqueue initial `worker_initial` (+ `society_admin_commission` for drive jobs when `> 0`) `payouts` rows right now (leaving dispatch/rework payout processing to T13), **OR** should T12 strictly create `warranty_holds` + transition to `'paid_initial'` and defer inserting `payouts` rows to T13?

### Q5 (Retry & Concurrent Capture Behavior):
1. When `customer` calls `POST /api/jobs/[id]/pay` while `jobs.status === 'work_completed'` and the latest `payments` row is still `'pending'` (e.g. accidental double-tap before webhook): should `create_payment_attempt()` reuse and return the existing `'pending'` attempt (idempotent, same `payment_id` & `attempt_number`), creating `attempt_number + 1` **only** once prior attempts are `'failed'` (after `work_completed` or `payment_failed -> work_completed` Transition 24)?
2. On **`payment_failed` -> `work_completed`**: `STATE_MACHINE.md` Transition 24 runs as `'customer'` on retry (`POST /api/jobs/[id]/pay`). So inside `create_payment_attempt(job_id)`, if `v_job.status = 'payment_failed'`, atomically call `transition_job(job_id, 'work_completed', ...)` before inserting `attempt_number + 1`!
3. If `apply_payment_success(payment_id)` is called when the job already reached `'paid_initial'` (e.g., two webhooks with *different* `external_event_id`s referencing the same `payment_id` or `job_id`): return idempotently (`already_paid`) with zero duplicate `warranty_holds`, zero duplicate `payouts`, and zero duplicate `job_events`, **or** raise conflict? *(Contract says webhook always returns `200` after signature check and dedupe; returning structured no-op `{ outcome: 'already_paid' }` ensures concurrent distinct-event webhooks for one payment stay 100% safe and return HTTP `200`!)*
4. Confirm updating `transition_job()` Transition 22 (`work_completed -> paid_initial`) or setting `jobs.warranty_expires_at = COALESCE(v_job.completed_at, now()) + make_interval(hours => ...)` alongside `warranty_holds.release_at` per `STATE_MACHINE.md` line 34!

### Q6 (UI Scope for T12):
- `docs/TASKS.md` T12 focuses on *"Payment attempt and webhook handler"*, with no Customer payment gateway checkout UI required (especially since `O-01` checkout SDK is external).
- **Question:** Confirm whether T12 should remain backend/API/SQL + integration/unit tests only (plus existing `npm run e2e` regression check), OR also add a "Pay / Retry Payment" trigger button on Customer `/jobs/[id]` (`JobTracker.tsx`) that calls `POST /api/jobs/[id]/pay`?

---

## 1. Proposed Files & Scope (`docs/TASKS.md` T12 + `docs/API_CONTRACTS.md` + `docs/ARCHITECTURE.md`)

| File | Purpose |
|---|---|
| `db/migrations/202612010012_payments_and_webhooks.sql` | SQL functions `create_payment_attempt(p_job_id)`, `record_webhook_event(...)`, `apply_payment_success(...)`, and `apply_payment_failure(...)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, owned by `giggs_owner`; `create_payment_attempt` granted to `giggs_app`, server-only webhook functions callable cleanly inside `withSystem()` / `giggs_app` unset-actor checks!) *(Note: wait — double-check grant model on server-only functions: in `db/migrations`, `withSystem()` connects as `giggs_app` with `app.user_id`/`app.role` unset, just like `expire_stale()`/`advance_wave(NULL)`! So `GRANT EXECUTE ... TO giggs_app` is required on `record_webhook_event`, `apply_payment_success`, `apply_payment_failure` while each function STRICTLY verifies `app_user_id() IS NULL AND app_role() IS NULL` -> `42501` if any customer/worker calls it!)* |
| `docs/ARCHITECTURE.md`, `docs/DECISIONS.md` (+ `docs/schema.dbml` if Q3=B) | Document webhook/payment functions (and `O-01` resolution if confirmed) |
| `db/tests/013_payments_and_webhooks.sql` | SQL tests covering `create_payment_attempt` (direct & society, `work_completed` & `payment_failed` retry `attempt_number = 2`, `already paid` conflict, role denials), `record_webhook_event` dedupe + actor denial (`42501`), `apply_payment_success` (`payments.status = 'paid'`, `warranty_holds` `release_at = completed_at + 48h`, `jobs.warranty_expires_at`, `paid_initial` transition), and `apply_payment_failure` (`payment_failed` transition) |
| `lib/env.ts`, `.env.example` | Optional `getPaymentEnv()` validating `RAZORPAY_WEBHOOK_SECRET` (non-secret commented placeholder in `.env.example`) |
| `lib/payments/gateway.ts`, `lib/payments/razorpay.ts` | Provider-agnostic `PaymentGateway` interface + Razorpay HMAC-SHA256 webhook verifier (`crypto.timingSafeEqual` on raw request body) & order creator |
| `lib/api/handlers/payments.ts` | `createPayJobHandler` (`POST /api/jobs/[id]/pay`) and `createWebhookHandler` (`POST /api/webhooks/[provider]`) |
| `app/api/jobs/[id]/pay/route.ts` | `export const runtime = "nodejs"; export const POST = createPayJobHandler();` |
| `app/api/webhooks/[provider]/route.ts` | `export const runtime = "nodejs"; export const POST = createWebhookHandler();` |
| `lib/api/errors.ts` | Map `already_paid` -> `409 conflict`, `bad_signature` -> `400 validation_failed` (per `API_CONTRACTS.md` line 18: `400 bad signature`) |
| `tests/unit/payments.test.ts` | Unit tests for raw-body HMAC signature verification, tampered payload / wrong signature / missing secret rejection, malformed JSON, and unsupported provider handling |
| `tests/integration/payments-api.test.ts` | Live Postgres integration tests (`giggs_app_local`, `assertLocalDbUrl`) proving: `create_payment_attempt` uses `final_price` / `base_price` + `compute_payment_split`, duplicate pending click idempotency, failure -> retry `attempt_number = 2`, bad signature HTTP `400` without touching DB, replay webhook + concurrent `Promise.all` webhook deliveries yield strictly 1 `'paid_initial'` transition, 1 `warranty_holds` row, and 0 duplicate payouts, plus `already paid` `409` |

---

## 2. Money, Webhook & Concurrency Invariants

1. **Authoritative Server Split:** `create_payment_attempt(p_job_id)` locks `public.jobs` `FOR UPDATE`, derives `total_amount = COALESCE(final_price, base_price)`, reads society `commission_bps` if `drive_id IS NOT NULL`, calls T11 `public.compute_payment_split(...)` with `MONEY_CONFIG` bps, and inserts `payments` (`status = 'pending'`). Client sends `none` (zero amounts).
2. **Webhook Raw-Body Verification (`POST /api/webhooks/[provider]`):** Reads `await request.text()` once, verifies HMAC-SHA256 with `crypto.timingSafeEqual` BEFORE opening any Postgres connection/transaction; rejects bad/missing signatures with HTTP `400` matching `API_CONTRACTS.md` line 18 (`400 bad signature`).
3. **System-Context Dedupe & Replay Protection:** Runs inside `withSystem()` (`app.user_id`/`app.role` unset, `giggs_app` cannot read/write `webhook_events` directly). Calls `record_webhook_event(provider, external_event_id, event_type, payload)` (`INSERT ... ON CONFLICT (provider, external_event_id) DO NOTHING RETURNING id`). Replay or already-processed events return HTTP `200` with zero side effects; `processed_at = now()` is written only after handling succeeds.
4. **Concurrency-Safe Capture:** `apply_payment_success()` locks `public.jobs` (`FOR UPDATE`) BEFORE `public.payments` (`FOR UPDATE`), prevents double-capture even across distinct `external_event_id`s, updates `payments.status = 'paid'::public.payment_status`, sets `gateway_txn_id`, creates `warranty_holds` (`release_at = COALESCE(completed_at, now()) + 48 hours`), calls `transition_job(job_id, 'paid_initial')` + sets `jobs.warranty_expires_at`, and updates `webhook_events.processed_at = now()`.

---

## 3. Verification Plan

1. **`npm run db:reset` + `npm run db:types` + `npm run db:test`**: Applies `202612010012_payments_and_webhooks.sql`, passes `001`–`013` SQL tests and all Vitest Postgres integration suites (`tests/integration/payments-api.test.ts` including concurrent `Promise.all` duplicate webhook capture race + retry `attempt_number = 2`).
2. **`npm run check`**: Passes `design:lint`, token drift check, `guard-hardcoded.mjs`, `tsc --noEmit`, `eslint .`, and unit tests (`tests/unit/payments.test.ts` + prior unit suites).
3. **`npm run e2e`**: Runs full regression E2E suite cleanly (plus booking/worker/revisions).

---

> **Waiting for your answers to Q1–Q6 and confirmation with the exact words: `APPROVED T12 PLAN`**
