# API contracts (v1)

Base path `/api`. JSON in and out. The server verifies the session (provider per DECISIONS O-03) and takes the actor and role from it, never from the request. Do not add an endpoint that is not listed without asking.

Error shape for every failure: `{ "error": { "code": "<snake_case>", "message": "<human text>" } }`.
Common codes: `400 validation_failed`, `401 unauthenticated`, `403 forbidden`, `404 not_found`, `409 conflict`, `422 rule_violation`, `429 rate_limited`.

| Method and path | Role | Request | Success | Errors |
|---|---|---|---|---|
| `POST /auth/send-otp` | public | `phone` | 200 `{ok, expires_in_seconds, resend_after_seconds}` | 400 invalid phone; 429 cooldown or hourly limit; 502 delivery failed |
| `POST /auth/verify-otp` | public | `phone`, `otp` | 200 `{user: {id, full_name, role}, needs_onboarding}` + `Set-Cookie: giggs_session` | 400 invalid/expired/missing OTP; 429 `too_many_attempts` |
| `POST /auth/onboarding` | C, W | `full_name`, `role` (`customer` \| `worker`) | 200 `{user: {id, full_name, role, onboarded_at}}` + refreshed `giggs_session` | 401; 403 privileged role rejected; 409 already onboarded |
| `POST /auth/logout` | any | none | 200 `{ok: true}` + cleared `giggs_session` | none |
| `GET /ops/whatsapp` | O | none | 200 `{state, workerOnline, status, phone, qrDataUrl, pairingCode}` | 401; 403 |
| `POST /ops/whatsapp` | O | `{action: "link_qr" \| "link_pairing" \| "logout" \| "test_send", ...}` | 200 worker state/result | 400; 401; 403; 503 worker offline |
| `POST /jobs` | C | `service_id`, `location {lat,lng}`, `service_address?`, `flat_id?`, `drive_id?`, `scheduled_for?`, `before_photo_path?` | 201 `{job_id, status, expires_at}` | 403 not approved member for drive; 409 drive not collecting; 422 service inactive |
| `POST /jobs/{id}/cancel` | C, W | `reason` | 200 `{status}` | 409 transition not allowed |
| `POST /jobs/{id}/claim` | W | none | 200 job (full) | 403 not eligible; 409 `already_taken` |
| `POST /jobs/{id}/arrive` | W | `otp` | 200 `{status}` | 422 `wrong_otp` |
| `POST /jobs/{id}/revisions` | W | `proposed_amount` (new total), `reason`, `photo_path?` | 201 `{revision_id}` | 409 transition not allowed |
| `POST /revisions/{id}/respond` | C | `decision` approve or reject | 200 `{status, revision_status, final_price}` | 409 already responded |
| `POST /jobs/{id}/complete` | W | `after_photo_path` | 200 `{status}` | 422 photo required |
| `POST /jobs/{id}/pay` | C | none | 201 `{payment_id, gateway_mode, gateway_order, checkout_key_id?, direct_upi?}` | 409 already paid; 422 gateway disabled |
| `POST /jobs/{id}/pay-upi` | C | `{utr_number, payer_vpa?}` | 200 `{payment_id, status: "pending", job_status: "work_completed", upi_verification_status: "pending_verification", utr_number, auto_confirmed: false}` | 400 invalid 12-digit UTR; 403 not customer; 409 duplicate UTR / already paid; 429 `rate_limited` |
| `POST /webhooks/{provider}` | provider | provider payload | 200 always after signature check and dedupe | 400 bad signature |
| `POST /jobs/{id}/warranty-claims` | C | `reason`, `claim_photo_path?` | 201 `{claim_id}` | 409 hold already released or claim exists |
| `POST /jobs/{id}/ratings` | C | `score` 1-5, `comment?` | 201 `{rating_id, job_id, score, comment, created_at}` | 409 already rated; 422 job not payable-complete |
| `POST /jobs/{id}/disputes` | C, W | `reason`, `evidence_paths?` or `evidence_photo_path?` | 201 `{dispute_id}` | 409 transition not allowed |
| `POST /incidents` | any | `incident_type`, `job_id?`, `description?`, `location?` | 201 `{incident_id}` | 403 not on job; 422 invalid location; 429 `rate_limited` |
| `GET /payout-accounts` | W, A | none | 200 `{accounts}` (never `provider_fund_account_id`) | 401; 403 |
| `POST /payout-accounts` | W, A | `{upi_vpa?, account_holder_name, account_last4?}` | 201 `{account}` | 400; 401; 403 |
| `POST /societies/{id}/members` | C | `flat_id` | 201 `{member_id, status: "pending"}` | 409 already requested |
| `POST /members/{id}/decision` | A | `decision` approve or reject | 200 `{status}` | 403 not this society's admin |
| `POST /drives` | A | `skill_id`, `scheduled_date`, `expires_at`, `society_id?` | 201 `{drive_id, share_link_token}` | 422 invalid dates |
| `POST /drives/{id}/open` | A | none | 200 `{drive_id, status}` | 403 not this society's admin; 409 conflict; 422 empty drive |
| `POST /drives/{id}/claim` | W | none | 200 drive | 403 not eligible; 409 `already_taken` |
| `POST /workers/me/availability` | W | `is_available`, `location?` | 200 | none |
| `POST /ops/claims/{id}/decision` | O | `decision` approve or reject | 200 `{claim_id, status, job_status}` | 409 already decided |
| `POST /ops/claims/{id}/assign-rework` | O | `worker_id` | 200 `{claim_id, status, rework_worker_id, job_status}` | 422 worker not eligible |
| `POST /ops/claims/{id}/complete-rework` | O | `rework_cost?` (rupees, default hold) | 200 `{claim_id, status, rework_cost, platform_topup, payout_id, payout_key, job_status}` | 409 conflict; 422 invalid rework cost |
| `POST /ops/disputes/{id}/resolve` | O | `resolution`, `refund_amount?`, `forfeit_hold?` | 200 `{dispute_id, status, refund_id?, job_status}` | 409 already resolved; 422 invalid refund |
| `POST /ops/incidents/{id}/resolve` | O | `status` (`investigating` or `resolved`) | 200 `{incident_id, status, resolved_at}` | 409 already resolved |
| `GET /admin/overview` | O | none | 200 `{settings, skills, services, workers, users, societies, jobs, payments, payouts, payout_accounts, refunds}` | 401; 403 |
| `PATCH /admin/payout-accounts/{id}` | O | `{is_verified, provider_fund_account_id?}` | 200 `{payout_account}` | 400; 401; 403; 404 |
| `POST /admin/payouts/{id}/mark-paid` | O | `{utr_number}` | 200 `{payout}` | 400; 401; 403; 404; 409 already paid |
| `PATCH /admin/settings` | O | `{app_name?, tagline?, city_name?, hero_badge_text?, hero_title?, hero_subtitle?, announcement_banner?, maintenance_mode?, bookings_enabled?, drives_enabled?, poll_interval_ms?, dispatch_config?, worker_share_bps?, warranty_hold_bps?, platform_fee_bps?, default_society_commission_bps?, warranty_hours?, wa_otp_template?, merchant_upi_vpa?, merchant_payee_name?, active_payment_gateway?, upi_auto_confirm?, upi_adjustment_bps?}` | 200 `platform_settings` | 400; 401; 403; 422 |
| `GET /admin/payments` | O | optional `status?` | 200 `{payments, payable_jobs}` | 401; 403 |
| `POST /admin/payments/{id}/verify-upi` | O | `{decision: "verified" \| "rejected", notes?}` | 200 `{ok, payment_id, upi_verification_status, payment_status, job_id, job_status}` | 400; 401; 403; 404; 409 already settled/payout processing |
| `PATCH /admin/jobs/{id}/price` | O | `{final_price, reason?}` | 200 `{job_id, base_price, final_price}` | 400; 401; 403; 404; 409 already paid or terminal |
| `POST /admin/skills` | O | `name` | 201 `{id, name}` | 400; 401; 403; 409 duplicate |
| `POST /admin/services` | O | `skill_id`, `name`, `required_level`, `visit_fee`, `base_rate`, `is_active?` | 201 service | 400; 401; 403; 422 |
| `PATCH /admin/services/{id}` | O | `skill_id?`, `name?`, `required_level?`, `visit_fee?`, `base_rate?`, `is_active?` | 200 service | 400; 401; 403; 404 |
| `PATCH /admin/users/{id}/role` | O | `role` (`customer` \| `worker` \| `society_admin` \| `super_admin`) | 200 `{id, full_name, role}` | 400; 401; 403; 404; 409 self-demotion |
| `POST /admin/workers/{id}/kyc` | O | `kyc_status` (`pending` \| `verified` \| `rejected`), `aadhaar_last4?` | 200 worker_profile | 400; 401; 403; 404 |
| `PUT /admin/workers/{id}/skills` | O | `skill_id`, `skill_level` (`standard` \| `heavy`), `remove?` | 200 `{worker_id, skill_id, skill_level}` or `{removed: true}` | 400; 401; 403; 404 |
| `POST /admin/societies` | O | `name`, `address`, `location {lat, lng}`, `admin_user_id`, `commission_bps` | 201 society | 400; 401; 403; 422 |
| `PATCH /admin/societies/{id}` | O | `name?`, `address?`, `admin_user_id?`, `commission_bps?` | 200 society | 400; 401; 403; 404; 422 |
| `POST /admin/societies/{id}/flats` | O | `block`, `flat_number` | 201 flat | 400; 401; 403; 409 duplicate |

## Read, file, and internal endpoints
| Method and path | Role | Request | Success | Errors |
|---|---|---|---|---|
| `GET /me` | any | none | 200 `{id, full_name, role}` | 401 |
| `GET /me/offers` | W | none | 200 `[ {offer_id, job_id, service, approx_distance_km, offered_price, expires_at} ]` (redacted) | none |
| `GET /me/jobs` | C, W | optional `status` | 200 list of own jobs | none |
| `GET /jobs/{id}` | C, W | none | 200 job view for the caller's role (a worker sees customer details only when holding the job); calls `advance_wave` for an open job | 403, 404 |
| `GET /jobs/{id}/messages` | C, W | optional `cursor?` or `after_created_at`+`after_id`, `limit?` | 200 `{job_id, box_code, channel_closed_at, messages, next_cursor}` | 403 |
| `POST /jobs/{id}/messages` | C, W | `body?`, `attachment_key?` | 201 | 403; 422 channel closed; 429 `rate_limited` |
| `GET /drives/open` | W | none | 200 nearby open drives, redacted | none |
| `GET /societies/{id}/drives` | A, C (approved) | none | 200 list | 403 |
| `GET /ops/claims` | O | optional `status` | 200 list | 403 |
| `GET /ops/disputes` | O | optional `status` | 200 list | 403 |
| `GET /ops/incidents` | O | optional `status` | 200 list | 403 |
| `POST /uploads/presign` | C, W | `job_id`, `purpose`, `content_type`, `size` | 201 `{upload_url, object_key, expires_in}` | 403 not on this job; 422 type, size, or state not allowed; 429 `rate_limited` |
| `POST /files/sign-read` | C, W, O | `object_key` | 200 `{url, expires_in}` | 403 caller cannot read the owning row (or `society_admin`); 404 unknown key; 429 `rate_limited` |
| `POST /internal/tick` | scheduler | none; header `Authorization: Bearer <CRON_SECRET>` | 200 `{steps: {expire_stale_jobs, process_worker_no_shows, advance_wave, release_warranty_hold, pruned_rate_limits, retention_cleanup, payouts}}` | 401; 429 `rate_limited` |

Where an endpoint above takes a file reference (`before_photo_path`, `after_photo_path`, `photo_path`, `claim_photo_path`, `evidence_paths`, `attachment_key`), the value is an R2 object key from `/uploads/presign`. The server verifies it with `HeadObject` and image magic-byte inspection (`Range: bytes=0-15`) before saving.
The request field `attachment_key` maps to the column `job_messages.attachment_path`.

## Delivery of updates
v1 has no realtime service. Workers poll `GET /me/offers` and customers poll `GET /jobs/{id}` every 3 seconds while the screen is open. Upgrading to push or streaming is an open decision (DECISIONS O-14).

## Conventions
- Amounts never appear in request bodies except `proposed_amount` on a revision.
- Write endpoints are safe to retry: a repeated call returns the same result or a documented 409.
- The actor is never a request field.
