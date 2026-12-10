# State machine

Only `transition_job()` changes `jobs.status`. Any transition not in the table is forbidden. Every transition is logged to `job_events` by trigger (actor null means system).

Statuses: `queued_for_drive`, `open`, `auto_assigned`, `assigned`, `arrived_on_site`, `price_revision_pending`, `in_progress`, `work_completed`, `payment_failed`, `paid_initial`, `warranty_claim_under_review`, `rework_in_progress`, `disputed`, `closed`, `expired`, `cancelled_by_customer`, `cancelled_by_worker`, `worker_no_show`.

`auto_assigned` is not used in v1. Do not write code that sets it.
Terminal statuses: `closed`, `expired`, `cancelled_by_customer`, `cancelled_by_worker`.

## Job transitions
| # | From | To | Actor | Guard | Side effects |
|---|---|---|---|---|---|
| 1 | (new) | `open` | customer | service active, valid location | wave 1 offers |
| 2 | (new) | `queued_for_drive` | approved member | drive is `collecting` | none |
| 3 | `queued_for_drive` | `assigned` | system | drive claimed | set `worker_id`, `claimed_at` |
| 4 | `queued_for_drive` | `expired` | system | drive expired or cancelled | none |
| 5 | `queued_for_drive` | `cancelled_by_customer` | customer | before drive assigned | none |
| 6 | `open` | `assigned` | worker | atomic claim wins | worker_id, claimed_at, OTP hash |
| 7 | `open` | `expired` | system | `expires_at` passed | notify customer |
| 8 | `open` | `cancelled_by_customer` | customer | any time | none |
| 9 | `assigned` | `arrived_on_site` | worker | correct arrival OTP | none |
| 10 | `assigned` | `cancelled_by_customer` | customer | before arrival | cancellation fee: see DECISIONS open item |
| 11 | `assigned` | `open` | worker | on-demand job and `expires_at` in future | clear worker, new wave, count worker cancellation |
| 12 | `assigned` | `cancelled_by_worker` | worker | drive job, or `expires_at` passed | count worker cancellation |
| 13 | `assigned` | `worker_no_show` | system | arrival grace elapsed | count worker no-show |
| 14 | `worker_no_show` | `open` | system | on-demand and `expires_at` in future | clear worker, new wave |
| 15 | `worker_no_show` | `expired` | system | otherwise | notify customer |
| 16 | `arrived_on_site` | `in_progress` | worker | none | none |
| 17 | `in_progress` | `price_revision_pending` | worker | creates a pending `price_revisions` row | notify customer |
| 18 | `price_revision_pending` | `in_progress` | customer | approves | `final_price` = approved `proposed_amount` |
| 19 | `price_revision_pending` | `work_completed` | customer | rejects | `final_price` = service `visit_fee`; `completed_at` set |
| 20 | `in_progress` | `work_completed` | worker | `after_photo_path` set | `completed_at` set; payment requested |
| 21 | `in_progress` | `disputed` | customer or worker | reason required | creates `disputes` row |
| 22 | `work_completed` | `paid_initial` | system or ops (Direct UPI verified) | payment webhook or verified Direct UPI UTR | warranty hold created; payouts queued; `warranty_expires_at` = `completed_at` + warranty hours |
| 23 | `work_completed` | `payment_failed` | system | payment failure webhook | none |
| 24 | `payment_failed` | `work_completed` | customer | retry | new payment attempt |
| 25 | `payment_failed` | `disputed` | customer or ops | reason required | creates dispute |
| 26 | `paid_initial` | `warranty_claim_under_review` | customer | hold `held`, before `release_at`, no existing claim | creates claim |
| 27 | `paid_initial` | `closed` | system | `release_at` passed, no claim | hold released to original worker; channel closed |
| 28 | `warranty_claim_under_review` | `rework_in_progress` | ops | claim approved, rework worker assigned | hold marked `forfeited_for_rework` |
| 29 | `warranty_claim_under_review` | `closed` | ops | claim rejected | hold released to original worker; channel closed |
| 30 | `rework_in_progress` | `closed` | ops | rework confirmed | rework payout; platform top-up if cost exceeds hold |
| 31 | `rework_in_progress` | `disputed` | any party | failed rework (one claim per job) | creates dispute |
| 32 | `disputed` | `closed` | ops | resolution recorded | refund or payout per resolution |
| 33 | `paid_initial` | `payment_failed` | ops | invalid Direct UPI UTR rejected before payouts process / claim filed | un-disbursed `queued` payouts & `held` warranty hold removed; `warranty_expires_at` cleared |

Ratings: the customer may rate once, only when status is `paid_initial` or `closed`.

## Drive states
`collecting` -> `open` (admin closes collection, or collection deadline) -> `assigned` (worker claims) -> `in_progress` (scheduled date starts) -> `completed` (every drive job terminal).
`collecting` or `open` -> `expired` (past `expires_at`). Any pre-`completed` state -> `cancelled` (admin).
Only `claim_drive()` moves `open` -> `assigned`.

## Invariants
- A job has at most one `worker_id` at a time.
- `worker_id` is set only in transitions 3, 6 and cleared only in 11, 14.
- `final_price` is set only in transitions 18, 19.
- A claim and a hold release can never both succeed for one job (see `MONEY_FLOW.md`).
