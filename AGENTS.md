# Giggs: agent instructions

Giggs is a marketplace for home-service workers (plumber, electrician, carpenter) in India. Customers either book directly (on-demand dispatch) or through a society "drive" (batched demand per building). Workers claim jobs; the first valid claim wins. Each payment keeps a slice as a 48-hour warranty reserve.

## Stack
- Next.js (App Router), TypeScript strict
- Neon Postgres with PostGIS. The browser never connects to the database; only server code does.
- Cloudflare R2 (private bucket) for photos and attachments, accessed with presigned URLs
- Auth provider: WhatsApp 6-digit OTP (`OtpTransportProvider` via `WA_WORKER_URL` / `wa-worker/`) + HMAC-SHA256 `HttpOnly` `giggs_session` cookie (`docs/DECISIONS.md` D-10; resolved O-03)
- Tailwind CSS with the theme exported from `DESIGN.md` (Urban Utility zinc/indigo token system)
- zod for validation; vitest (unit + live Postgres integration), SQL tests (`db/tests`), Playwright (E2E)
- Pinned versions (`package.json`): Next.js `^16.4.6`, React `^19.3.1`, TypeScript `^6.0.3`, Tailwind CSS `^4.3.5`, Kysely `^0.29.9`, pg `^8.23.1`, Zod `^4.6.7`, Vitest `^5.1.2`, Playwright `^1.65.1`
- Post-T18 capabilities: Company Admin console (`/admin`, `platform_settings`, `019`), `wa-worker` session sync (`wa_session_files`, `020`), fail-closed Direct UPI QR/UTR gateway (`021` + Pass A `022`), and cycle-breaking rework worker RLS visibility (`022`).

## Commands
- `npm run check`: typecheck + lint + unit tests. Must pass before any task is called done.
- `npm run db:reset`: rebuild the local test database (Postgres + PostGIS in Docker) from `db/migrations`
- `npm run db:test`: database tests (RLS, transitions, money, concurrency) from `db/tests`
- `npm run db:types`: regenerate `types/database.ts` from the database. Never hand-edit that file.
- `npm run e2e`: Playwright end-to-end tests
- `npm run design:lint`: `npx @google/design.md lint DESIGN.md`. Must report 0 errors.
- `npm run design:tokens`: regenerate the Tailwind theme from `DESIGN.md`. Never hand-edit the generated theme.

## Source of truth (highest first)
1. `db/migrations/*` and `types/database.ts`: what the database actually is
2. `docs/STATE_MACHINE.md`, `docs/MONEY_FLOW.md`, `docs/SECURITY.md`: how it must behave
3. `docs/API_CONTRACTS.md` and `DESIGN.md`: endpoint shapes and UI rules
4. `docs/schema.dbml`: table design reference
5. `docs/DECISIONS.md`: decided choices and open questions

If two sources disagree, stop and report the conflict. Do not pick one silently.
If `docs/schema.dbml` still begins with the PLACEHOLDER line, stop and tell the owner.

## Which doc to read first
| The task touches | Read |
|---|---|
| job status, drives, dispatch, scheduler | `docs/STATE_MACHINE.md`, `docs/ARCHITECTURE.md` |
| payments, payouts, warranty, refunds | `docs/MONEY_FLOW.md` |
| tables, policies, identity, DB roles | `docs/SECURITY.md`, `docs/schema.dbml` |
| photos, uploads, downloads | `.agents/rules/storage.md`, `docs/ARCHITECTURE.md` |
| endpoints, request/response shapes | `docs/API_CONTRACTS.md` |
| UI, styling, layout, responsive behavior | `DESIGN.md`, `.agents/rules/frontend.md` |
| scope or "should we build X" | `docs/PRD.md` |
| anything unclear or unlisted | `docs/DECISIONS.md` |
| what to build next | `docs/TASKS.md` |
| studying another app's feature | `.agents/skills/port-feature/SKILL.md`, `.agents/rules/reference-research.md`, `docs/reference/` |

## Hard rules
1. Never invent a table, column, enum value, status, endpoint, env var, or library API. If it is not in the sources above, stop and ask.
2. Job status changes only through `transition_job()`. Job claims only through `claim_job()`. Drive claims only through `claim_drive()`. Never write `UPDATE jobs SET status` anywhere else.
3. Money is computed on the server in integer paise using `docs/MONEY_FLOW.md`. Never accept an amount from the client.
4. RLS is enabled on every table. The runtime database role (`giggs_app`) has no direct write access to tables the matrix marks "via function". No `using (true)` unless `docs/SECURITY.md` marks the table public-read.
5. `DATABASE_URL`, R2 credentials, and provider secrets are server-only. Nothing secret under `NEXT_PUBLIC_`.
6. The acting user id and role come only from the verified server session and reach the database as transaction-local settings (`app.user_id`, `app.role`). Never from a request body, query, or header the client controls.
7. A worker never receives the customer's address, phone, or photos until that worker holds the job.
8. The R2 bucket is private. Photos are served by short-lived presigned URLs. Tables store object keys, never URLs.
9. Schema changes only through a new migration file in `db/migrations`. Never edit a migration that has been applied.
10. Do not add dependencies, restructure folders, or touch files outside the task's scope without asking.
11. Research on other apps produces behavior notes only. Never copy decompiled code, strings, or assets into Giggs, and never implement in the same session as the investigation.
12. UI uses only tokens from `DESIGN.md`. Never hardcode a color, font size, radius, or spacing value. If a token is missing, stop and ask, or propose adding it to `DESIGN.md` and run `npm run design:lint`.

## Working agreement
- Work on one item from `docs/TASKS.md` at a time. State its id first.
- Produce a plan before code: docs read, files to change, tests to add.
- Write the test for the risky part first; run `npm run check` and the relevant `db:test`; paste the real output.
- Never say "done" or "passing" without showing the output. If you could not run something, say so.
- When blocked by missing information, ask one specific question and wait.
- Update the relevant doc in the same change if behavior changed. Ask first before changing a contract.

## Folder map
- `DESIGN.md`: design system (tokens and rules for every screen size)
- `.agents/rules/`: always-on constraints
- `.agents/skills/`: step-by-step procedures (migration, RLS policy, API route)
- `.agents/workflows/`: slash commands (`/new-feature`, `/pre-merge-check`)
- `docs/`: specs
- `docs/reference/`: behavior notes from studying other apps, plus the allowed-targets list
- `db/migrations/`, `db/tests/`: schema history and SQL tests

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
