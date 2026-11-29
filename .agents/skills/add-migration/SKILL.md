---
name: add-migration
description: Use when the task changes the database schema, enums, indexes, constraints, roles, grants, or functions. Creates a safe, tested SQL migration for Neon Postgres.
---

# Add a migration

1. Confirm the change exists in `docs/schema.dbml` or `docs/DECISIONS.md`. If not, stop and ask.
2. Create a new file in `db/migrations` with the project's migration tool. Never edit an existing migration.
3. Write the SQL: enums, tables, `timestamptz`, `numeric(10,2)` money, `geography(Point, 4326)` locations.
4. In the same migration: enable RLS on any new table, add its policies and grants from `docs/SECURITY.md`, and keep `giggs_app` limited to what the matrix allows.
5. Add every CHECK constraint and partial index named in the schema notes. Add indexes for foreign keys used in joins.
6. Add SQL tests under `db/tests` for new constraints, functions, and policies (allowed and denied per role, plus unset actor).
7. Run `npm run db:reset`, `npm run db:test`, `npm run db:types`, `npm run check`. Paste the output.
8. Apply the migration to a Neon branch and confirm it succeeds there too (extensions and roles behave differently from local).
9. If behavior changed, update `docs/schema.dbml` and the affected doc in the same change.
