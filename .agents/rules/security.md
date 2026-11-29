# Security rules

- Follow the role x table x action matrix in `docs/SECURITY.md`. If a table or action is missing there, stop and ask.
- Roles: `customer`, `worker`, `society_admin`, `super_admin`. They come from the verified server session, never from the request body.
- Every database call from a request handler runs in one transaction that first sets `app.user_id` and `app.role` with `set_config(name, value, true)` (transaction-local). Never use a session-level `SET`; it can leak across pooled connections.
- `app_user_id()` and `app_role()` return nothing when unset, and every policy and function then denies. Test that an unset actor can read and write nothing.
- Runtime connects as `giggs_app`. Migrations connect as `giggs_owner`. The runtime role never owns tables and has no direct write grant where the matrix says "via function".
- Functions owned by `giggs_owner` bypass RLS, so each function checks the actor and role itself.
- Policies and functions read the actor with `(select app_user_id())` so it is evaluated once per statement.
- Every new table: enable RLS in the same migration, add policies and grants, add allowed-and-denied tests per role plus an unset-actor test.
- Workers read offers (redacted) and jobs where `worker_id` is the actor. They never read open jobs directly.
- Other users are exposed through a view with `id` and `full_name` only. Never expose `phone` to a counterparty.
- Webhooks: verify the provider signature first, then dedupe on `(provider, external_event_id)`, then process.
- `POST /internal/tick` requires `Authorization: Bearer <CRON_SECRET>` and rejects everything else.
- `payout_accounts.provider_fund_account_id`, `kyc_provider_ref`, and `webhook_events` are never returned to any client.
- Never log phone numbers, addresses, tokens, presigned URLs, or payout details.
- Never store a full Aadhaar number. Keep only `aadhaar_last4` and the provider's verification reference.
