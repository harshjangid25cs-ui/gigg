# Database rules

- Database is Neon Postgres. Migrations are plain SQL files in `db/migrations` (tool per `docs/DECISIONS.md` P-20). SQL tests live in `db/tests`.
- Enable PostGIS in a migration and confirm it applies on a Neon branch, not only locally.
- Use `timestamptz` for every timestamp. Display in Asia/Kolkata; store UTC.
- Money columns are `numeric(10,2)` rupees. Do arithmetic in integer paise in code.
- Locations are PostGIS `geography(Point, 4326)` with a GIST index. Distance filters use `ST_DWithin`.
- Every foreign key used in a join or RLS policy gets an index.
- Status columns use the enums in the schema. Never compare against a string that is not an enum value.
- Every CHECK listed in `docs/schema.dbml` notes must exist as a real constraint in a migration.
- Partial indexes written in schema notes must be created as written.
- Read-then-write on shared rows uses `SELECT ... FOR UPDATE`. Claims use one atomic conditional `UPDATE ... WHERE status = '<expected>' RETURNING *`; zero rows means lost.
- Business rules live in SQL functions so each is one atomic call. Functions run as `SECURITY DEFINER` owned by `giggs_owner`, set `search_path = ''`, schema-qualify every object, and read the actor from `app_user_id()` and `app_role()`. They never take the actor as a parameter.
- Nothing in the database depends on a timer. Compute can suspend when idle, so there is no `pg_cron`. Scheduled work is idempotent SQL functions called by the external tick (`docs/ARCHITECTURE.md`).
- Keep transactions short. Never leave one open while waiting on the network or a person.
- `job_events` is filled by a trigger on `jobs.status`, not by application code. It is append-only: no update, no delete.
- `avg_rating` and `rating_count` are maintained by a trigger in the same transaction as the rating insert.
- Database changes come with SQL tests in `db/tests`. No migration is complete without them.
- Never edit an applied migration. Add a new one.
