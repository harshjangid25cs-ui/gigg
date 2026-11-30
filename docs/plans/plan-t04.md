# Plan: T04 — `transition_job()` and the `job_events` audit trigger

**Task id:** T04  
**Docs read:** `AGENTS.md`, `docs/TASKS.md` (T04), `docs/STATE_MACHINE.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/schema.dbml`, `docs/DECISIONS.md`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`, `docs/API_CONTRACTS.md`  
**Provisional defaults used:** P-01 (warranty window 48 h), P-04 (on-demand cancel-before-arrival → `open`; drive cancel-before-arrival → `cancelled_by_worker`), P-15 (`auto_assigned` unused in v1 — excluded from transition table)

---

## Ambiguities / questions answered before writing SQL

The following are the conflicts and open points I identified. **I will not write SQL until you approve the plan.** I am listing them here as Q&A for you to verify or override.

### Q1 — SQLSTATE for rejected transitions
`STATE_MACHINE.md` says "every transition not in the table is forbidden" but does not specify the error code. `API_CONTRACTS.md` lists `409 conflict` for "transition not allowed" with no SQLSTATE string. I will raise **`P0001`** (application-level `RAISE EXCEPTION … USING ERRCODE = 'P0001'`) with the message text `'invalid_job_transition'` so the route handler maps it cleanly to HTTP 409 / `{code: "invalid_job_transition"}`. Confirm or override.

### Q2 — `metadata` parameter type
`ARCHITECTURE.md` says `transition_job(job_id, to_status, metadata)`. `job_events.metadata` is `jsonb`. I will type `metadata` as `jsonb` with a default of `NULL`. Confirm.

### Q3 — Transitions scoped to T04 vs later tasks

| Transition # | From → To | Actor | Lives in |
|---|---|---|---|
| 1 | (new) → `open` | customer | T08 `POST /jobs` — booking insert, not via `transition_job` |
| 2 | (new) → `queued_for_drive` | member | T08/T15 |
| 3 | `queued_for_drive` → `assigned` | system | T15 `claim_drive()` |
| 4 | `queued_for_drive` → `expired` | system | T18 `expire_stale()` |
| 5 | `queued_for_drive` → `cancelled_by_customer` | customer | T04 ✓ |
| 6 | `open` → `assigned` | worker | T05 `claim_job()` |
| 7 | `open` → `expired` | system | T18 `expire_stale()` |
| 8 | `open` → `cancelled_by_customer` | customer | T04 ✓ |
| 9 | `assigned` → `arrived_on_site` | worker | T04 ✓ (OTP verified by caller before calling `transition_job`) |
| 10 | `assigned` → `cancelled_by_customer` | customer | T04 ✓ (cancellation fee open — O-06; guard only checks state) |
| 11 | `assigned` → `open` | worker | T04 ✓ (clear `worker_id`, `claimed_at`; on-demand + `expires_at` in future; also creates new wave — documented but wave creation is T06; function logs the transition and clears fields; wave advance is a separate follow-up call handled by T06's `advance_wave`) |
| 12 | `assigned` → `cancelled_by_worker` | worker | T04 ✓ (drive job, or `expires_at` passed) |
| 13 | `assigned` → `worker_no_show` | system | T18 |
| 14 | `worker_no_show` → `open` | system | T18 `expire_stale()` / no-show handler |
| 15 | `worker_no_show` → `expired` | system | T18 |
| 16 | `arrived_on_site` → `in_progress` | worker | T04 ✓ |
| 17 | `in_progress` → `price_revision_pending` | worker | T04 ✓ (requires a pending `price_revisions` row; caller must have inserted it first — see note below) |
| 18 | `price_revision_pending` → `in_progress` | customer | T04 ✓ (sets `final_price` = approved `proposed_amount`) |
| 19 | `price_revision_pending` → `work_completed` | customer | T04 ✓ (reject path: sets `final_price` = `services.visit_fee`; sets `completed_at`) |
| 20 | `in_progress` → `work_completed` | worker | T04 ✓ (requires `after_photo_path IS NOT NULL` on the job row; sets `completed_at`) |
| 21 | `in_progress` → `disputed` | customer or worker | T04 ✓ (requires `disputes` row to exist — caller inserts dispute first; function only validates state + actor) |
| 22 | `work_completed` → `paid_initial` | system | T12 `apply_payment_success()` |
| 23 | `work_completed` → `payment_failed` | system | T12 |
| 24 | `payment_failed` → `work_completed` | customer | T04 ✓ (retry path, no side effects — just the transition) |
| 25 | `payment_failed` → `disputed` | customer or ops | T04 ✓ |
| 26 | `paid_initial` → `warranty_claim_under_review` | customer | T13 `file_warranty_claim()` |
| 27 | `paid_initial` → `closed` | system | T14 `release_warranty_hold()` |
| 28 | `warranty_claim_under_review` → `rework_in_progress` | ops | T13 `assign_rework()` |
| 29 | `warranty_claim_under_review` → `closed` | ops | T13 |
| 30 | `rework_in_progress` → `closed` | ops | T13 |
| 31 | `rework_in_progress` → `disputed` | any party | T04 ✓ |
| 32 | `disputed` → `closed` | ops | T17 |

**T04 implements transitions 5, 8, 9, 10, 11, 12, 16, 17, 18, 19, 20, 21, 24, 25, 31 via `transition_job()`.**  
Transitions 1, 2 (booking inserts) and 3, 4, 6, 7, 13, 14, 15, 22, 23, 26–30, 32 are deferred to their respective tasks but the `job_events` trigger fires automatically for all of them when any code writes `jobs.status`.

### Q4 — `transition_job` calls `transition_job` recursively? No.
`transition_job()` does one `UPDATE jobs SET status = to_status … WHERE id = job_id AND status = from_status RETURNING *`. The trigger fires *after* this UPDATE; it only inserts into `job_events` and cannot call `transition_job` again. No recursion.

### Q5 — Transition 17: `in_progress` → `price_revision_pending`
`STATE_MACHINE.md` says "creates a pending `price_revisions` row". The API contract says `POST /jobs/{id}/revisions` inserts the `price_revisions` row *and then* calls `transition_job`. The function guards that `price_revisions` with `job_id = p_job_id AND status = 'pending'` exists before allowing the transition. This avoids a race condition where the status could change without a matching revision. **Confirm this guard is in `transition_job` itself, not the route handler.**

### Q6 — Transition 11: wave creation
`STATE_MACHINE.md` says "clear worker, new wave". The plan is: `transition_job` clears `worker_id`, `claimed_at`; the route handler then calls `advance_wave` (T06) separately. The function does NOT create the wave itself since `advance_wave` does not exist in T04. This is consistent with `ARCHITECTURE.md` listing them as separate functions. The function does increment a worker cancellation count — but `worker_profiles` has no `cancellation_count` column in `docs/schema.dbml`. **I will not add this column; side-effect #11 "count worker cancellation" is deferred to T06 (dispatch) or a future task per schema.** Please confirm.

### Q7 — Transition 9: OTP verification
`STATE_MACHINE.md`: guard is "correct arrival OTP". `API_CONTRACTS.md`: `POST /jobs/{id}/arrive` takes `otp`, returns 422 `wrong_otp`. The route handler (T09) will verify the OTP against `arrival_otp_hash` and only call `transition_job` if it matches. `transition_job` itself does NOT re-check the hash — it only validates state + actor role. **Confirm: OTP check stays in the route handler; `transition_job` only checks the state machine.**

### Q8 — `disputed` state: transitions 21, 25, 31
`STATE_MACHINE.md` says "creates `disputes` row". The route handler (T17) will insert the `disputes` row, then call `transition_job`. The function guards `disputes` row existence (at least one open dispute for the job). **Confirm the same pattern as transition 17.**

---

## 1. Files to change

| File | Action |
|---|---|
| `db/migrations/202611300005_state_machine.sql` | New migration (up + down) |
| `db/tests/006_state_machine.sql` | New SQL test file |
| `tests/integration/state-machine.test.ts` | New Vitest integration test |

No existing files modified. No schema changes (all tables already exist).

---

## 2. Migration: `202611300005_state_machine.sql`

### 2a. `job_events` audit trigger

```sql
-- Function: log_job_status_change
-- Owned by giggs_owner, SECURITY DEFINER, SET search_path = ''
-- Called by AFTER INSERT OR UPDATE trigger on jobs
-- INSERT: logs the first status (from_status = NULL, to_status = NEW.status)
-- UPDATE: fires only when OLD.status IS DISTINCT FROM NEW.status (enforced by WHEN clause)
CREATE OR REPLACE FUNCTION public.log_job_status_change()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.job_events (job_id, from_status, to_status, actor_user_id, metadata)
  VALUES (
    NEW.id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.status ELSE NULL END,
    NEW.status,
    public.app_user_id(),   -- NULL for system callers (no actor set)
    NULL                     -- metadata attached by transition_job via a session variable if needed
  );
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.log_job_status_change() OWNER TO giggs_owner;

-- Trigger: fires AFTER INSERT (new job created) and AFTER UPDATE only when status changes
CREATE TRIGGER trg_jobs_log_status
  AFTER INSERT OR UPDATE OF status ON public.jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.log_job_status_change();
```

> **Note:** `UPDATE OF status` restricts the trigger to fire only when the `status` column is explicitly named in the `UPDATE` target list. Combined with `AFTER INSERT`, this logs both initial job creation and every subsequent status change.

**`job_events` append-only enforcement (via existing RLS from T03):**
- `giggs_app` has `SELECT` only on `job_events` (per T03 RLS policies and the grant matrix).
- No `INSERT`, `UPDATE`, or `DELETE` grant to `giggs_app` on `job_events`.
- The trigger function is `SECURITY DEFINER` owned by `giggs_owner`, which owns `job_events` and can insert freely, bypassing RLS.
- Result: `giggs_app` cannot directly `INSERT`, `UPDATE`, or `DELETE` `job_events` rows. Any attempt raises `42501 permission denied`.

### 2b. `transition_job()` function

**Signature:**
```sql
CREATE OR REPLACE FUNCTION public.transition_job(
  p_job_id  uuid,
  p_to      public.job_status,
  p_meta    jsonb DEFAULT NULL
) RETURNS public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
```

**Actor:** `public.app_user_id()` / `public.app_role()` — never from parameters.  
**Locking:** `SELECT … FOR UPDATE` on `jobs` before validation and update.  
**Error code:** `P0001` with descriptive messages.  
**Owned by:** `giggs_owner`.  
**Grant:** `EXECUTE ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) TO giggs_app`.

#### Allowed transitions table (full 32-row table registered inside function; T04 scope called out)

| # | from | to | allowed_roles | Extra guards | Side effects in function |
|---|---|---|---|---|---|
| 3 | `queued_for_drive` | `assigned` | `system` | — | set `worker_id`, `claimed_at` (done by `claim_drive` in T15) |
| 4 | `queued_for_drive` | `expired` | `system` | — | — |
| 5 | `queued_for_drive` | `cancelled_by_customer` | `customer` | `customer_id = actor` | set `cancelled_at = now()` |
| 6 | `open` | `assigned` | `worker` | — | (done by `claim_job` in T05) |
| 7 | `open` | `expired` | `system` | — | — |
| **8** | `open` | `cancelled_by_customer` | `customer` | `customer_id = actor` | set `cancelled_at = now()` — **T04** |
| **9** | `assigned` | `arrived_on_site` | `worker` | `worker_id = actor` | — **T04** |
| **10** | `assigned` | `cancelled_by_customer` | `customer` | `customer_id = actor` | set `cancelled_at = now()` — **T04** |
| **11** | `assigned` | `open` | `worker` | `worker_id = actor`; `drive_id IS NULL`; `expires_at > now()` | clear `worker_id = NULL`, `claimed_at = NULL`; set `cancelled_at = now()` — **T04** |
| **12** | `assigned` | `cancelled_by_worker` | `worker` | `worker_id = actor`; (`drive_id IS NOT NULL` OR `expires_at <= now()`) | set `cancelled_at = now()` — **T04** |
| 13 | `assigned` | `worker_no_show` | `system` | — | — |
| 14 | `worker_no_show` | `open` | `system` | — | clear `worker_id`, `claimed_at` |
| 15 | `worker_no_show` | `expired` | `system` | — | — |
| **16** | `arrived_on_site` | `in_progress` | `worker` | `worker_id = actor` | — **T04** |
| **17** | `in_progress` | `price_revision_pending` | `worker` | `worker_id = actor`; pending revision exists | — **T04** |
| **18** | `price_revision_pending` | `in_progress` | `customer` | `customer_id = actor`; pending revision exists | set `final_price` = `proposed_amount`; mark revision `approved` — **T04** |
| **19** | `price_revision_pending` | `work_completed` | `customer` | `customer_id = actor`; pending revision exists | set `final_price` = service `visit_fee`; mark revision `rejected`; set `completed_at` — **T04** |
| **20** | `in_progress` | `work_completed` | `worker` | `worker_id = actor`; `after_photo_path IS NOT NULL` | set `completed_at = now()` — **T04** |
| **21** | `in_progress` | `disputed` | `customer`,`worker` | actor is `customer_id` or `worker_id`; open dispute exists | — **T04** |
| 22 | `work_completed` | `paid_initial` | `system` | — | — |
| 23 | `work_completed` | `payment_failed` | `system` | — | — |
| **24** | `payment_failed` | `work_completed` | `customer` | `customer_id = actor` | — **T04** |
| **25** | `payment_failed` | `disputed` | `customer`,`super_admin` | actor is `customer_id` or role=`super_admin`; open dispute exists | — **T04** |
| 26 | `paid_initial` | `warranty_claim_under_review` | `customer` | — | (done by `file_warranty_claim` in T13) |
| 27 | `paid_initial` | `closed` | `system` | — | — |
| 28 | `warranty_claim_under_review` | `rework_in_progress` | `super_admin` | — | — |
| 29 | `warranty_claim_under_review` | `closed` | `super_admin` | — | — |
| 30 | `rework_in_progress` | `closed` | `super_admin` | — | — |
| **31** | `rework_in_progress` | `disputed` | `customer`,`worker`,`super_admin` | actor is `customer_id`, `worker_id`, or `rework_worker_id`; open dispute exists | — **T04** |
| 32 | `disputed` | `closed` | `super_admin` | — | — |

> **Note on transitions 1 & 2:** These are `(new) → open/queued_for_drive` via `INSERT INTO jobs`. The `job_events` trigger fires on `INSERT` automatically. `transition_job` is never called for initial job creation; it only handles status *changes*.

> **Note on `p_meta`:** The `metadata` parameter from the caller is forwarded to `job_events.metadata` by passing it into the trigger via a session-local variable (`set_config('job.transition_meta', p_meta::text, true)`), which the trigger function reads. This keeps `log_job_status_change` clean while still allowing rich event metadata. Alternative: include it as an extra column update and have the trigger read from the row — but `job_events.metadata` is on the event row, not the job row. I will use the session variable approach.

#### Detailed logic flow inside `transition_job`

1. Read `v_actor_id := public.app_user_id()` and `v_role := public.app_role()`.
2. If `v_role IS NULL` → raise `P0001 'unauthenticated'`.
3. `SELECT … FOR UPDATE INTO v_job FROM public.jobs WHERE id = p_job_id`.
4. If not found → raise `P0001 'not_found'`.
5. Look up `(v_job.status, p_to)` in the static allowed-transition table (a series of `IF/ELSIF` or a `CASE` block).
6. If not found → raise `P0001 'invalid_job_transition'`.
7. Check `v_role` is in the transition's `allowed_roles` set. If not → raise `P0001 'forbidden'`.
8. Run per-transition actor-id and extra guards. Any failure → raise `P0001` with specific message.
9. Set a session variable for metadata: `PERFORM set_config('job.transition_meta', COALESCE(p_meta::text,'null'), true)`.
10. `UPDATE public.jobs SET status = p_to, <side-effect columns> WHERE id = p_job_id RETURNING * INTO v_updated`.
11. Trigger `trg_jobs_log_status` fires, reads the session variable for metadata, inserts `job_events`.
12. `RETURN v_updated`.

---

## 3. SQL tests: `db/tests/006_state_machine.sql`

Using `SET LOCAL ROLE giggs_app` + `SELECT set_config('app.user_id', …, true)` + `SELECT set_config('app.role', …, true)`.

### Setup fixtures (in a BEGIN/ROLLBACK block)
- 1 customer user, 1 worker user, 1 ops user, 1 worker_profile
- 1 service, 1 skill, 1 worker_skill
- Jobs in several statuses needed for guard tests (inserted directly as `giggs_owner` before switching role)

### Positive tests
- T5: `queued_for_drive` → `cancelled_by_customer` → job row updated, `job_events` row inserted with correct `from_status`/`to_status`/`actor_user_id`
- T8: `open` → `cancelled_by_customer`
- T9: `assigned` → `arrived_on_site` (worker actor, correct `worker_id`)
- T10: `assigned` → `cancelled_by_customer` (customer actor)
- T11: `assigned` → `open` (worker actor, on-demand, `expires_at` in future) → `worker_id` and `claimed_at` are NULL after transition
- T12: `assigned` → `cancelled_by_worker` (worker actor, drive job)
- T16: `arrived_on_site` → `in_progress`
- T17: `in_progress` → `price_revision_pending` (pending revision exists)
- T18: `price_revision_pending` → `in_progress` (customer approves, `final_price` set)
- T19: `price_revision_pending` → `work_completed` (customer rejects, `final_price` = visit_fee, `completed_at` set)
- T20: `in_progress` → `work_completed` (worker, `after_photo_path` set, `completed_at` set)
- T21: `in_progress` → `disputed` (customer, open dispute row exists)
- T24: `payment_failed` → `work_completed` (customer)
- T25: `payment_failed` → `disputed` (customer, open dispute exists)
- T31: `rework_in_progress` → `disputed` (customer, warranty claim + open dispute exists)
- **INSERT trigger fires on new job:** Insert a job directly as `giggs_owner`, confirm `job_events` row appears with `from_status = NULL`

### Negative / denial tests
- **Wrong state:** `open` → `completed` → `P0001 invalid_job_transition`; job status unchanged; no new `job_events`
- **Wrong actor role:** `assigned` → `arrived_on_site` by customer → `P0001 forbidden`
- **Wrong actor id:** `assigned` → `cancelled_by_customer` by different customer → `P0001 forbidden`
- **Guard fail T11:** `assigned` → `open` on a drive job → `P0001`
- **Guard fail T17:** `in_progress` → `price_revision_pending` without pending revision → `P0001`
- **Guard fail T20:** `in_progress` → `work_completed` with `after_photo_path IS NULL` → `P0001`
- **Terminal state:** `closed` → anything → `P0001 invalid_job_transition`
- **Direct `INSERT` on `job_events` by `giggs_app`** → `42501 permission denied`
- **Direct `UPDATE` on `job_events` by `giggs_app`** → `42501`
- **Direct `DELETE` on `job_events` by `giggs_app`** → `42501`
- **Unset actor:** `transition_job` with no `app.user_id`/`app.role` → `P0001 unauthenticated`

---

## 4. Vitest integration tests: `tests/integration/state-machine.test.ts`

Uses `withActor(actor, fn)` from `lib/db.ts` on `giggs_app_local`.

### Test groups
1. **Happy path:** `open → cancelled_by_customer`, `arrived_on_site → in_progress`, `in_progress → work_completed` (after setting `after_photo_path`), `price_revision_pending → work_completed` (reject path, `final_price` = visit_fee)
2. **`job_events` auto-inserted:** After each happy-path transition, query `job_events` for the `job_id` and assert `from_status`, `to_status`, `actor_user_id` match
3. **Forbidden direct write:** `withActor` as customer attempts `INSERT INTO job_events` → rejects with code `42501`
4. **Invalid transition:** `work_completed → open` → rejects with `P0001` and message containing `invalid_job_transition`; query confirms job status unchanged
5. **Unset actor:** call `transition_job` with no actor set (bare `db.executeQuery`) → rejects with `P0001 unauthenticated`

---

## 5. Down migration

```sql
-- migrate:down
DROP TRIGGER IF EXISTS trg_jobs_log_status ON public.jobs;
DROP FUNCTION IF EXISTS public.log_job_status_change();
REVOKE EXECUTE ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) FROM giggs_app;
DROP FUNCTION IF EXISTS public.transition_job(uuid, public.job_status, jsonb);
```

---

## 6. Questions requiring your answer before I write SQL

**Q-A (blocking):** For transition 17 (`in_progress → price_revision_pending`), should `transition_job` guard on `EXISTS (pending price_revisions for job)`, or does the route handler guarantee this and the function just validates state+role? (I recommended: guard in the function.)

**Q-B (blocking):** For transitions 21/25/31 (`→ disputed`), should `transition_job` guard on `EXISTS (open disputes for job)`, or trust the caller? (I recommended: guard in the function.)

**Q-C (non-blocking, confirm):** Transition 11 side effect "count worker cancellation" — `worker_profiles` has no such column. Skip in T04; note it for the task that adds it (likely T06 or T09)?

**Q-D (non-blocking, confirm):** Transition 9 OTP check lives in the route handler (T09), not inside `transition_job`. The function only validates `assigned` → `arrived_on_site` + actor is the assigned worker?

**Q-E (non-blocking, confirm):** Error code is `P0001` (Postgres application-level RAISE) for all state machine violations, mapping to HTTP 409 `conflict` / `invalid_job_transition` in the route handler?

**Q-F (non-blocking, confirm):** `transition_job` metadata (`p_meta jsonb DEFAULT NULL`) is forwarded to `job_events.metadata` via `set_config('job.transition_meta', …, true)` read by the trigger. Confirm, or prefer a different mechanism (e.g., the trigger always writes NULL metadata and callers update `job_events` themselves)?

---

> Do not write any migration or code until you reply: **APPROVED T04 PLAN**
