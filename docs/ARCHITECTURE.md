# Architecture

## Components
- **Next.js app** (App Router): customer, worker, society admin, and ops screens, plus route handlers under `app/api`. This is the only thing that talks to the database and to R2.
- **Neon Postgres + PostGIS**: all state. Business rules live in SQL functions so each is one atomic call.
- **Cloudflare R2** (private bucket): photos and attachments. Browsers upload and download only through presigned URLs the server issues.
- **Auth provider**: OTP over `OtpTransportProvider` (`WhatsAppWorkerOtpProvider` / offline test adapter per D-10), signing the `giggs_session` HMAC-SHA256 `HttpOnly` cookie and passing the verified actor to Postgres.
- **Scheduler**: an external trigger calls `POST /api/internal/tick` every minute (see DECISIONS P-14). No in-database timers.
- **External services** (providers not chosen yet, see DECISIONS): payment gateway and payouts, KYC, maps, push notifications.

## How a request reaches the database
1. Route handler verifies the session and reads `user_id` and `role`.
2. It opens one transaction and runs `select set_config('app.user_id', <id>, true), set_config('app.role', <role>, true)` first, then the work. The `true` makes the settings transaction-local so nothing leaks to the next request on a pooled connection.
3. It calls one SQL function. The function reads the actor from `app_user_id()` and `app_role()`; it never takes the actor as a parameter.
4. Runtime uses role `giggs_app`. Migrations use `giggs_owner`, which owns the tables and functions.

## Database functions (names are fixed; do not rename or add others without asking)
| Function | Caller | What it does |
|---|---|---|
| `app_user_id()` | any | Returns the actor id from the transaction setting, null if unset |
| `app_role()` | any | Returns the actor role from the transaction setting, null if unset |
| `issue_otp_challenge(phone, code_hash, ttl_seconds, cooldown_seconds, max_per_hour)` | server only | Enforces 30s resend cooldown and hourly cap with row lock; stores keyed HMAC-SHA256 digest in `otp_challenges` |
| `clear_otp_cooldown_on_send_failure(phone, code_hash)` | server only | Rolls back cooldown/count when external OTP delivery fails so transient outages do not lock users out |
| `verify_otp_challenge(phone, code_hash, max_attempts)` | server only | Locks `otp_challenges`, enforces expiry and 5-attempt lockout, consumes valid OTP, and resolves/creates `public.users` with authoritative DB `role` |
| `complete_user_onboarding(full_name, role)` | customer, worker | Validates caller (`app_user_id()`), restricts initial onboarding to `'customer'` or `'worker'` once (`onboarded_at IS NULL`), and auto-creates pending `worker_profiles` for workers |
| `is_society_admin(society_id)` | any (RLS) | `SECURITY DEFINER` predicate breaking `societies` <-> `society_members` <-> `flats` RLS recursion; checks if caller administers the given society |
| `is_society_member(society_id, approved_only)` | any (RLS) | `SECURITY DEFINER` predicate checking whether caller has membership (`approved` only when flag is true) in the given society |
| `is_flat_in_admin_society(flat_id)` | any (RLS) | `SECURITY DEFINER` predicate checking whether caller administers the society owning the given flat |
| `create_job(service_id, lng, lat, service_address, flat_id, drive_id, scheduled_for, dispatch_config)` | customer | Validates active rate-card service (and approved society membership if drive), snapshots `base_price`, inserts job, and dispatches Wave 1 offers for direct bookings |
| `set_worker_availability(is_available, lng, lat)` | worker | Updates worker `is_available`, `last_seen_at`, and optional `location` after verifying `kyc_status = 'verified'` when going available |
| `transition_job(job_id, to_status, metadata)` | any allowed role | Validates the transition against `STATE_MACHINE.md`, applies it, trigger logs `job_events` |
| `propose_price_revision(job_id, proposed_amount, reason, photo_path)` | worker | Locks job `FOR UPDATE`, validates `in_progress` and no active pending revision, inserts `price_revisions`, and calls `transition_job(..., 'price_revision_pending')` |
| `respond_to_price_revision(revision_id, decision)` | customer | Locks job then revision `FOR UPDATE`, enforces `pending` status (`409` if already responded), and calls `transition_job` (`approve -> in_progress`, `reject -> work_completed`) |
| `claim_job(job_id, arrival_otp_hash)` | worker | Atomic first-claim-wins; increments `claim_seq` and resets OTP attempt counters |
| `set_job_arrival_otp_hash(job_id, claim_seq, arrival_otp_hash)` | worker | Stores server-derived SHA-256 arrival OTP hash atomically within the winning claim transaction |
| `record_arrival_otp_failure(job_id, max_attempts, lockout_seconds)` | worker | Atomically records a wrong OTP attempt and sets `arrival_otp_locked_until` on threshold without rolling back |
| `request_society_membership(society_id, flat_id)` | customer | Validates `flat_id` belongs to `society_id`, rejects duplicates (`already_requested`), inserts `pending` membership |
| `decide_society_membership(member_id, decision)` | society_admin | Locks membership `FOR UPDATE`, enforces society admin ownership (`42501`), moves `pending -> approved | rejected` |
| `create_society_drive(skill_id, scheduled_date, expires_at, society_id)` | society_admin | Verifies society ownership + active skill + future dates (`422 invalid_dates`), creates `collecting` drive with unique `share_link_token` |
| `open_society_drive(drive_id)` | society_admin, scheduler | Locks drive `FOR UPDATE`, enforces `collecting`, `expires_at > now()`, and `>= 1` queued job, transitions `collecting -> open` |
| `claim_drive(drive_id)` | worker | Atomic whole-drive claim: locks `drives` then `queued_for_drive` jobs `FOR UPDATE`, checks worker verification + skill level >= max required level, assigns all jobs and increments `claim_seq` in one transaction |
| `advance_wave(job_id)` | customer poll, scheduler | Idempotent: if the current wave has expired and the job is still `open`, create the next wave of offers (when `job_id` is NULL under system role, advances all eligible open jobs for the tick scheduler) |
| `create_payment_attempt(job_id)` | customer | Validates `work_completed` (or retries `payment_failed` via Transition 24), reuses an active `pending` attempt, computes amounts via `compute_payment_split`, and inserts the payment row |
| `set_payment_gateway_order_id(payment_id, gateway_order_id)` | customer | Attaches the server-created gateway order ID onto an active `pending` payment row |
| `compute_payment_split(total_amount, worker_share_bps, warranty_hold_bps, platform_fee_bps, society_commission_bps)` | server / internal | `IMMUTABLE` exact integer-paisa half-up split function matching `MONEY_FLOW.md` |
| `record_webhook_event(provider, external_event_id, event_type, payload)` | server only | Inserts the event; returns whether it was new and whether it was already processed |
| `apply_payment_success(payment_id, gateway_txn_id, warranty_hours)` | server only | Locks job then payment, creates warranty hold, queues deterministic payouts, transitions job to `paid_initial` |
| `apply_payment_failure(payment_id, gateway_txn_id)` | server only | Locks job then payment, marks pending payment `failed`, transitions job to `payment_failed` |
| `mark_webhook_event_processed(event_id)` | server only | Sets `webhook_events.processed_at = now()` after transaction success |
| `enqueue_payout(job_id, payout_type, recipient_user_id, amount, payment_id, claim_id)` | server / internal | Locks job `FOR UPDATE`, builds deterministic `idempotency_key` (`MONEY_FLOW.md`), attaches default verified `payout_account_id` if present, and inserts/deduplicates `payouts` via `ON CONFLICT DO NOTHING` |
| `claim_queued_payouts(limit)` | server / scheduler | Binds newly verified `payout_accounts`, locks eligible `'queued'` rows (`FOR UPDATE SKIP LOCKED`), marks `'processing'`, and returns payout + `provider_fund_account_id` for server dispatch (counting skipped unverified rows) |
| `mark_payout_dispatch_result(payout_id, status, provider_ref)` | server / scheduler | Locks job then payout `FOR UPDATE`, stores `provider_ref` (`'processing'`) or marks `'failed'` monotonically after external gateway call |
| `apply_payout_webhook(payout_id, provider_ref, status, idempotency_key)` | server only | Locks job then payout `FOR UPDATE`, transitions `'processing'`/`'queued'` to `'paid'`/`'failed'` with `processed_at = now()`, preserving monotonic idempotency once `'paid'` |
| `release_warranty_hold(job_id)` | scheduler | Locks `jobs` (`FOR UPDATE` for single job, `FOR UPDATE SKIP LOCKED` when `job_id` is `NULL` in tick sweep), verifies `paid_initial` + `held` + `release_at <= now()` + no claim exists, releases hold to `released_to_worker`, queues `warranty_hold_release` payout, and transitions job to `closed` (`channel_closed_at` set) |
| `file_warranty_claim(job_id, reason, photo_key)` | customer | Locks `jobs` then `warranty_holds` (`FOR UPDATE`), verifies `paid_initial` + `held` + `now() < release_at` + single claim per job, creates claim, and transitions job to `warranty_claim_under_review` |
| `decide_warranty_claim(claim_id, decision)` | ops | Locks job then claim/hold `FOR UPDATE`; `approve` marks claim `approved`, `reject` releases hold via `enqueue_payout(..., 'warranty_hold_release', ...)` and transitions job to `closed` |
| `assign_warranty_rework(claim_id, worker_id)` | ops | Locks job then claim/hold `FOR UPDATE`, verifies KYC-verified worker + skill level >= required_level, marks hold `forfeited_for_rework`, assigns `rework_worker_id`, and transitions job to `rework_in_progress` |
| `complete_warranty_rework(claim_id, rework_cost)` | ops | Locks job/claim/hold `FOR UPDATE`, computes `platform_topup` (`D-09`), enqueues deterministic `rework_worker` payout via `enqueue_payout`, resolves claim, and transitions job to `closed` |
| `open_job_dispute(job_id, reason, evidence_paths)` | customer, worker, ops | Locks job `FOR UPDATE`, validates transition 21/25/31 & `dispute_evidence` keys, creates `disputes` row, and transitions job to `disputed` |
| `resolve_dispute(dispute_id, resolution, refund_amount, forfeit_hold)` | ops | Locks job/dispute/hold `FOR UPDATE`, settles held warranty holds (refund/forfeit vs worker release), inserts deterministic `'queued'` refund (`{payment_id}:refund`), resolves dispute, and closes job |
| `file_incident(incident_type, job_id, description, lng, lat)` | any | Validates coordinates & job participation when `job_id` is present (`42501` otherwise), inserts `incidents` row (external SOS delivery deferred under `O-10`) |
| `update_incident_status(incident_id, status)` | ops | Locks incident `FOR UPDATE` and transitions `open` -> `investigating` or `resolved` |
| `submit_rating(job_id, score, comment)` | customer | Locks job then worker profile, enforces `paid_initial`/`closed` + paid payment + single rating (`409` duplicate), inserts rating row |
| `update_worker_rating_on_insert()` | trigger | `AFTER INSERT ON ratings`: locks `worker_profiles` and updates exact `rating_count` & `avg_rating` in the same transaction |
| `post_job_message(job_id, body, attachment_path)` | customer, worker | Locks job `FOR SHARE`, enforces party ownership (including approved rework worker) + open channel (`422 channel_closed` if closed/terminal or unassigned), inserts into `job_messages` |
| `expire_stale()` | scheduler | Expires open jobs, queued drive jobs, drives, stale offers |

## Dispatch
1. Booking inserts a job (`open`) and wave 1 offers in one transaction.
2. Eligible workers: `is_available`, `kyc_status = 'verified'`, `last_seen_at` within the freshness window, skill matches the service, `skill_level >= services.required_level`, within the wave radius, rating at or above the wave minimum.
3. Offers are rows in `job_offers` with `expires_at`. Workers see only a redacted offer (`worker_open_offers` view): service, approximate distance, price. Customers polling an assigned job read the worker's name and ratings via the `assigned_worker_profiles` view.
4. Wave config (provisional starting values, tune with pilot data): wave 1 radius 3000 m, min rating 4.0, ttl 30 s; wave 2 radius 6000 m, min rating 3.5, ttl 60 s; the final wave repeats every 60 s until the job expires.
5. Job `expires_at` for on-demand is `created_at + 3 hours`.
6. Delivery in v1 is polling: workers poll `GET /me/offers`, customers poll `GET /jobs/{id}`, every 3 seconds while the screen is open. The customer's poll calls `advance_wave`, and the minute tick calls it as a backstop.

## Claim (the concurrency-critical path)
`claim_job(job_id)` runs in one transaction:
1. Check the actor has a `sent`, unexpired offer for this job and is still eligible.
2. `UPDATE jobs SET status='assigned', worker_id=<actor>, claimed_at=now() WHERE id=<job> AND status='open' RETURNING *`.
3. Zero rows: mark the actor's offer `already_taken`, return conflict. One row: mark the offer `accepted`, mark other offers `already_taken`, create the arrival OTP (store only the hash), return the full job.
4. Exactly one caller can win. This must be proven by the concurrency test in `TASKS.md`.

## Drive claim
`claim_drive(drive_id)`: `UPDATE drives SET status='assigned', claimed_by_worker_id=<actor>, claimed_at=now() WHERE id=<drive> AND status='open' RETURNING *`. On success, in the same transaction, move every job of that drive from `queued_for_drive` to `assigned` with `worker_id` set. A trigger or check enforces `services.skill_id = drives.skill_id` for drive jobs.

## Files (R2)
- Flow: client asks `POST /uploads/presign` -> server checks role, job, state -> returns a presigned PUT -> client uploads straight to R2 -> client sends the object key with the next action (for example `complete`) -> server HEADs the object and checks prefix, type, size -> saves the key.
- Reading: client asks `POST /files/sign-read` with a key -> server finds the row that owns the key, checks the actor can read that row -> returns a presigned GET.
- Rules are in `.agents/rules/storage.md`.
- Server env vars (`getStorageEnv()`): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`. Endpoint is strictly `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` with `region: "auto"` and checksum calculation/validation set to `"WHEN_REQUIRED"`.
- One-time bucket setup: private bucket; API token scoped to this bucket; apply strictly this CORS rule on the bucket (do not widen `AllowedOrigins` or `AllowedMethods`):
  ```json
  [
    {
      "AllowedOrigins": ["https://<APP_ORIGIN>"],
      "AllowedMethods": ["PUT", "GET"],
      "AllowedHeaders": ["Content-Type"],
      "MaxAgeSeconds": 3600
    }
  ]
  ```

## Scheduled work (`POST /api/internal/tick`, every minute, bearer-secret protected, idempotent)
- Every tick: `expire_stale()`, `advance_wave` for open jobs, no-show check, `release_warranty_hold(NULL)` for holds past `release_at`, `dispatchQueuedPayouts` for eligible queued payouts.
- Periodic / daily: retention cleanup. Delete R2 objects past the retention window, then clear the keys and old message and incident data.
- Each step is safe to run twice. The tick returns what it did so a missed minute can be audited.

## Environments
- Local and CI: Postgres + PostGIS in Docker for `db:reset` and `db:test` (deterministic, no cold starts).
- Staging and preview: Neon branches. Every migration must also apply cleanly on a branch.
- Neon compute may suspend when idle, so the first query after a pause can be slower. Nothing may depend on in-database timers.

## Configuration
All tunables (wave config, freshness window, no-show grace, retention days, warranty hours, split bps, presign TTLs, upload max bytes, poll interval) live in one shared config module and the payment row's bps snapshot. Never inline them.

## Contact and privacy
No raw phone numbers are exposed between customer and worker in v1. They talk through in-app job messages. Messages close when the job channel closes.
