# Tasks

Do one task at a time, in order. Each has a "done when" that must be shown with real output. A task that needs an open decision from `DECISIONS.md` stops until the owner answers.

| Id | Task | Done when |
|---|---|---|
| T00 | Scaffold repo, scripts (`check`, `db:reset`, `db:test`, `db:types`, `e2e`, `design:lint`, `design:tokens`), config module, env validation with zod, Docker Postgres + PostGIS, Tailwind theme exported from `DESIGN.md`, responsive app shell and `/styleguide` page | `npm run check`, `npm run design:lint` (0 errors), and `npm run e2e` pass on a clean clone; Playwright at 320, 360, 390, 768, 1024, 1440 shows no horizontal scroll, navigation switches at 768 and 1024, interactive elements are at least 44px, focus ring visible; `npm run db:reset` starts an empty database. Needs O-13 (query layer) answered |
| T01 | Migrations from `docs/schema.dbml`: PostGIS, enums, tables, indexes, CHECKs, partial indexes, roles `giggs_owner` and `giggs_app` | Clean local reset AND the same migrations apply on a Neon branch; `npm run db:types` produces `types/database.ts` |
| T02 | Identity: `app_user_id()`, `app_role()`, the actor-scoped transaction helper, auth provider integration | Unset actor reads and writes nothing; the actor setting does not leak to the next request on the same connection (test); role cannot come from the client. Needs O-03 answered |
| T03 | RLS and grants for every table per `SECURITY.md`, plus the `public_profiles` view | Allowed, denied, and unset-actor tests pass for every table and role |
| T04 | `transition_job()` and the `job_events` trigger | A test per allowed row and per forbidden pair in `STATE_MACHINE.md`; events are append-only |
| T05 | `claim_job()` atomic claim | Concurrency test: 50 parallel claims on one job, exactly 1 winner, 49 get `already_taken` |
| T06 | Dispatch: wave offers, eligibility filter, `advance_wave`, polling endpoints | Offers reach only eligible workers; a worker cannot read open jobs directly; `advance_wave` called twice creates one wave |
| T07 | Files: `/uploads/presign`, `/files/sign-read`, HEAD verification, bucket CORS notes | Authorized upload and read work; wrong-job key, wrong type, oversize, and expired URL are rejected; no URL is stored or logged. Needs bucket access |
| T08 | Booking endpoint and customer UI | `POST /jobs` per contract; E2E books a job |
| T09 | Worker flows: availability, offers, claim, arrival OTP, complete | E2E from offer to `work_completed` |
| T10 | Price revision flow | Approve and reject paths set `final_price` per `STATE_MACHINE.md` |
| T11 | Money split function | Unit tests for every worked example in `MONEY_FLOW.md` plus rounding edge cases |
| T12 | Payment attempt and webhook handler | Duplicate webhook changes nothing; retry creates attempt 2. Needs O-01 answered |
| T13 | Payout queue with deterministic idempotency keys | Repeating the same call never creates a second payout (test) |
| T14 | Warranty hold: release, claim, row-lock race | Race test: release and claim fired together, exactly one wins |
| T15 | Society: membership approval, drives, `claim_drive()` | Only approved members add demand; drive claim assigns all jobs atomically (test) |
| T16 | Ratings and rating triggers | One rating per job; average and count update in the same transaction |
| T17 | Disputes, incidents (SOS and report), minimal ops console | Ops can decide claims, assign rework, resolve disputes |
| T18 | Scheduler: `/internal/tick`, `expire_stale`, no-show, hold release, retention including R2 deletion | Each step has a test with a controlled clock; running the tick twice changes nothing the second time; wrong secret returns 401 |
| T19 | Load test and report in `docs/LOAD_TEST.md` | Many simulated workers and simultaneous requests; report p95 assign latency and zero double assignments, including behavior after an idle compute pause |
| T20 | Playwright happy path and warranty path | Both pass in CI |
