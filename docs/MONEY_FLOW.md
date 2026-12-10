# Money flow

All amounts below are rupees; code computes in integer paise. Defaults are provisional until confirmed (see DECISIONS).

## Split of one successful payment
Basis points are snapshotted on the `payments` row at creation (`worker_share_bps`, `warranty_hold_bps`, `platform_fee_bps`).
- Default: worker 8000 (80%), warranty hold 800 (8%), platform fee 1200 (12%).
- `warranty_hold = round_half_up(total * warranty_hold_bps / 10000)` to the paisa
- `platform_gross_fee = round_half_up(total * platform_fee_bps / 10000)` to the paisa
- `worker_initial_payout = total - warranty_hold - platform_gross_fee` (the worker takes the remainder)
- Constraint: `worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount`
- `warranty_holds.amount` must equal `payments.warranty_hold_amount`.
- The split applies to the visit fee too when a revised quote is rejected.

## Agreed price & Direct UPI QR adjustments
`base_job_amount` = `jobs.final_price` if set, else `jobs.base_price`. `final_price` becomes the approved `proposed_amount` (the new total, not a delta), the service `visit_fee` on rejection, or a pre-payment admin price adjustment set by `super_admin` via `admin_set_job_price()`. Amounts are never read from a customer payment request.

For `direct_upi_utr` payments, the server computes:
- `upi_adjustment_amount = round_half_up(base_job_amount * platform_settings.upi_adjustment_bps / 10000)` (negative = discount, positive = surcharge; clamped so payable stays strictly positive).
- `total_amount = base_job_amount + upi_adjustment_amount`, encoded into the NPCI `upi://pay` QR (`am=<rupees_2dp>`) and persisted on `payments.total_amount`.
- `compute_payment_split()` runs on that `total_amount` so `worker_initial_payout + warranty_hold_amount + platform_gross_fee = total_amount` remains exact.

All `direct_upi_utr` UTR submissions remain strictly `'pending'` (`upi_verification_status = 'pending_verification'`) on `work_completed` with zero `warranty_holds` or `payouts` until `super_admin` confirms the bank credit via `admin_verify_upi_payment('verified')` (or a signed payment webhook reconciles it). When `super_admin` rejects a submitted Direct UPI UTR (`admin_verify_upi_payment('rejected')`), `payments.status` becomes `'failed'` and the job transitions to `payment_failed` (any un-disbursed queued payouts/held holds on historical rows are cleared).

## Worked examples (use these as unit tests)
| Total | Hold (8%) | Platform (12%) | Worker |
|---|---|---|---|
| 500.00 | 40.00 | 60.00 | 400.00 |
| 333.33 | 26.67 | 40.00 | 266.66 |
| 499.99 | 40.00 | 60.00 | 399.99 |

## Society admin commission
Only for jobs with a `drive_id`. `society_admin_commission = round_half_up(total * societies.commission_bps / 10000)`, paid out of `platform_gross_fee`, not on top of the customer's price. Example: total 500.00 at 200 bps = 10.00.

## Platform net revenue
`platform_net_revenue = platform_gross_fee - gateway_fee - gst_amount - society_admin_commission`.
Illustration only, with assumed figures (gateway 10.00, GST 18% of the platform fee = 10.80; not tax advice, the real treatment is an open question): a 500.00 society job nets 60.00 - 10.00 - 10.80 - 10.00 = 29.20; a direct job nets 39.20. Real `gateway_fee` and `gst_amount` come from the provider and the tax decision, never from these numbers.

## Warranty hold lifecycle
- Created only by `apply_payment_success`, never for a failed attempt. `release_at` = `completed_at` + warranty hours (48 by default).
- No claim by `release_at`: `release_warranty_hold` pays the hold to the original worker (`payout_type = warranty_hold_release`), status `released_to_worker`.
- Claim approved: hold becomes `forfeited_for_rework` and funds the rework payout. If `rework_cost` exceeds the hold, the difference is `warranty_claims.platform_topup`. If `rework_cost` is below the hold, `platform_topup = 0` and the unused remainder stays retained by the Giggs platform (`docs/DECISIONS.md` D-09).
- Break-even rule of thumb: sustainable claim rate is about hold amount divided by average rework cost.

## Race between release and claim
Both `release_warranty_hold` and `file_warranty_claim` run `SELECT ... FROM warranty_holds WHERE job_id = $1 FOR UPDATE` first.
- Release proceeds only if hold status is `held`, `now() >= release_at`, and no claim exists.
- A claim is accepted only if hold status is `held` and `now() < release_at`.
One of them wins; never both.

## Idempotency keys (deterministic, never random)
| Operation | Key |
|---|---|
| Worker initial payout | `{payment_id}:worker_initial` |
| Hold release | `{payment_id}:warranty_hold_release` |
| Admin commission | `{payment_id}:society_admin_commission` |
| Rework payout | `{claim_id}:rework_worker` |
| Refund | `{payment_id}:refund` |

Also enforce unique `(payment_id, payout_type)` for `worker_initial`, `warranty_hold_release`, and `society_admin_commission`, and unique `claim_id` for `rework_worker`.

## Payments and webhooks
- Each attempt is a new `payments` row with `attempt_number`; `(job_id, attempt_number)` is unique.
- `gateway_txn_id` is unique so a duplicate callback cannot credit twice.
- Webhook order: verify signature, insert into `webhook_events` (unique `(provider, external_event_id)`); on conflict return 200 and stop; process in one transaction; set `processed_at` only on success.
- Refunds go in `refunds` with a deterministic key; the payment status becomes `refunded` only after the gateway confirms.
