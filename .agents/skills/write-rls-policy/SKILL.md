---
name: write-rls-policy
description: Use when adding or changing row-level security, grants, or the database role setup for any table or view.
---

# Write an RLS policy

1. Find the table's row in `docs/SECURITY.md`. If missing, stop and ask.
2. `alter table ... enable row level security;` Do not rely on defaults.
3. Write one policy per role and action using `(select app_user_id())` and `app_role()`. Never read a role from a user-writable column or from a request value.
4. Grant `giggs_app` only what the matrix allows. For "via function" rows, grant no write and rely on the function.
5. Never use `using (true)` unless the matrix marks the table public-read.
6. Expose counterparties through a view with `id` and `full_name` only.
7. Write tests in `db/tests`: for each role, one allowed case and one denied case, plus an unset-actor denied case, plus a check that the actor setting does not leak to the next request on the same connection.
8. Run `npm run db:test` and paste the output.
