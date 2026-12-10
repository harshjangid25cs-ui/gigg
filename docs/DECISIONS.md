# Decisions

Provisional defaults are binding until the owner changes them. Use them, and mention them in your summary. Open items have no default: stop and ask.

## Decided
- D-01 Pricing uses a fixed rate card (`services`), not dynamic distance pricing.
- D-02 Stack: Next.js, Neon Postgres with PostGIS, Cloudflare R2 for files. The browser never connects to the database.
- D-03 Job statuses and tables are exactly those in `docs/schema.dbml`.
- D-04 Query layer and driver: Kysely on the standard `pg` Pool (the same driver locally and on Neon). Use Kysely's sql template for PostGIS and for calling the SQL functions. Run route handlers on the Node.js runtime, not Edge. No ORM (no Prisma, no Drizzle), because the business rules live in SQL functions. Migrations: plain SQL files with dbmate (P-20). Types: kysely-codegen against the local Docker database after db:reset, written to types/database.ts (never hand-edit it; map PostGIS geography columns to a small custom type, never `any`). Connections: DATABASE_URL (runtime, role giggs_app, Neon pooled connection string) and MIGRATION_DATABASE_URL (migrations, role giggs_owner, Neon direct connection), both validated with zod.
- D-05 `users.id` type (unblocking T01 while keeping `O-03` open): `users.id` is `uuid primary key default gen_random_uuid()` owned by Giggs, independent of whichever auth provider is chosen in `O-03`. External auth subject mapping will be added when `O-03` is resolved.
- D-06 Neon branch & local test isolation (resolves O-15): Neon `dev` branch created; migrations are never run against production. All local T01 work and tests run strictly against the local Docker PostGIS container on port 5433 (enforced by `assert-local-db`). Neon runtime login roles will be created via SQL inheriting `giggs_app` (never via the Neon Console UI) so they never receive `neon_superuser`.
- D-07 Dispatch treatment of unrated new workers (resolves O-08): Unrated verified workers (`rating_count = 0`) are eligible starting in Wave 2+ (`wave > 1 AND rating_count = 0`). Wave 1 requires rated workers meeting the Wave 1 minimum rating.
- D-08 Payment gateway and payout provider (resolves O-01): **Razorpay** behind a provider-agnostic `PaymentGateway` adapter (`lib/payments/`) using signed webhooks and deterministic idempotency keys. When live Razorpay API credentials (`RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`) are unset in local/dev environments, order creation returns offline deterministic Razorpay-shaped orders; webhook verification always fails closed when `RAZORPAY_WEBHOOK_SECRET` is unset or invalid.
- D-09 Unused warranty hold on rework below hold amount (resolves O-07): When `rework_cost < warranty_holds.amount`, the unused hold remainder stays retained by the Giggs platform (`platform_topup = 0`, zero secondary payout to the original worker). Only `rework_cost > warranty_holds.amount` records `platform_topup = rework_cost - warranty_holds.amount`.
- D-10 WhatsApp OTP auth & signed session cookie (resolves O-03): Authentication uses a 6-digit phone OTP (`+91` Indian mobile numbers, 5-minute TTL, 30s resend cooldown with rollback on delivery failure, hourly rate cap, and 5-attempt lockout) backed by keyed HMAC-SHA256 digests in `public.otp_challenges` and an external `OtpTransportProvider` (`WhatsAppWorkerOtpProvider` over `WA_WORKER_URL` + `Bearer WA_WORKER_SECRET` with a 10s timeout, plus an offline/test adapter for local/CI runs). Verified logins resolve/create `public.users` (`uuid` per D-05), set authoritative DB-stored `role` (`public.app_role`) via server-side onboarding (`'customer'` or `'worker'` only), and issue the HMAC-SHA256 `HttpOnly` `giggs_session` cookie.
- D-11 Worker KYC & skill approval (resolves O-09): `super_admin` approves/rejects worker KYC (`worker_profiles.kyc_status`, `aadhaar_last4`) and assigns/updates `worker_skills` (`standard` | `heavy`) from the Company Admin console (`/admin`), backed by `SECURITY DEFINER` SQL functions (`admin_review_worker_kyc`) and `super_admin` RLS on `worker_skills`.
- D-12 Company Admin console (`/admin`) & live `platform_settings`: A dedicated `super_admin` console at `/admin` provides full control over services & skills, worker KYC & skills, user role assignments (`customer`, `worker`, `society_admin`, `super_admin`), societies & flats, live webapp/business settings (`platform_settings` singleton: branding, city, hero copy, announcement banner, maintenance mode, booking/drive toggles, poll interval, dispatch wave config, payment split BPS, warranty hours, WhatsApp OTP template), WhatsApp OTP sender linking/number switching, and platform ledger oversight (jobs, payments, payouts, refunds).
- D-13 Standalone WhatsApp OTP Sender Worker (`wa-worker/`) & Postgres session persistence: Giggs includes the persistent Node.js WhatsApp linked-device worker (`wa-worker/`) with optional Postgres-backed session sync (`public.wa_session_files`, owner-only, RLS locked against `giggs_app`) so `super_admin` can link, test, disconnect, or switch the active OTP sender phone number anytime from `/admin` or `/ops`.
- D-14 Direct UPI QR & UTR payment gateway + live admin pricing controls (hardened fail-closed): In addition to Razorpay (`D-08`), Giggs supports zero-fee Direct UPI QR + 12-digit UTR checkout configured live in `platform_settings` (`merchant_upi_vpa`, `merchant_payee_name`, `active_payment_gateway` = `auto | direct_upi_utr | razorpay`, `upi_auto_confirm` enforced `false`, `upi_adjustment_bps` in `-5000..+5000`) and editable via `/admin`. All QR payable amounts are computed server-side in integer paise (`COALESCE(jobs.final_price, jobs.base_price)` adjusted by `upi_adjustment_bps`, plus optional `super_admin` pre-payment job price override via `admin_set_job_price()`). Submitting a 12-digit UTR enforces uniqueness and leaves the payment strictly `'pending'` (`upi_verification_status = 'pending_verification'`) with zero payouts or warranty holds until `super_admin` verifies (`admin_verify_upi_payment('verified')`, settling via internal private helper `_internal_apply_payment_success()`) or rejects (`'rejected'`, transitioning `payment_failed`).

## Provisional defaults
- P-01 Warranty window is 48 hours (some copy said 36; use 48).
- P-02 Split is 80% worker, 8% warranty hold, 12% platform, and the numbers 60 and 40 in the original sketch are rupees on a 500 job.
- P-03 A worker claims a whole drive, not individual flats.
- P-04 A worker who cancels before arrival on an on-demand job returns it to `open`; drive jobs go to `cancelled_by_worker`.
- P-05 The split applies to the visit fee when a revised quote is rejected.
- P-06 `price_revisions.proposed_amount` is the new total price, not a delta.
- P-07 Admin commission is a percentage of the total, paid out of the platform fee.
- P-08 Web app first; no native apps.
- P-09 Warranty rework is assigned manually by ops.
- P-10 Dispatch wave values in `ARCHITECTURE.md` are starting values to tune.
- P-11 A failed rework becomes a dispute (one claim per job).
- P-12 Retention is 90 days after `closed`.
- P-13 No raw phone numbers between customer and worker; use in-app messages.
- P-14 Scheduler is an external trigger calling `POST /api/internal/tick` every minute. `pg_cron` is not used because it runs inside the database compute and does not run while the compute is suspended.
- P-15 `auto_assigned` status is unused in v1.
- P-16 Identity reaches the database as transaction-local settings `app.user_id` and `app.role`; runtime role `giggs_app`, migration role `giggs_owner`.
- P-17 v1 delivers updates by polling every 3 seconds (no realtime service).
- P-18 `advance_wave` is called from the customer's job poll and from the minute tick.
- P-19 Local and CI tests use Docker Postgres + PostGIS; staging and previews use Neon branches.
- P-20 Migrations are plain SQL files applied by `dbmate`.
- P-21 Presigned URL expiry is 300 seconds for both upload and download; uploads allow `image/jpeg`, `image/png`, `image/webp`.
- P-22 Styling is Tailwind CSS, with the theme generated from `DESIGN.md` by `npx @google/design.md export --format tailwind`.
- P-23 Version 1 ships a light theme only; dark mode needs a `DESIGN.md` update first.

## Open (no default): stop and ask
- O-02 KYC provider
- O-03 (resolved: see D-10 above)
- O-04 Maps provider
- O-05 GST and tax treatment of the platform fee and gateway fee
- O-06 Cancellation fee after a worker is assigned
- O-08 (resolved: see D-07 above)
- O-09 (resolved: see D-11 above)
- O-10 SOS delivery path (who is notified and how)
- O-11 Masked calling, if ever added
- O-12 Hosting platform (decides runtime limits and which scheduler can call the tick)
- O-14 Realtime or push upgrade beyond polling, including notifying a worker whose app is closed
