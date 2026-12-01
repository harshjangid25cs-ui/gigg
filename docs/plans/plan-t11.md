# Plan: T11 — Money Split Function, Worked-Example & Rounding Edge-Case Verification

**Task id:** T11  
**Docs read:** `AGENTS.md`, `DESIGN.md`, `docs/TASKS.md` (T11), `docs/ARCHITECTURE.md`, `docs/API_CONTRACTS.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/MONEY_FLOW.md`, `docs/DECISIONS.md`, `docs/PRD.md`, `docs/schema.dbml`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `.agents/rules/money.md`, `.agents/rules/storage.md`, `.agents/rules/frontend.md`, `.agents/skills/add-api-route/SKILL.md`  
**Existing code inspected:** `db/migrations/202611300002_init_schema.sql` (`payments`, `warranty_holds`, `payouts`, `refunds`), `lib/config.ts`, `lib/format.ts`, `types/database.ts`  
**Provisional defaults used:** P-01 (`48` warranty hours), P-02 (`8000` bps worker, `800` bps warranty hold, `1200` bps platform gross fee), P-05 (split applies to `visit_fee` when a revised quote is rejected), P-07 (`society_admin_commission` paid out of `platform_gross_fee`)  
**Open decisions checked:** `O-01` (payment gateway — deferred to T12), `O-05` (GST/tax treatment — left `0` per schema defaults), `O-07` (excess hold after rework — T14/T17)

---

## Ambiguities, Missing Functions & Open Decisions (Questions before Code)

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **no SQL or code will be written until you answer Q1–Q5 and reply `APPROVED T11 PLAN`.**

### Q1 (Confirm Scope): Strictly `docs/TASKS.md` T11 Scope (`Money split function`)
- `docs/TASKS.md` defines **T11** as: *"Money split function | Unit tests for every worked example in MONEY_FLOW.md plus rounding edge cases"*.
- Neither `docs/TASKS.md` T11 nor `docs/API_CONTRACTS.md` adds HTTP routes or UI changes for T11 (payment attempts and webhooks are T12, blocked by `O-01`; payouts are T13; chat messages have no UI/API task in T11).
- **Confirm scoping T11 strictly to the money split + idempotency key helpers (no new API routes, UI changes, or `job_messages` chat endpoints)?**

### Q2 (Architecture Choice): TypeScript + PostgreSQL `compute_payment_split` vs TypeScript-only
- `docs/ARCHITECTURE.md` keeps business rules inside atomic SQL functions (`create_payment_attempt` in T12 inserts `payments` in Postgres), while `.agents/rules/money.md` mandates integer-paisa arithmetic and worked-example unit tests.
- Choose between:
  - **Option A (Recommended — Both Node `lib/money.ts` and Postgres `public.compute_payment_split(...)`):**
    - Add integer-paisa pure helpers in `lib/money.ts` (`roundHalfUpBpsPaise`, `computePaymentSplitPaise`, idempotency key formatters).
    - Add matching `public.compute_payment_split(p_total_amount numeric(10,2), p_worker_share_bps int, p_warranty_hold_bps int, p_platform_fee_bps int, p_society_commission_bps int DEFAULT 0)` in `db/migrations/202612010011_money_split.sql` (`IMMUTABLE`, `STRICT`, owned by `giggs_owner`, `GRANT EXECUTE TO giggs_app`) so T12's `create_payment_attempt()` reuses it directly, and document it in `docs/ARCHITECTURE.md`.
    - Add SQL parity tests (`db/tests/012_money_split.sql`) + integration parity check proving Node & Postgres agree down to every paisa.
  - **Option B (TypeScript-only):** Implement `lib/money.ts` + `lib/config.ts` and unit tests only; defer SQL split helper to T12.
- **Which option (`A` or `B`) do you approve?**

### Q3 (`O-05` Tax/GST & Society Commission Bounds):
- `docs/MONEY_FLOW.md` defines:
  - `warranty_hold = round_half_up(total * warranty_hold_bps / 10000)`
  - `platform_gross_fee = round_half_up(total * platform_fee_bps / 10000)`
  - `worker_initial_payout = total - warranty_hold - platform_gross_fee`
  - For society drive jobs (`drive_id IS NOT NULL`): `society_admin_commission = round_half_up(total * societies.commission_bps / 10000)`, paid out of `platform_gross_fee`.
- Note `O-05` (GST & gateway fee treatment) is open, so `gateway_fee` and `gst_amount` stay out of the split computation (defaulting to `0` on `payments`).
- **Confirm rejecting invalid BPS inputs cleanly:**
  1. Require `workerShareBps >= 0`, `warrantyHoldBps >= 0`, `platformFeeBps >= 0` with `workerShareBps + warrantyHoldBps + platformFeeBps === 10000`.
  2. Require `totalPaise > 0` (`payments` splits agreed non-zero totals; `visit_fee` on reject is also positive).
  3. Reject `societyCommissionBps < 0` or `societyCommissionBps > platformFeeBps` (or `societyAdminCommissionPaise > platformGrossFeePaise`) so `society_admin_commission` can never exceed `platform_gross_fee`!
- **Confirm these validation guards?**

### Q4 (Shared Config `MONEY_CONFIG` & Idempotency Keys):
- Per `docs/ARCHITECTURE.md` line 85, all split tunables must live in `lib/config.ts`.
- **Confirm adding `MONEY_CONFIG`** (`workerShareBps: 8000`, `warrantyHoldBps: 800`, `platformFeeBps: 1200`, `defaultSocietyCommissionBps: 200`, `warrantyHours: 48`) to `lib/config.ts`, plus the 5 deterministic key builders from `docs/MONEY_FLOW.md` (`{payment_id}:worker_initial`, `{payment_id}:warranty_hold_release`, `{payment_id}:society_admin_commission`, `{claim_id}:rework_worker`, `{payment_id}:refund`) to `lib/money.ts`?

### Q5 (Verification Scope):
- Since T11 introduces no UI or route handlers, confirm verification covers:
  1. `npm run check` (`tests/unit/money.test.ts` covering `500.00`, `333.33`, `499.99`, `visit_fee` `120.00`, `200` bps society commission `10.00`, `1` paisa / odd-paisa / half-up tie boundary `0.5` -> `1` vs banker's rounding, large rupee amounts, invariant sum checks, invalid BPS/total rejections, and deterministic idempotency keys).
  2. If Option A is chosen in Q2: `npm run db:reset`, `npm run db:types`, and `npm run db:test` (`db/tests/012_money_split.sql` + `tests/integration/money-parity.test.ts` verifying DB `CHECK` constraint compliance and exact TS/Postgres parity).
  3. Re-running existing `npm run e2e` suite as regression verification (no new browser UI E2E needed for pure split logic).

---

## 1. Proposed Files & Scope (`docs/TASKS.md` T11)

| File | Purpose |
|---|---|
| `lib/config.ts` | Add `MONEY_CONFIG` (`workerShareBps: 8000`, `warrantyHoldBps: 800`, `platformFeeBps: 1200`, `defaultSocietyCommissionBps: 200`, `warrantyHours: 48`) |
| `lib/format.ts` | Reuse existing `rupeesToPaise` / `formatRupeesFromPaise`; add `paiseToDecimalString` (`numeric(10,2)` formatter without floating-point drift) |
| `lib/money.ts` | Pure integer-paisa `roundHalfUpBpsPaise`, `computePaymentSplitPaise`, `resolveAgreedJobTotalPaise`, and deterministic idempotency key helpers (`workerInitialPayoutKey`, `warrantyHoldReleaseKey`, `societyAdminCommissionKey`, `reworkWorkerPayoutKey`, `refundIdempotencyKey`) |
| *(If Q2=A)* `db/migrations/202612010011_money_split.sql` | `public.compute_payment_split(...)` SQL function (`IMMUTABLE`, integer-paisa / exact `NUMERIC` round-half-up) (`up` + `down`) |
| *(If Q2=A)* `docs/ARCHITECTURE.md` | Document `compute_payment_split(...)` in DB functions table |
| *(If Q2=A)* `db/tests/012_money_split.sql` | SQL assertions for all 3 worked examples, `500.00` society commission (`10.00`), rounding edge cases, and invalid BPS rejections |
| `tests/unit/money.test.ts` | Comprehensive unit tests for every `docs/MONEY_FLOW.md` worked example, exact `.5` paisa half-up ties, remainder-sum invariant (`1..1000` paise sweep), invalid BPS/negative totals, and deterministic idempotency keys |
| *(If Q2=A)* `tests/integration/money-parity.test.ts` | Verifies 100% parity between TypeScript `computePaymentSplitPaise` and Postgres `public.compute_payment_split` + `payments` table `CHECK` constraint |

---

## 2. Backend & Money Invariants

1. **Zero Floating-Point Money Math:** `roundHalfUpBpsPaise` uses exact integer `BigInt` arithmetic (`(BigInt(totalPaise) * BigInt(bps) + 5000n) / 10000n`) so large rupee totals and `.5`-paisa ties never suffer IEEE-754 rounding drift.
2. **Exact Remainder Assignment:** `workerInitialPayoutPaise = totalPaise - warrantyHoldPaise - platformGrossFeePaise`, guaranteeing `worker + hold + platform === total` for every positive integer amount and valid BPS tuple (`workerShareBps + warrantyHoldBps + platformFeeBps === 10000`), matching the `payments` table `CHECK` constraint.
3. **Deterministic Idempotency Keys (`MONEY_FLOW.md` lines 44–52):** Keys depend exclusively on UUIDs (`{payment_id}:...` or `{claim_id}:...`), validated strictly with `z.uuid()`, never random UUIDs or timestamps.

---

> **Waiting for your answers to Q1–Q5 and confirmation with the exact words: `APPROVED T11 PLAN`**
