---
description: Verify a change against Giggs hard rules before merging.
---

# /pre-merge-check

1. Run `npm run db:reset`, `npm run db:test`, `npm run db:types`, `npm run design:lint`, `npm run check`. Show the output.
2. Search the diff and report every hit for these (each must be justified or removed):
   - `DATABASE_URL`, R2 credentials, or `CRON_SECRET` referenced in client code or any `NEXT_PUBLIC_` variable
   - any write to `jobs.status` outside `transition_job`, `claim_job`, `claim_drive`
   - `using (true)` in a policy
   - a session-level `SET` of `app.user_id` or `app.role` (must be transaction-local `set_config(..., true)`)
   - an actor id or role read from a request body, query, or client header
   - a presigned URL logged, stored, or returned with an expiry above the configured TTL
   - a public R2 URL or a stored URL instead of an object key
   - a payout idempotency key built from a random value or a timestamp
   - an amount read from a request body
   - hardcoded hex colors, pixel font sizes, radii, or spacing in components instead of `DESIGN.md` tokens
   - `100vh`, fixed-width page containers, or content that scrolls horizontally on a 320px screen
   - `select *` returning `phone`, `address`, or `provider_fund_account_id` to a client
   - decompiled or disassembled code, minified vendor code, or copied proprietary strings or assets in `src/`, `docs/`, or `db/`
   - any code block of target code, credential, or token inside `docs/reference/`
   - raw REA evidence, snapshot, or capture files tracked by git
3. Confirm every new table has RLS enabled plus allowed, denied, and unset-actor tests.
4. Confirm any new migration applies cleanly from a reset and on a Neon branch, and no applied migration was edited.
5. Confirm `types/database.ts` was regenerated, not hand-edited.
6. Report pass or fail per item. Do not mark anything passed without evidence.
