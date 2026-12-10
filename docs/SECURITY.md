# Security and RLS matrix

Roles: `customer` (C), `worker` (W), `society_admin` (A), `super_admin` (O for ops). The role comes from the verified server session and reaches the database as the transaction-local setting `app.role`. R = read, I = insert, U = update, D = delete, none = no access. Browsers never connect to the database, so the matrix applies to the runtime role `giggs_app` through RLS, grants, and function checks. "Server" means a `SECURITY DEFINER` function; `giggs_app` has no direct grant.

| Table | C | W | A | O |
|---|---|---|---|---|
| users | R own | R own | R own | R all |
| otp_challenges | none (server only) | none (server only) | none (server only) | none (server only) |
| ops_audit_logs | none | none | none | R (writes via admin RPCs) |
| public_profiles (view: id, full_name) | R counterparties on shared jobs | R counterparties on shared jobs | R members of own society | R all |
| device_tokens | RIUD own | RIUD own | RIUD own | none |
| payout_accounts | R own, safe columns via view; writes server | R own (safe columns); writes via `upsert_my_payout_account()` | R own (safe columns); writes via `upsert_my_payout_account()` | R via `admin_list_payout_accounts()`; verifies via `admin_verify_payout_account()` (never exposes `provider_fund_account_id`) |
| worker_profiles | none (assigned worker's name and ratings via `assigned_worker_profiles` view) | R own; U availability and location via function | none | R all; kyc writes server |
| skills, services | R | R | R | RIUD |
| worker_skills | none | R own | none | RIUD |
| societies | R own society name | none | R own; U name and address | RIUD |
| flats | R own society | none | RIUD own society | RIUD |
| society_members | I own pending; R own | none | R and U (approve or reject) own society | RIUD |
| drives | R own society's collecting or open drives | R open drives, redacted; R full for the drive they claimed | RIUD own society | RIUD |
| jobs | R own; I via function | R only where `worker_id` is the actor; never open jobs | R own society's drive jobs via `society_drive_jobs` view (`service_id`, `status`, `flat_id`, `scheduled_for`); no direct `jobs` table read | R all |
| job_offers | none | R own (redacted open offers with service name via `worker_open_offers` view) | none | R all |
| job_messages | R on own job; I while channel open | same | none | R all |
| price_revisions | R own job; respond via function | I via function on own job; R own | none | R all |
| job_events | R own job | R own job | none | R all |
| payments | R own job | R amounts/status only via `worker_job_payments` view (zero direct `payments` read, zero `payer_vpa` / `utr_number` / `upi_rejection_reason`) | none | R all |
| warranty_holds | none | R own job | none | R all |
| payouts | none | R own | R own | R all |
| refunds | R own | none | none | R all |
| webhook_events | none | none | none | server only |
| warranty_claims | I via function; R own | R if original or rework worker | none | RIU |
| disputes | I; R own | I; R own | none | R and U |
| incidents | I; R own | I; R own | I; R own | RU |
| ratings | I once via function; R own | R own | none | R all |
| platform_settings | R (safe public/checkout fields via `get_public_platform_settings()`) | R | R | R; U via function |
| wa_session_files | none | none | none | none (read/write restricted strictly to `giggs_owner` and least-privilege `giggs_wa_session` role) |
| rate_limit_buckets | none (`check_rate_limit()` server function only) | none (`check_rate_limit()` server function only) | none (`check_rate_limit()` server function only) | none (`check_rate_limit()` server function only) |

Any write marked "via function" has no direct grant or policy for `giggs_app`.

## Rules
- Enable RLS on every table in the migration that creates it. Add allowed, denied, and unset-actor tests per role.
- Identity: every request runs in one transaction that first sets `app.user_id` and `app.role` with `set_config(name, value, true)`. Never a session-level `SET`. `app_user_id()` and `app_role()` return null when unset, and every policy and function then denies.
- Three database roles: `giggs_owner` (owns tables, views, and functions; used only by migrations), `giggs_app` (runtime; `EXECUTE` on functions, `SELECT` and limited writes as the matrix allows), and `giggs_wa_session` (least-privilege WhatsApp worker session role granted `SELECT, INSERT, UPDATE, DELETE` strictly on `public.wa_session_files` and zero other tables/functions).
- Authoritative live role revocation & session versioning: all authenticated routes validate signed session `tv` (`users.token_version`) and live `public.users.role` via `verify_live_session_state()`, immediately invalidating logged-out cookies (`POST /api/auth/logout`) and role-mutated sessions (`admin_set_user_role`).
- Upload magic-byte verification & EXIF stripping: R2 uploads verify real JPEG/PNG/WebP header magic bytes (`Range: bytes=0-15` after `HeadObjectCommand`) before database attachment, and client uploaders strip EXIF metadata via `<canvas>` prior to `PUT`.
- `SECURITY DEFINER` functions bypass RLS, so each checks the actor and role itself and sets `search_path = ''`.
- A worker never receives customer address, phone, or photos until holding the job. Offers expose service, approximate distance, offered price only.
- Phone numbers are never exposed to a counterparty. Contact is through `job_messages`.
- Files: private R2 bucket, object keys in tables, presigned URLs with short expiry issued only after checking the actor can read the owning row (`.agents/rules/storage.md`).
- `provider_fund_account_id`, `kyc_provider_ref`, `webhook_events` never reach any client.
- `DATABASE_URL`, `WA_SESSION_DATABASE_URL`, R2 credentials, `CRON_SECRET`, `OTP_HMAC_SECRET`, `ARRIVAL_OTP_SECRET`, `SESSION_SIGNING_SECRET`, and provider secrets live only in server environment variables.
- HTTP security headers (`X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `X-Frame-Options: DENY`, HTTPS `Strict-Transport-Security`, and per-request nonce `Content-Security-Policy` via `proxy.ts`) are enforced on responses.
- The role claim is set only by server code; `society_admin` is granted by ops.
- Aadhaar: store only `aadhaar_last4` and the KYC provider reference.
- Retention (provisional): delete photos (R2 objects and keys), messages, and incident locations 90 days after the job reaches `closed`, unless a dispute or incident is open.
