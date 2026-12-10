# Reference note: WhatsApp OTP sender & dynamic number switching (from Tripmate-)

- Status: investigated and approved for Giggs implementation on 2026-12-07
- Permission basis for the target (from TARGETS.md): own app (owner-requested integration on 2026-12-07)
- Question investigated (one narrow question): How does the standalone WhatsApp OTP worker maintain a linked-device session, persist credentials across restarts, and allow the admin to switch the active sender phone number at any time?
- Date, tool, and target version: 2026-12-07, static inspection of `https://github.com/harshjangid25cs-ui/Tripmate-` (`main`)

## Observed behavior (plain words)
- A dedicated persistent Node.js HTTP worker runs outside Next.js serverless routes and holds a live WhatsApp Web linked-device socket using `berryprotocol` and `qrcode`.
- On startup, a boot wrapper optionally restores credential files from a database table (`wa_session_files`) into a canonical `WA_DATA_DIR` folder, launches the HTTP worker, periodically backs up updated/rotated session files (pruning stale files), and flushes final state on `SIGTERM`/`SIGINT`.
- The worker exposes health and control endpoints authenticated with a Bearer shared secret verified via constant-time SHA-256 digest comparison (`GET /health` is public liveness; all other endpoints require Bearer auth).
- The admin console displays current connection state (`CONNECTED`, `CONNECTING`, `QR_READY`, `PAIRING_CODE_READY`, `DISCONNECTED`, `OFFLINE`, `AUTH_ERROR`), masks or shows the currently linked sender number, auto-polls faster during active linking (`2.5s`) and slower at steady state (`10s`), allows copying the 8-digit pairing code, supports sending a test message, and lets the admin disconnect/unlink or immediately relink a different sender phone number via either 8-digit pairing code or QR scan.

## Inputs and outputs
- `GET /health` -> `{ ok, worker, status, timestamp }`
- `GET /status` (Bearer) -> `{ status, phone, qrDataUrl, pairingCode }`
- `POST /link/qr` (Bearer, `{ forceNew? }`) -> `{ ok, status, phone, qrDataUrl, pairingCode }`
- `POST /link/pairing-code` (Bearer, `{ phone }`) -> `{ ok, code, status, phone, qrDataUrl, pairingCode }`
- `POST /logout` (Bearer) -> `{ ok: true, status: "DISCONNECTED" }`
- `POST /send` (Bearer, `{ to, text }`) -> `{ ok: true, id }` or `502 { ok: false, error }`

## States and transitions
- `DISCONNECTED` -> `CONNECTING` -> (`QR_READY` | `PAIRING_CODE_READY`) -> `CONNECTED`.
- Calling `linkWithQr` or `linkWithPairingCode` while already linked wipes the prior local session directory and initiates a fresh link for the new sender number.
- `connection.close` with `manual_logout` or status `401` wipes saved credentials; transient disconnects schedule exponential-backoff reconnect (`3s` doubling up to `60s`) when a valid session was previously linked.
- `send(to, text)` fails closed unless status is `CONNECTED`.

## Edge cases and limits
- 10-digit Indian mobile numbers normalize to `91` prefix JID (`91XXXXXXXXXX@s.whatsapp.net`).
- Request body parser enforces a `16 KiB` cap.
- Linking timeouts fail at `18s` if QR or pairing code is not emitted in time.
- Unofficial WhatsApp linked-device transport is sensitive to burst traffic; OTP rate limiting and cooldowns remain enforced inside Postgres before calling `/send`.

## Evidence
- Tool: direct static read of `Tripmate-` repository files (`whatsapp-otp-auth/worker/src/server.js`, `whatsapp-otp-auth/worker/src/whatsapp.js`, `whatsapp-otp-auth/worker/src/render-boot.js`, `src/app/api/admin/whatsapp/route.ts`, `src/components/features/admin/WhatsAppView.tsx`, `scripts/dev-all.js`).

## Unknowns
- None for the worker protocol; target-specific Supabase session sync is replaced with Neon Postgres (`giggs_owner`) in Giggs.

## Giggs mapping
- New migration: `public.wa_session_files` (server-only, RLS enabled, zero access for `giggs_app`) + `platform_settings.wa_otp_template` for admin-editable OTP copy.
- New standalone worker directory `wa-worker/` (with `pg`-backed `pg-boot.js` replacing Supabase) + `scripts/dev-all.mjs`.
- Reuse Giggs's existing `/api/ops/whatsapp` (`lib/api/handlers/ops-whatsapp.ts`), `WhatsAppWorkerOtpProvider` (`lib/auth/otp-provider.ts`), and `WhatsAppLinkerPanel` (`components/ops/WhatsAppLinkerPanel.tsx`), embedding `WhatsAppLinkerPanel` directly in `/admin` alongside `/ops` and wiring live `app_name` + `wa_otp_template` into OTP dispatch.
