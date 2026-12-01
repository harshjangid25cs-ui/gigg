-- ============================================================
-- T05: Geo-filtered wave dispatch (advance_wave) & atomic claim_job()
-- Covers: ST_DWithin GiST filtering, ST_MakePoint(lng, lat),
--         wave 1/2/3+ radius & rating rules, D-07/O-08 unrated worker rule,
--         skill_level hierarchy, freshness & KYC/availability checks,
--         offer anti-leakage, OTP hashing, idempotent retry, and claim denials.
-- ============================================================

BEGIN;

-- Create temporary test helper table/vars or sequence inside one transaction;
-- we use session GUCs to pass generated IDs across DO blocks separated by RESET ROLE.

DO $$
DECLARE
  cust_a      constant uuid := 'd0000000-0000-4000-8000-000000000001'::uuid;
  cust_b      constant uuid := 'd0000000-0000-4000-8000-000000000002'::uuid;
  w_wave1     constant uuid := 'd1000000-0000-4000-8000-000000000001'::uuid;
  w_wave2     constant uuid := 'd1000000-0000-4000-8000-000000000002'::uuid;
  w_unrated   constant uuid := 'd1000000-0000-4000-8000-000000000003'::uuid;
  w_wave3     constant uuid := 'd1000000-0000-4000-8000-000000000004'::uuid;
  w_too_far   constant uuid := 'd1000000-0000-4000-8000-000000000005'::uuid;
  w_unverif   constant uuid := 'd1000000-0000-4000-8000-000000000006'::uuid;
  w_offline   constant uuid := 'd1000000-0000-4000-8000-000000000007'::uuid;
  w_stale     constant uuid := 'd1000000-0000-4000-8000-000000000008'::uuid;
  w_wrongsk   constant uuid := 'd1000000-0000-4000-8000-000000000009'::uuid;
  w_becomeoff constant uuid := 'd1000000-0000-4000-8000-000000000010'::uuid;

  skill_plumb uuid;
  skill_carp  uuid;
  svc_std     uuid;
  svc_heavy   uuid;

  job_std     uuid;
  job_heavy   uuid;
  job_exp     uuid;
  job_custom  uuid;
BEGIN
  -- 1. Seed users
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,      'Cust A Dispatch',    '+919100000001'),
    (cust_b,      'Cust B Dispatch',    '+919100000002'),
    (w_wave1,     'Worker Wave1',       '+919100000011'),
    (w_wave2,     'Worker Wave2',       '+919100000012'),
    (w_unrated,   'Worker Unrated',     '+919100000013'),
    (w_wave3,     'Worker Wave3',       '+919100000014'),
    (w_too_far,   'Worker TooFar',      '+919100000015'),
    (w_unverif,   'Worker Unverified',  '+919100000016'),
    (w_offline,   'Worker Offline',     '+919100000017'),
    (w_stale,     'Worker Stale',       '+919100000018'),
    (w_wrongsk,   'Worker WrongSkill',  '+919100000019'),
    (w_becomeoff, 'Worker BecomeOff',   '+919100000020');

  -- 2. Seed skills & services
  INSERT INTO public.skills (name) VALUES ('plumber_t05') RETURNING id INTO skill_plumb;
  INSERT INTO public.skills (name) VALUES ('carpenter_t05') RETURNING id INTO skill_carp;

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate)
    VALUES (skill_plumb, 'Tap Fix Std', 'standard', 99.00, 500.00) RETURNING id INTO svc_std;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate)
    VALUES (skill_plumb, 'Heavy Pipe Reroute', 'heavy', 199.00, 900.00) RETURNING id INTO svc_heavy;

  -- 3. Seed worker_profiles around job center (lng=77.6408, lat=12.9716)
  --    Remember PostGIS ST_MakePoint(lng, lat) order!
  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    -- ~1.66 km north, rated 4.50 -> matches Wave 1
    (w_wave1,     'verified', 'kyc_t05_1',  4.50, 10, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9866), 4326)::geography, now()),
    -- ~4.42 km north, rated 3.80 -> matches Wave 2 (outside 3000m, rating < 4.0)
    (w_wave2,     'verified', 'kyc_t05_2',  3.80,  5, true,  ST_SetSRID(ST_MakePoint(77.6408, 13.0116), 4326)::geography, now()),
    -- ~1.11 km north, unrated (rating_count=0) -> excluded Wave 1, eligible Wave 2+ (D-07)
    (w_unrated,   'verified', 'kyc_t05_3',  0.00,  0, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9816), 4326)::geography, now()),
    -- ~7.74 km north, rated 2.90 -> excluded Wave 1 & 2, eligible Wave 3+
    (w_wave3,     'verified', 'kyc_t05_4',  2.90,  3, true,  ST_SetSRID(ST_MakePoint(77.6408, 13.0416), 4326)::geography, now()),
    -- ~13.27 km north -> always outside 10000m Wave 3+ radius
    (w_too_far,   'verified', 'kyc_t05_5',  5.00, 20, true,  ST_SetSRID(ST_MakePoint(77.6408, 13.0916), 4326)::geography, now()),
    -- ~1.11 km, unverified KYC -> always excluded
    (w_unverif,   'pending',  'kyc_t05_6',  4.80,  8, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9816), 4326)::geography, now()),
    -- ~1.11 km, offline -> always excluded
    (w_offline,   'verified', 'kyc_t05_7',  4.80,  8, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9816), 4326)::geography, now()),
    -- ~1.11 km, stale last_seen_at (20m ago > 900s) -> always excluded
    (w_stale,     'verified', 'kyc_t05_8',  4.80,  8, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9816), 4326)::geography, now() - interval '20 minutes'),
    -- ~1.11 km, wrong skill (carpenter only) -> always excluded for plumbing jobs
    (w_wrongsk,   'verified', 'kyc_t05_9',  4.80,  8, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9816), 4326)::geography, now()),
    -- ~1.11 km, eligible at Wave 1 (standard), will be flipped offline before claim_job check
    (w_becomeoff, 'verified', 'kyc_t05_10', 4.60, 12, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9816), 4326)::geography, now());

  -- 4. Seed worker_skills
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
    (w_wave1,     skill_plumb, 'heavy'),
    (w_wave2,     skill_plumb, 'standard'),
    (w_unrated,   skill_plumb, 'standard'),
    (w_wave3,     skill_plumb, 'standard'),
    (w_too_far,   skill_plumb, 'heavy'),
    (w_unverif,   skill_plumb, 'heavy'),
    (w_offline,   skill_plumb, 'heavy'),
    (w_stale,     skill_plumb, 'heavy'),
    (w_wrongsk,   skill_carp,  'heavy'),
    (w_becomeoff, skill_plumb, 'standard');

  -- 5. Seed jobs at (77.6408, 12.9716)
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('T05STD1', cust_a, svc_std, 'open', 'Cust A Secret Address T05',
            ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 500.00, now() + interval '3 hours')
    RETURNING id INTO job_std;

  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('T05HVY1', cust_a, svc_heavy, 'open', 'Cust A Heavy Address T05',
            ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 900.00, now() + interval '3 hours')
    RETURNING id INTO job_heavy;

  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('T05EXP1', cust_a, svc_std, 'open', 'Cust A Expired T05',
            ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 500.00, now() - interval '1 minute')
    RETURNING id INTO job_exp;

  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('T05CUS1', cust_a, svc_std, 'open', 'Cust A Custom OTP T05',
            ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 500.00, now() + interval '3 hours')
    RETURNING id INTO job_custom;

  -- Stash generated UUIDs in transaction-local GUCs for subsequent blocks
  PERFORM pg_catalog.set_config('test.job_std', job_std::text, true);
  PERFORM pg_catalog.set_config('test.job_heavy', job_heavy::text, true);
  PERFORM pg_catalog.set_config('test.job_exp', job_exp::text, true);
  PERFORM pg_catalog.set_config('test.job_custom', job_custom::text, true);
END;
$$;

-- ==================== PART A: Wave 1 Dispatch & Auth ====================
SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'd0000000-0000-4000-8000-000000000001'::uuid;
  cust_b      constant uuid := 'd0000000-0000-4000-8000-000000000002'::uuid;
  w_wave1     constant uuid := 'd1000000-0000-4000-8000-000000000001'::uuid;
  w_becomeoff constant uuid := 'd1000000-0000-4000-8000-000000000010'::uuid;
  job_std     constant uuid := current_setting('test.job_std')::uuid;
  job_exp     constant uuid := current_setting('test.job_exp')::uuid;
  n_created   int;
  cnt         int;
BEGIN
  -- 1. Worker / other customer cannot call advance_wave -> 42501
  PERFORM pg_catalog.set_config('app.user_id', w_wave1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.advance_wave(job_std);
    RAISE EXCEPTION 'Expected 42501 when worker calls advance_wave';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.advance_wave(job_std);
    RAISE EXCEPTION 'Expected 42501 when unrelated customer calls advance_wave';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. Expired job does not create offers (returns 0)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  n_created := public.advance_wave(job_exp);
  IF n_created <> 0 THEN
    RAISE EXCEPTION 'Expected 0 offers for expired job, got %', n_created;
  END IF;

  -- 3. Customer owner creates Wave 1 offers on job_std: strictly w_wave1 & w_becomeoff
  n_created := public.advance_wave(job_std);
  IF n_created <> 2 THEN
    RAISE EXCEPTION 'Wave 1 expected 2 offers (w_wave1, w_becomeoff), got %', n_created;
  END IF;

  -- 4. Calling advance_wave again while Wave 1 is active returns 0 (idempotent)
  n_created := public.advance_wave(job_std);
  IF n_created <> 0 THEN
    RAISE EXCEPTION 'Duplicate advance_wave during active wave must return 0, got %', n_created;
  END IF;

  -- 5. Anti-leakage: w_wave1 reads own redacted offer (1 row), reads 0 rows from open jobs
  PERFORM pg_catalog.set_config('app.user_id', w_wave1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_std;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Worker w_wave1 should read 1 offer, got %', cnt;
  END IF;
  SELECT count(*) INTO cnt FROM public.jobs WHERE id = job_std;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Anti-leakage violated: worker read open job row count=%', cnt;
  END IF;

  RAISE NOTICE 'T05 Part A (Wave 1, idempotency, auth, anti-leakage) OK';
END;
$$;

-- ==================== PART B: Simulate Wave 1 expiry -> Wave 2 -> Wave 3+ ====================
RESET ROLE;
UPDATE public.job_offers
   SET expires_at = now() - interval '1 second'
 WHERE job_id = current_setting('test.job_std')::uuid
   AND wave_number = 1;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  job_std     constant uuid := current_setting('test.job_std')::uuid;
  w_wave2     constant uuid := 'd1000000-0000-4000-8000-000000000002'::uuid;
  w_unrated   constant uuid := 'd1000000-0000-4000-8000-000000000003'::uuid;
  n_created   int;
  cnt         int;
BEGIN
  -- Call advance_wave as system (both unset, as tick scheduler does)
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  n_created := public.advance_wave(job_std);
  -- Expect w_wave2 + w_unrated (D-07 unrated worker now eligible in Wave 2); w_wave1 & w_becomeoff already have offers
  IF n_created <> 2 THEN
    RAISE EXCEPTION 'Wave 2 expected 2 new offers (w_wave2, w_unrated), got %', n_created;
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', w_unrated::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_std AND wave_number = 2;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected w_unrated to receive Wave 2 offer (O-08/D-07), got %', cnt;
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', w_wave2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_std AND wave_number = 2;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected w_wave2 to receive Wave 2 offer, got %', cnt;
  END IF;

  RAISE NOTICE 'T05 Part B (Wave 2 + D-07 unrated worker eligibility) OK';
END;
$$;

-- Expire Wave 2 -> Wave 3+ (picks up w_wave3 within 10km; excludes too_far/unverif/offline/stale/wrong_skill)
RESET ROLE;
UPDATE public.job_offers
   SET expires_at = now() - interval '1 second'
 WHERE job_id = current_setting('test.job_std')::uuid
   AND wave_number = 2;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  job_std     constant uuid := current_setting('test.job_std')::uuid;
  w_wave3     constant uuid := 'd1000000-0000-4000-8000-000000000004'::uuid;
  n_created   int;
  cnt         int;
BEGIN
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  n_created := public.advance_wave(job_std);
  IF n_created <> 1 THEN
    RAISE EXCEPTION 'Wave 3 expected 1 new offer (w_wave3 only), got %', n_created;
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', w_wave3::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_std AND wave_number = 3;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected w_wave3 to receive Wave 3 offer, got %', cnt;
  END IF;

  RAISE NOTICE 'T05 Part B2 (Wave 3 + ineligible exclusions) OK';
END;
$$;

-- ==================== PART C: Skill Level Hierarchy on Heavy Job ====================
RESET ROLE;

DO $$
DECLARE
  job_heavy constant uuid := current_setting('test.job_heavy')::uuid;
  w_wave1   constant uuid := 'd1000000-0000-4000-8000-000000000001'::uuid;
  n_created int;
  cnt       int;
BEGIN
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  -- Wave 1 on heavy job: only w_wave1 has 'heavy' skill_level
  n_created := public.advance_wave(job_heavy);
  IF n_created <> 1 THEN
    RAISE EXCEPTION 'Heavy job Wave 1 expected 1 offer (w_wave1 heavy), got %', n_created;
  END IF;

  UPDATE public.job_offers SET expires_at = now() - interval '1 second' WHERE job_id = job_heavy;

  -- Wave 2 on heavy job: standard workers (w_wave2, w_unrated, w_becomeoff) must NOT qualify
  n_created := public.advance_wave(job_heavy);
  IF n_created <> 0 THEN
    RAISE EXCEPTION 'Heavy job Wave 2 expected 0 standard-worker offers, got %', n_created;
  END IF;

  -- Also prove heavy worker CAN match standard job (already proved above via job_std Wave 1!)
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_heavy AND worker_id = w_wave1;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected w_wave1 offer on heavy job';
  END IF;

  RAISE NOTICE 'T05 Part C (skill_level hierarchy heavy >= standard) OK';
END;
$$;

-- ==================== PART D: claim_job() Checks, Denials, Side Effects & Idempotent Retry ====================
-- Refresh Wave 1 offers on job_std for claim testing; flip w_becomeoff offline after offer sent
UPDATE public.job_offers
   SET expires_at = now() + interval '5 minutes'
 WHERE job_id = current_setting('test.job_std')::uuid;

UPDATE public.worker_profiles
   SET is_available = false
 WHERE user_id = 'd1000000-0000-4000-8000-000000000010'::uuid;

-- Also test expired offer & expired job via job_custom + job_exp
INSERT INTO public.job_offers (job_id, worker_id, wave_number, approx_distance_km, offered_price, status, expires_at)
VALUES
  (current_setting('test.job_exp')::uuid,    'd1000000-0000-4000-8000-000000000001'::uuid, 1, 1.7, 500.00, 'sent', now() + interval '5 minutes'),
  (current_setting('test.job_custom')::uuid, 'd1000000-0000-4000-8000-000000000002'::uuid, 1, 4.4, 500.00, 'sent', now() - interval '1 second'),
  (current_setting('test.job_custom')::uuid, 'd1000000-0000-4000-8000-000000000001'::uuid, 1, 1.7, 500.00, 'sent', now() + interval '5 minutes');

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'd0000000-0000-4000-8000-000000000001'::uuid;
  w_wave1     constant uuid := 'd1000000-0000-4000-8000-000000000001'::uuid;
  w_wave2     constant uuid := 'd1000000-0000-4000-8000-000000000002'::uuid;
  w_too_far   constant uuid := 'd1000000-0000-4000-8000-000000000005'::uuid;
  w_becomeoff constant uuid := 'd1000000-0000-4000-8000-000000000010'::uuid;
  job_std     constant uuid := current_setting('test.job_std')::uuid;
  job_exp     constant uuid := current_setting('test.job_exp')::uuid;
  job_custom  constant uuid := current_setting('test.job_custom')::uuid;
  claimed     public.jobs%ROWTYPE;
  retry_row   public.jobs%ROWTYPE;
  cnt         int;
BEGIN
  -- 1. Unset actor -> 42501
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  BEGIN
    PERFORM public.claim_job(job_std);
    RAISE EXCEPTION 'Expected 42501 for unset actor calling claim_job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. Customer role -> 42501
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.claim_job(job_std);
    RAISE EXCEPTION 'Expected 42501 for customer calling claim_job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. Worker without offer -> 42501
  PERFORM pg_catalog.set_config('app.user_id', w_too_far::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.claim_job(job_std);
    RAISE EXCEPTION 'Expected 42501 for worker without offer';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 4. Worker who became offline after offer -> 42501
  PERFORM pg_catalog.set_config('app.user_id', w_becomeoff::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.claim_job(job_std);
    RAISE EXCEPTION 'Expected 42501 for offline worker at claim time';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 5. Expired offer -> P0001
  PERFORM pg_catalog.set_config('app.user_id', w_wave2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.claim_job(job_custom);
    RAISE EXCEPTION 'Expected P0001 for expired offer';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  -- 6. Expired job -> P0001 (job_expired)
  PERFORM pg_catalog.set_config('app.user_id', w_wave1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.claim_job(job_exp);
    RAISE EXCEPTION 'Expected P0001 for expired job';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  -- 7. Caller-supplied OTP hash works on job_custom
  SELECT * INTO claimed FROM public.claim_job(job_custom, 'sha256_custom_otp_hash');
  IF claimed.status <> 'assigned' OR claimed.arrival_otp_hash <> 'sha256_custom_otp_hash' THEN
    RAISE EXCEPTION 'Caller OTP hash claim failed: status=%, otp=%', claimed.status, claimed.arrival_otp_hash;
  END IF;

  -- 8. Valid claim with pgcrypto auto-OTP on job_std
  SELECT * INTO claimed FROM public.claim_job(job_std);
  IF claimed.status <> 'assigned' OR claimed.worker_id <> w_wave1 OR claimed.claimed_at IS NULL THEN
    RAISE EXCEPTION 'claim_job failed on job_std: status=%, worker_id=%', claimed.status, claimed.worker_id;
  END IF;
  IF claimed.arrival_otp_hash IS NULL OR length(claimed.arrival_otp_hash) <> 64 THEN
    RAISE EXCEPTION 'Expected 64-char sha256 arrival_otp_hash, got %', claimed.arrival_otp_hash;
  END IF;

  -- Winner's offer is 'accepted'
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_std AND worker_id = w_wave1 AND status = 'accepted';
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected winner offer status = accepted';
  END IF;

  -- Winner can now read full jobs row via RLS
  SELECT count(*) INTO cnt FROM public.jobs WHERE id = job_std AND service_address = 'Cust A Secret Address T05';
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Winner should be able to read full jobs row after claim';
  END IF;

  -- Same-winner retry returns row idempotently and does not create extra job_events
  SELECT * INTO retry_row FROM public.claim_job(job_std);
  IF retry_row.id <> claimed.id OR retry_row.status <> 'assigned' THEN
    RAISE EXCEPTION 'Same-winner retry failed';
  END IF;

  SELECT count(*) INTO cnt FROM public.job_events
   WHERE job_id = job_std AND from_status = 'open' AND to_status = 'assigned' AND actor_user_id = w_wave1;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 open->assigned event in job_events, got %', cnt;
  END IF;

  -- Losing worker w_wave2 sees offer marked already_taken and gets P0001
  PERFORM pg_catalog.set_config('app.user_id', w_wave2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.job_offers WHERE job_id = job_std AND status = 'already_taken';
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected losing worker offer marked already_taken, got %', cnt;
  END IF;

  BEGIN
    PERFORM public.claim_job(job_std);
    RAISE EXCEPTION 'Expected P0001 for losing worker calling claim_job';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%already_taken%' THEN
      RAISE EXCEPTION 'Expected already_taken error, got: %', SQLERRM;
    END IF;
  END;

  RAISE NOTICE 'T05 Part D (claim_job auth, guards, OTP, events, retry, already_taken) OK';
END;
$$;

-- Owner check: all non-winner 'sent' offers on job_std (3 others: w_wave2, w_unrated, w_wave3, w_becomeoff = 4) became already_taken
RESET ROLE;
DO $$
DECLARE
  job_std constant uuid := current_setting('test.job_std')::uuid;
  n_acc   int;
  n_taken int;
BEGIN
  SELECT count(*) INTO n_acc   FROM public.job_offers WHERE job_id = job_std AND status = 'accepted';
  SELECT count(*) INTO n_taken FROM public.job_offers WHERE job_id = job_std AND status = 'already_taken';
  IF n_acc <> 1 OR n_taken <> 4 THEN
    RAISE EXCEPTION 'Expected 1 accepted & 4 already_taken on job_std, got accepted=%, already_taken=%', n_acc, n_taken;
  END IF;
  RAISE NOTICE '=== T05 dispatch & claim SQL tests: ALL PASSED ===';
END;
$$;

ROLLBACK;
