# Decisions

Provisional defaults are binding until the owner changes them. Use them, and mention them in your summary. Open items have no default: stop and ask.

## Decided
- D-01 Pricing uses a fixed rate card (`services`), not dynamic distance pricing.
- D-02 Stack: Next.js, Neon Postgres with PostGIS, Cloudflare R2 for files. The browser never connects to the database.
- D-03 Job statuses and tables are exactly those in `docs/schema.dbml`.
- D-04 Query layer and driver: Kysely on the standard `pg` Pool (the same driver locally and on Neon). Use Kysely's sql template for PostGIS and for calling the SQL functions. Run route handlers on the Node.js runtime, not Edge. No ORM (no Prisma, no Drizzle), because the business rules live in SQL functions. Migrations: plain SQL files with dbmate (P-20). Types: kysely-codegen against the local Docker database after db:reset, written to types/database.ts (never hand-edit it; map PostGIS geography columns to a small custom type, never `any`). Connections: DATABASE_URL (runtime, role giggs_app, Neon pooled connection string) and MIGRATION_DATABASE_URL (migrations, role giggs_owner, Neon direct connection), both validated with zod.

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
- O-01 Payment gateway and payout provider
- O-02 KYC provider
- O-03 Auth provider. Must support phone OTP, a server-set role, and a stable user id type (the type decides `users.id`)
- O-04 Maps provider
- O-05 GST and tax treatment of the platform fee and gateway fee
- O-06 Cancellation fee after a worker is assigned
- O-07 Where the leftover hold goes when rework cost is below the hold
- O-08 Dispatch treatment of new workers with no rating yet
- O-09 Who approves a worker's skills and skill level
- O-10 SOS delivery path (who is notified and how)
- O-11 Masked calling, if ever added
- O-12 Hosting platform (decides runtime limits and which scheduler can call the tick)
- O-14 Realtime or push upgrade beyond polling, including notifying a worker whose app is closed
- O-15 Create a dev branch in Neon and point .neon at it before T01. Never run migrations against production.
