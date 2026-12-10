# Giggs Ops Cron (Cloudflare Worker — ₹0 Free Tier)

Runs every 5 minutes (`*/5 * * * *`) to:
1. Keep the external WhatsApp OTP worker warm via `GET <WA_WORKER_URL>/health`.
2. Trigger Giggs lifecycle maintenance (`expire_stale_jobs`, `process_worker_no_shows`, `advance_wave`, `release_warranty_hold`, `prune_expired_rate_limits`, 90-day retention R2 cleanup, and payout dispatch) via `POST <GIGGS_BASE_URL>/api/internal/tick`.

## Secrets & Deployment

```bash
cd ops-cron
npx wrangler secret put GIGGS_BASE_URL
npx wrangler secret put CRON_SECRET
npx wrangler secret put WA_WORKER_URL
npx wrangler deploy
```
