# Money rules

- The source of truth is `docs/MONEY_FLOW.md`. Implement exactly its split, rounding, and idempotency rules.
- All amounts are computed server-side in integer paise. The client sends no amounts.
- `payments.total_amount` equals the agreed price: `jobs.final_price` if set, otherwise `jobs.base_price`.
- Rounding: hold and platform fee are rounded half-up to the paisa; the worker receives the remainder, so the three parts always sum to the total.
- Payout idempotency keys are deterministic from the business event (see `docs/MONEY_FLOW.md`). Never use a random value or a timestamp.
- A warranty hold row exists only after a payment succeeds.
- The hold release and a warranty claim both lock the `warranty_holds` row with `FOR UPDATE` before deciding.
- A webhook that was already processed returns 200 and changes nothing.
- Every money function has unit tests using the worked examples in `docs/MONEY_FLOW.md`, plus a retry test showing a repeated call does not pay twice.
- Do not hardcode rates. Read the bps snapshot on the payment row and the society's `commission_bps`.
