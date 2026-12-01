# Plan: T05 — Geo-filtered Wave Dispatch (`advance_wave`) & Atomic `claim_job()`

**Task id:** T05 (with SQL dispatch function `advance_wave()` shared with T06/T08)  
**Docs read:** `AGENTS.md`, `docs/TASKS.md` (T05, T06), `docs/ARCHITECTURE.md`, `docs/STATE_MACHINE.md`, `docs/SECURITY.md`, `docs/API_CONTRACTS.md`, `docs/schema.dbml`, `docs/DECISIONS.md`, `.agents/rules/00-no-guessing.md`, `.agents/rules/database.md`, `.agents/rules/security.md`  
**Existing DB/code inspected:** `db/migrations/202611300001_init_extensions_and_roles.sql`, `db/migrations/202611300002_init_schema.sql`, `db/migrations/202611300004_rls_policies_and_views.sql`, `db/migrations/202611300005_state_machine.sql`, `lib/config.ts`, `lib/db.ts`  
**Provisional defaults used:** P-10 (dispatch wave starting values: Wave 1 = 3000 m / rating ≥ 4.0 / TTL 30 s; Wave 2 = 6000 m / rating ≥ 3.5 / TTL 60 s; Wave 3+ = repeat every 60 s until job expires), P-18 (`advance_wave` called from customer's job poll and minute tick)

---

## Ambiguities, Conflicts, and Open Decisions (Questions before SQL)

Per `AGENTS.md` and `.agents/rules/00-no-guessing.md`, **I am stopping before writing any SQL or code** until you answer/confirm the items below and reply `APPROVED T05 PLAN`.

### Q1 (Conflict — Blocking): Target `jobs.status` on claim (`'assigned'` vs `'claimed'`)
- Your T05 prompt mentions `SET status = 'claimed'`, `jobs.status = 'claimed'`, and `open -> claimed` in `job_events`.
- However, `db/migrations/202611300002_init_schema.sql` (`public.job_status` enum), `docs/schema.dbml`, `docs/STATE_MACHINE.md` (Transition 6: `open -> assigned`), `docs/ARCHITECTURE.md` (`UPDATE jobs SET status='assigned'...`), and `db/migrations/202611300005_state_machine.sql` (`use claim_job() for open -> assigned`) all define **`'assigned'`**, and **`'claimed'` does not exist in `public.job_status`**.
- **Proposed resolution:** Use `'assigned'` (`open -> assigned`) everywhere, matching `docs/schema.dbml`, `docs/STATE_MACHINE.md`, and `docs/ARCHITECTURE.md`. Please confirm.

### Q2 (Open Decision `O-08` — Blocking): Dispatch treatment of new workers with no rating yet
- `docs/DECISIONS.md` marks **`O-08` ("Dispatch treatment of new workers with no rating yet")** as **Open (no default): stop and ask**.
- In `worker_profiles`, new workers have `avg_rating = 0.00` and `rating_count = 0`. A strict `avg_rating >= 4.0` (Wave 1) / `avg_rating >= 3.5` (Wave 2) check would permanently exclude unrated new workers from receiving offers.
- **Options:**
  - **A)** Treat unrated workers (`rating_count = 0`) as eligible starting in **Wave 2+** (Wave 1 goes to proven `>= 4.0` workers; Wave 2+ includes `rating_count = 0` alongside `avg_rating >= 3.5`).
  - **B)** Treat unrated workers (`rating_count = 0`) as eligible in **all waves** (e.g., `(wp.rating_count = 0 OR wp.avg_rating >= v_min_rating)`).
  - **C)** Enforce `avg_rating >= v_min_rating` unconditionally (only Wave 3+ with rating floor `0` would include unrated workers).
- Which option do you choose for `O-08`?

### Q3 (Missing Tunables — Blocking): `last_seen_at` freshness window & Wave 3+ config
- `docs/ARCHITECTURE.md` says "`last_seen_at` within the freshness window" and "the final wave repeats every 60 s until the job expires", and specifies all tunables live in `lib/config.ts` rather than inline magic numbers. Neither `docs/ARCHITECTURE.md` nor `docs/DECISIONS.md` gives exact numbers for:
  1. `last_seen_at` freshness window (e.g., **15 minutes** = `900` seconds? Pilot/local tests also need an explicit duration).
  2. Wave 3+ radius and min rating (e.g., keep `6000 m` or widen to `10000 m`, and min rating `0.0` so any verified available skilled worker nearby can catch the job before 3-hour expiry?).
- **Proposed resolution:** Put concrete tunables in `lib/config.ts` (`freshnessWindowSeconds: 900`, `wave1: { radiusMeters: 3000, minRating: 4.0, ttlSeconds: 30 }`, `wave2: { radiusMeters: 6000, minRating: 3.5, ttlSeconds: 60 }`, `wave3Plus: { radiusMeters: 10000, minRating: 0, ttlSeconds: 60 }`), and have `advance_wave(p_job_id uuid, ...)` accept optional `p_config jsonb DEFAULT NULL` (falling back to those documented defaults if omitted) so SQL remains parameterized from `lib/config.ts`. Please confirm or specify exact values.

### Q4 (Postgres Rollback Semantics — Blocking): `claim_job()` return shape vs error code for the 49 losers
- `docs/ARCHITECTURE.md` says:
  - "Zero rows: mark the actor's offer `already_taken`, return conflict. One row: mark the offer `accepted`, mark other offers `already_taken`, create the arrival OTP (store only the hash), return the full job."
- **Important Postgres behavior:** Inside a single SQL function, if a losing caller updates its own `job_offers` row (`SET status = 'already_taken'`) and then executes `RAISE EXCEPTION ... USING ERRCODE = 'P0001'`, **Postgres rolls back the entire function call, undoing that `UPDATE job_offers`** (though the single winner's transaction updates all other `'sent'` offers to `'already_taken'`).
- **Options:**
  - **Option A (Structured return — preserves loser update in every scenario):** `claim_job(p_job_id uuid)` returns `TABLE(outcome text, job jsonb)` (or `jsonb`: `{ "outcome": "claimed" | "already_taken", "job": <jobs row or null> }`). The winner updates `jobs`, marks its offer `'accepted'`, marks other `'sent'` offers `'already_taken'`, and returns `outcome = 'claimed'` + full `jobs` row. A loser marks its own offer `'already_taken'` (if still `'sent'`) and returns `outcome = 'already_taken', job = null` (so the TypeScript API / caller maps `'already_taken'` to HTTP 409, while `42501` is still raised for unauthenticated / non-worker / no-offer and `P0001` for expired offer / ineligible worker / non-existent job).
  - **Option B (`RAISE EXCEPTION 'already_taken' USING ERRCODE = 'P0001'`):** Losing callers immediately raise `P0001` (`already_taken`), relying on the winner's transaction to mark the other 49 `'sent'` offers as `'already_taken'` (note: if the job were `cancelled_by_customer` instead of claimed, a `P0001` loser rollback would leave its `job_offers` row untouched).
- Given prompt items 2 ("Define the exact return shape / error code (`P0001` or structured result) for the 49 losing workers") and 3a ("Exactly 1 succeeds and 49 fail with the expected 'already taken' error"), please confirm **Option A** vs **Option B**. *(Note: Option B directly matches vitest `.rejects.toThrow(/already_taken/)` or `SELECT ...` catching SQLSTATE `P0001` in SQL tests; Option A returns `{ outcome: 'already_taken' }` without throwing a SQL exception.)*

### Q5 (Scope & Signature): Dispatch functions in T05 vs T06 (`advance_wave`)
- `docs/TASKS.md` assigns `claim_job()` to **T05** and `advance_wave` + polling endpoints to **T06**, whereas your T05 prompt asks for both geo-filtered wave dispatch function(s) and `claim_job()`.
- `docs/ARCHITECTURE.md` lists only one dispatch SQL function: `advance_wave(job_id)` ("Idempotent: if the current wave has expired and the job is still `open`, create the next wave of offers"). No separate `dispatch_wave()` name exists in `ARCHITECTURE.md` ("names are fixed; do not rename or add others without asking").
- **Proposed resolution:**
  - Implement `public.advance_wave(p_job_id uuid, p_config jsonb DEFAULT NULL) RETURNS int` (number of newly created offers; returns `0` idempotently when the current wave has not yet expired, when the job is not `open`/is expired, or when no new eligible workers match).
  - Have `advance_wave()` handle **both** initial dispatch (when current max `wave_number` for `job_id` is `0` -> creates Wave 1 offers) **and** subsequent waves (when max `wave_number` wave's `expires_at <= now()` -> creates Wave `N + 1` offers, capping radius/min_rating at Wave 3+ config).
  - Caller guard on `advance_wave()`: allowed for `customer` who owns the job, `super_admin`, or `system` (`app_role() IS NULL`, used by `/internal/tick` and initial booking). Denied (`42501`) for `worker`, `society_admin`, or another customer.
  - Leave HTTP polling endpoints (`GET /me/offers`, `GET /jobs/{id}`) for **T06**. Confirm?

### Q6 (Arrival OTP generation inside `claim_job`):
- `docs/STATE_MACHINE.md`, `docs/ARCHITECTURE.md`, and `docs/schema.dbml` require `claim_job()` to generate a 4-digit arrival OTP and store only `jobs.arrival_otp_hash`.
- Note: Postgres `pgcrypto` is installed, so `claim_job()` can generate a cryptographically random 4-digit OTP hash inside SQL (e.g., `encode(public.digest(lpad((floor(random() * 10000))::int::text, 4, '0'), 'sha256'), 'hex')` — or `encode(public.gen_random_bytes(...))` / `crypt`). However, `jobs` has no plaintext OTP column (for security), and `claim_job` returns the full `jobs` row to the **worker** (who must NOT see the plaintext OTP, since `POST /jobs/{id}/arrive` requires the worker to ask the customer for the OTP!).
- In **T08/T09**, how the customer receives the 4-digit OTP (push/SMS/session-derived/returned to server for notification) will be finalized when notification/SMS (`O-14`) or `POST /jobs/{id}/arrive` is built.
- For **T05**, is it acceptable for `claim_job()` to populate `jobs.arrival_otp_hash` using `pgcrypto` (e.g., `encode(public.digest(v_raw_otp, 'sha256'), 'hex')` on a 4-digit random code) and never return the plaintext OTP to the worker?

### Q7 (Minor edge cases to confirm in `claim_job` and `advance_wave`):
- **Job expiry check:** Reject `claim_job` if `v_job.expires_at IS NOT NULL AND v_job.expires_at <= now()` (status still `open` before scheduler runs `expire_stale()`).
- **Idempotency on retry (`API_CONTRACTS.md` line 58):** If the **winning** worker calls `claim_job(job_id)` a second time (`v_job.status = 'assigned' AND v_job.worker_id = v_actor_id AND v_offer.status = 'accepted'`), should `claim_job` return `already_taken` (HTTP 409, as documented on `POST /jobs/{id}/claim`?) or re-return the job row? Wait: `POST /jobs/{id}/claim` Errors says `403 not eligible; 409 already_taken`, and `API_CONTRACTS.md` says "a repeated call returns the same result or a documented 409". Returning the job row on same-winner retry (or `already_taken`) — which do you prefer?
- **Exact `claim_job()` eligibility checks:** At claim time, re-verify `wp.kyc_status = 'verified'`, `wp.is_available = true`, `wp.last_seen_at` within freshness window, and matching `worker_skills.skill_level >= services.required_level` (`'heavy' >= 'standard'` via enum ordering). Reject with `42501` (`forbidden: worker not eligible`) if eligibility changed between offer and claim. Confirm.

---

## 1. Files to change

| File | Action |
|---|---|
| `lib/config.ts` | Add typed dispatch tunables (`DISPATCH_CONFIG`) per `ARCHITECTURE.md` line 73 |
| `db/migrations/202612010006_dispatch_and_claim.sql` | New migration (up + down): `advance_wave()` and `claim_job()` |
| `db/tests/007_dispatch_and_claim.sql` | New SQL test file covering wave filtering, indexable `ST_DWithin`, `skill_level`, eligibility, expiry, and `claim_job` |
| `tests/integration/claim-race.test.ts` | New Vitest integration test with 50-parallel-worker race (`max: 55` pool, `Promise.all`, p50/p95 latency logging) |

No changes to existing migrations or `types/database.ts` schema tables (`types/database.ts` regenerated only if `db:types` updates anything; functions do not alter tables).

---

## 2. Migration Plan: `db/migrations/202612010006_dispatch_and_claim.sql`

### 2a. `public.advance_wave(p_job_id uuid, p_config jsonb DEFAULT NULL) RETURNS int`
- `SECURITY DEFINER`, `SET search_path = ''`, owned by `giggs_owner`.
- `REVOKE ALL ON FUNCTION ... FROM PUBLIC; GRANT EXECUTE ON FUNCTION ... TO giggs_app;`
- **Authorization & locking:**
  1. Lock job row first: `SELECT j.*, s.skill_id, s.required_level INTO v_job FROM public.jobs j JOIN public.services s ON s.id = j.service_id WHERE j.id = p_job_id FOR UPDATE OF j;` (raises `P0001` if not found).
  2. Check caller (`app_role()`, `app_user_id()`): allow `app_role() IS NULL` (system/tick), `'super_admin'`, or `'customer'` where `v_job.customer_id = app_user_id()`. Raise `42501` otherwise (`worker` / `society_admin` / other customer cannot trigger dispatch).
- **Idempotency & wave selection:**
  1. If `v_job.status <> 'open'` or `(v_job.expires_at IS NOT NULL AND v_job.expires_at <= now())` -> return `0`.
  2. Read current wave stats: `SELECT COALESCE(MAX(wave_number), 0), MAX(expires_at) INTO v_curr_wave, v_curr_expires_at FROM public.job_offers WHERE job_id = p_job_id;`
  3. If `v_curr_wave > 0 AND v_curr_expires_at > now()` -> current wave is still active! Return `0` (so repeated calls during active wave never create a second wave).
  4. Compute `v_next_wave := v_curr_wave + 1`. Resolve `(v_radius_m, v_min_rating, v_ttl_seconds)` from `p_config` JSONB (or provisional defaults: Wave 1 = 3000m / 4.0 / 30s, Wave 2 = 6000m / 3.5 / 60s, Wave 3+ = wave3Plus radius / minRating / 60s) and `v_freshness_seconds`.
- **Eligible worker query (GiST-indexed `ST_DWithin`):**
  ```sql
  INSERT INTO public.job_offers (
    job_id, worker_id, wave_number, approx_distance_km, offered_price, status, expires_at
  )
  SELECT
    v_job.id,
    wp.user_id,
    v_next_wave,
    ROUND((public.ST_Distance(wp.location, v_job.location) / 1000.0)::numeric, 1),
    v_job.base_price,
    'sent'::public.offer_status,
    now() + make_interval(secs => v_ttl_seconds)
  FROM public.worker_profiles wp
  JOIN public.worker_skills ws ON ws.worker_id = wp.user_id
  WHERE wp.kyc_status = 'verified'::public.kyc_status
    AND wp.is_available = true
    AND wp.location IS NOT NULL
    AND wp.last_seen_at IS NOT NULL
    AND wp.last_seen_at >= now() - make_interval(secs => v_freshness_seconds)
    AND ws.skill_id = v_job.skill_id
    AND ws.skill_level >= v_job.required_level
    AND (<rating predicate per Q2 decision>)
    AND public.ST_DWithin(wp.location, v_job.location, v_radius_m)
    AND wp.user_id <> v_job.customer_id
    AND NOT EXISTS (
      SELECT 1 FROM public.job_offers existing
      WHERE existing.job_id = v_job.id AND existing.worker_id = wp.user_id
    )
  ON CONFLICT (job_id, worker_id) DO NOTHING;
  ```
  - Note `ST_DWithin(wp.location, v_job.location, v_radius_m)` operates on `geography(Point, 4326)` and hits `idx_workers_loc` (GiST). `ST_Distance` appears only in `SELECT` to populate `approx_distance_km`, never in `WHERE`.
  - Workers with an existing offer for `job_id` are excluded via `NOT EXISTS` + `ON CONFLICT (job_id, worker_id) DO NOTHING`.
  - `job_offers` stores only redacted fields (`job_id`, `worker_id`, `wave_number`, `approx_distance_km`, `offered_price`, `status`, `expires_at`), and RLS from T03 blocks workers from reading `jobs` while `status = 'open'`.

### 2b. `public.claim_job(p_job_id uuid)`
- `SECURITY DEFINER`, `SET search_path = ''`, owned by `giggs_owner`.
- `REVOKE ALL ON FUNCTION ... FROM PUBLIC; GRANT EXECUTE ON FUNCTION ... TO giggs_app;`
- **Execution flow:**
  1. **Auth & role check:** Read `v_actor_id := public.app_user_id()`, `v_role := public.app_role()`. If `v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker'`, raise SQLSTATE `42501` (`forbidden: worker role required`).
  2. **Offer check (`job_offers`):** Look up `SELECT * INTO v_offer FROM public.job_offers WHERE job_id = p_job_id AND worker_id = v_actor_id`.
     - If not found -> raise `42501` (`forbidden: no offer for this job`).
     - If `v_offer.status = 'already_taken'` -> return conflict / raise `already_taken` per **Q4**.
     - If `v_offer.status = 'accepted'` -> handle per **Q7** (same-winner retry).
     - If `v_offer.status <> 'sent'` OR `v_offer.expires_at <= now()` -> raise `P0001` (`offer_expired`).
  3. **Eligibility check (`worker_profiles` + `worker_skills` + `services`):**
     - Verify `wp.kyc_status = 'verified'`, `wp.is_available = true`, `wp.last_seen_at >= now() - make_interval(secs => v_freshness_seconds)`, and `ws.skill_level >= s.required_level` for the job's `service_id`.
     - If ineligible -> raise `42501` (`forbidden: worker not eligible`).
  4. **Job expiry check & atomic claim (`jobs`):**
     - Generate 4-digit OTP hash via `pgcrypto` (`public.gen_random_bytes` / `public.digest(..., 'sha256')`).
     - Set `job.transition_meta` for `log_job_status_change()` (`jsonb_build_object('via', 'claim_job', 'offer_id', v_offer.id, 'wave_number', v_offer.wave_number)`).
     - Execute the atomic conditional update:
       ```sql
       UPDATE public.jobs
       SET status = 'assigned'::public.job_status,
           worker_id = v_actor_id,
           claimed_at = now(),
           arrival_otp_hash = v_otp_hash
       WHERE id = p_job_id
         AND status = 'open'::public.job_status
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING * INTO v_claimed_job;
       ```
       - Postgres acquires a row lock on `jobs(id = p_job_id)`, serializing all concurrent callers cleanly.
       - **Note:** `trg_jobs_log_status_update` (T04) automatically inserts the `open -> assigned` row into `job_events` with `actor_user_id = v_actor_id`.
  5. **Branch on `FOUND` (1 winner vs losers):**
     - **If `FOUND` (Winner):**
       - Mark winner's offer accepted: `UPDATE public.job_offers SET status = 'accepted', responded_at = now() WHERE id = v_offer.id;`
       - Mark all other pending offers on this job as taken: `UPDATE public.job_offers SET status = 'already_taken', responded_at = now() WHERE job_id = p_job_id AND id <> v_offer.id AND status = 'sent';`
       - Return full claimed `jobs` row (or `{ outcome: 'claimed', job: ... }` per **Q4**).
     - **If `NOT FOUND` (Zero rows updated — Lost the race or job expired/cancelled):**
       - Check whether job exists and is open-but-expired (`P0001 'job_expired'`), missing (`P0001 'not_found'`), or already `'assigned'` / non-open (`'already_taken'`).
       - Per **Q4**: either mark actor's offer `'already_taken'` and return `{ outcome: 'already_taken', job: null }` (Option A) OR raise `P0001 'already_taken'` relying on winner's update (Option B).

### 2c. Down migration
```sql
-- migrate:down
REVOKE ALL ON FUNCTION public.claim_job(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.claim_job(uuid);
REVOKE ALL ON FUNCTION public.advance_wave(uuid, jsonb) FROM giggs_app;
DROP FUNCTION IF EXISTS public.advance_wave(uuid, jsonb);
```

---

## 3. Shared Config (`lib/config.ts`)
Add `DISPATCH_CONFIG` alongside existing `NAV_ITEMS` / `APP_CONFIG`:
- `wave1`: radius `3000` m, minRating `4.0`, ttlSeconds `30`
- `wave2`: radius `6000` m, minRating `3.5`, ttlSeconds `60`
- `wave3Plus`: radius/minRating/ttlSeconds (per **Q3**)
- `freshnessWindowSeconds` (per **Q3**)
- `jobExpiryHours`: `3`

---

## 4. Verification Tests

### 4a. SQL tests: `db/tests/007_dispatch_and_claim.sql`
Run inside `BEGIN ... ROLLBACK`, testing as `giggs_app`:
1. **Geo & `ST_MakePoint(lng, lat)` order + Wave 1 vs Wave 2 filtering:**
   - Place job at Bengaluru `(77.6408, 12.9716)`.
   - Worker W1 at ~1.5 km, rating 4.5 -> receives Wave 1 offer.
   - Worker W2 at ~4.5 km, rating 3.8 -> excluded in Wave 1 (outside 3000 m and below 4.0); calling `advance_wave` again while Wave 1 is active creates 0 rows; expiring Wave 1 and calling `advance_wave` creates Wave 2 offer ONLY for W2 (does not duplicate W1).
   - Worker W_far at ~12 km -> excluded from Waves 1 & 2.
2. **Eligibility checks:**
   - Unverified KYC (`pending`), offline (`is_available = false`), stale `last_seen_at`, wrong skill, and `standard` worker on a `heavy` service -> all excluded from offers.
   - `heavy` worker on a `standard` service -> eligible (`'heavy' >= 'standard'`).
3. **Unrated worker (`O-08`):** Verified according to chosen Q2 behavior.
4. **Offer secrecy:** While `jobs.status = 'open'`, eligible worker reads their `job_offers` row (sees `approx_distance_km`, `offered_price`) and reads **0 rows** from `public.jobs` (`service_address` / `customer_id` hidden).
5. **`claim_job()` auth, validation & side effects:**
   - Unset actor or `customer` role -> `42501`.
   - Worker without an offer -> `42501`.
   - Worker whose eligibility became false (`is_available = false`) after receiving offer -> `42501`.
   - Worker with expired offer -> `P0001`.
   - Valid worker claim -> job becomes `'assigned'`, `worker_id` & `claimed_at` & `arrival_otp_hash` populated, winner's `job_offers.status = 'accepted'`, other `'sent'` offers -> `'already_taken'`, `job_events` has exactly 1 `'open' -> 'assigned'` row with `actor_user_id = winner`, and worker can now read the full `jobs` row via RLS.

### 4b. 50-Worker Concurrency Race Test: `tests/integration/claim-race.test.ts`
- Uses dedicated `createDbClient(LOCAL_APP_URL, { max: 55 })` (55 connections on `giggs_app_local`, `NOBYPASSRLS`) so all 50 transactions execute genuinely in parallel without waiting on a smaller client pool!
- Seeds 50 distinct verified, available, fresh workers at ~500 m from 1 `open` job, runs `advance_wave` to grant all 50 valid `'sent'` Wave 1 offers, then fires `Promise.all` with 50 concurrent `withActor({ userId, role: 'worker' }, ...)` calls to `claim_job(jobId)`.
- Measures individual latency (`performance.now()`) per worker call and logs `p50` and `p95` claim latency.
- Asserts:
  - **a)** Exactly `1` succeeds and `49` fail with `already_taken` (matching **Q4**).
  - **b)** `jobs.worker_id === winnerId`, `jobs.status === 'assigned'` (per **Q1**), `arrival_otp_hash` is non-null.
  - **c)** Exactly `1` `open -> assigned` row exists in `job_events` with `actor_user_id === winnerId`.
  - **d)** `job_offers` has `1` row `'accepted'` (the winner) and `49` rows `'already_taken'`.
  - **e)** `p50` and `p95` latencies are logged cleanly.
- Plus edge-case tests in `claim-race.test.ts`: stale eligibility rejection (`42501`), expired offer rejection (`P0001`), and `advance_wave` idempotency.

---

> **Waiting for your answers to Q1–Q7 and confirmation with the exact words: `APPROVED T05 PLAN`**
