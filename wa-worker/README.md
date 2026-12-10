# Giggs WhatsApp OTP Sender Worker

Standalone persistent Node.js worker that holds the linked WhatsApp device socket (`berryprotocol` + `qrcode`) and exposes authenticated endpoints for Giggs (`POST /send`, `GET /status`, `POST /link/qr`, `POST /link/pairing-code`, `POST /logout`, plus unauthenticated `GET /health`).

## Local Setup

```bash
cd wa-worker
npm install
cd ..
```

Set in `.env.local` (server-only):

```env
OTP_HMAC_SECRET="replace-with-32-plus-char-random-otp-hmac-secret"
WA_WORKER_URL="http://127.0.0.1:4100"
WA_WORKER_SECRET="replace-with-32-plus-char-random-wa-worker-secret"
WA_WORKER_PORT="4100"
WA_SESSION_DATABASE_URL="postgres://giggs_wa_session_local:giggs_wa_session_local@localhost:5433/giggs_dev?sslmode=disable"
```

## Production Neon Least-Privilege Role

Always connect `WA_SESSION_DATABASE_URL` with a dedicated login role inheriting `giggs_wa_session` (which has grants strictly on `public.wa_session_files` and zero access to `users`, `payments`, `jobs`, or `otp_challenges`):

```sql
CREATE ROLE giggs_wa_session_prod
  LOGIN PASSWORD '<strong-random-password>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT
  IN ROLE giggs_wa_session;
```

Run both Next.js and the WhatsApp worker locally:

```bash
npm run dev:all
```

Or run the worker with Postgres session persistence (`public.wa_session_files`):

```bash
npm run worker:boot
```

Then open `/admin` (WhatsApp OTP tab) or `/ops` (WhatsApp OTP Linker tab) as a `super_admin` to link or switch the sender phone number anytime via 8-digit pairing code or QR scan.
