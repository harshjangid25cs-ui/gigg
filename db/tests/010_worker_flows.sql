-- ============================================================
-- T09: Worker Flows (availability, claim_seq, OTP lockout, after_photo complete) SQL tests
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a      constant uuid := 'a9000000-0000-4000-8000-000000000001'::uuid;
  worker_ok   constant uuid := 'b9000000-0000-4000-8000-000000000001'::uuid;
  worker_pend constant uuid := 'b9000000-0000-4000-8000-000000000002'::uuid;
  worker_ok2  constant uuid := 'b9000000-0000-4000-8000-000000000003'::uuid;

  sk_plumb uuid;
  svc_id   uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,      'T09 Cust A',      '+916900000001'),
    (worker_ok,   'T09 Worker OK',   '+916900000002'),
    (worker_pend, 'T09 Worker Pend', '+916900000003'),
    (worker_ok2,  'T09 Worker OK2',  '+916900000004');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_ok,   'verified', 'kyc_t09_ok',   4.80, 12, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
    (worker_pend, 'pending',  'kyc_t09_pend', 0.00,  0, false, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
    (worker_ok2,  'verified', 'kyc_t09_ok2',  3.80,  5, true,  ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now());

  INSERT INTO public.skills (name) VALUES ('plumber_t09') RETURNING id INTO sk_plumb;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
    (worker_ok,  sk_plumb, 'heavy'),
    (worker_ok2, sk_plumb, 'standard');
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
    VALUES (sk_plumb, 'Pipe Valve Fix T09', 'standard', 120.00, 600.00, true)
    RETURNING id INTO svc_id;

  PERFORM pg_catalog.set_config('t09.svc_id', svc_id::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'a9000000-0000-4000-8000-000000000001'::uuid;
  worker_ok   constant uuid := 'b9000000-0000-4000-8000-000000000001'::uuid;
  worker_pend constant uuid := 'b9000000-0000-4000-8000-000000000002'::uuid;
  worker_ok2  constant uuid := 'b9000000-0000-4000-8000-000000000003'::uuid;
  svc_id      constant uuid := current_setting('t09.svc_id')::uuid;

  avail_row   record;
  j_row       public.jobs%ROWTYPE;
  otp_res     record;
  valid_hash  constant text := repeat('a', 64);
  valid_key   text;
  i           int;
BEGIN
  -- 1. set_worker_availability denies unset actor & customer role (42501)
  BEGIN
    PERFORM * FROM public.set_worker_availability(true, 77.64, 12.97);
    RAISE EXCEPTION 'Expected 42501 for unset actor';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.set_worker_availability(true, 77.64, 12.97);
    RAISE EXCEPTION 'Expected 42501 for customer calling set_worker_availability';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. Pending KYC worker cannot set is_available = true, but can set is_available = false
  PERFORM pg_catalog.set_config('app.user_id', worker_pend::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM * FROM public.set_worker_availability(true, 77.64, 12.97);
    RAISE EXCEPTION 'Expected kyc_not_verified for pending KYC worker';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'kyc_not_verified%' THEN RAISE; END IF;
  END;

  SELECT * INTO avail_row FROM public.set_worker_availability(false, NULL, NULL);
  ASSERT avail_row.is_available = false;

  -- 3. Verified worker coordinate validation & going available
  PERFORM pg_catalog.set_config('app.user_id', worker_ok::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  BEGIN
    PERFORM * FROM public.set_worker_availability(true, 77.64, NULL);
    RAISE EXCEPTION 'Expected half-coordinate rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'validation_failed%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM * FROM public.set_worker_availability(true, 181.0, 12.97);
    RAISE EXCEPTION 'Expected out-of-bounds lng rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_location%' THEN RAISE; END IF;
  END;

  SELECT * INTO avail_row FROM public.set_worker_availability(true, 77.6410, 12.9720);
  ASSERT avail_row.is_available = true;
  ASSERT avail_row.kyc_status = 'verified'::public.kyc_status;
  ASSERT abs(avail_row.lng - 77.6410) < 0.0001;
  ASSERT abs(avail_row.lat - 12.9720) < 0.0001;

  -- 4. Customer books a job with standard 60s Wave 1 (reaches only worker_ok >= 4.0)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO j_row FROM public.create_job(
    svc_id,
    77.6408,
    12.9716,
    '10 T09 Cross',
    NULL,
    NULL,
    NULL,
    '{"freshnessWindowSeconds":900,"wave1":{"radiusMeters":3000,"minRating":4.0,"ttlSeconds":60},"wave2":{"radiusMeters":6000,"minRating":3.5,"ttlSeconds":60}}'::jsonb
  );
  PERFORM pg_catalog.set_config('t09.job_id', j_row.id::text, true);

  -- 5. Worker OK claims (#1 -> claim_seq = 1), gets 5 wrong OTP failures (locks without rollback), cancels
  PERFORM pg_catalog.set_config('app.user_id', worker_ok::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO j_row FROM public.claim_job(j_row.id);
  ASSERT j_row.status = 'assigned'::public.job_status;
  ASSERT j_row.claim_seq = 1;
  ASSERT j_row.arrival_otp_attempts = 0;
  ASSERT j_row.arrival_otp_locked_until IS NULL;

  -- Wrong worker cannot call set_job_arrival_otp_hash (42501)
  PERFORM pg_catalog.set_config('app.user_id', worker_ok2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.set_job_arrival_otp_hash(j_row.id, 1, valid_hash);
    RAISE EXCEPTION 'Expected 42501 for wrong worker setting OTP hash';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', worker_ok::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  -- Wrong claim_seq rejected
  BEGIN
    PERFORM public.set_job_arrival_otp_hash(j_row.id, 99, valid_hash);
    RAISE EXCEPTION 'Expected claim_seq mismatch error';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'conflict%' THEN RAISE; END IF;
  END;
  PERFORM public.set_job_arrival_otp_hash(j_row.id, 1, valid_hash);

  -- record_arrival_otp_failure commits attempts 1..5 and locks on 5th without throwing
  FOR i IN 1..4 LOOP
    SELECT * INTO otp_res FROM public.record_arrival_otp_failure(j_row.id, 5, 900);
    ASSERT otp_res.outcome = 'invalid_otp';
    ASSERT otp_res.attempts = i;
    ASSERT otp_res.locked_until IS NULL;
  END LOOP;

  SELECT * INTO otp_res FROM public.record_arrival_otp_failure(j_row.id, 5, 900);
  ASSERT otp_res.outcome = 'locked_on_attempt';
  ASSERT otp_res.attempts = 5;
  ASSERT otp_res.locked_until > now();

  -- Blocked while locked
  BEGIN
    PERFORM public.transition_job(j_row.id, 'arrived_on_site'::public.job_status, NULL);
    RAISE EXCEPTION 'Expected otp_locked error on transition while locked';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'otp_locked%' THEN RAISE; END IF;
  END;

  -- Cancel reverts open and clears lockout counters
  SELECT * INTO j_row FROM public.transition_job(j_row.id, 'open'::public.job_status, '{"reason":"rebook"}'::jsonb);
  ASSERT j_row.status = 'open'::public.job_status;
  ASSERT j_row.arrival_otp_attempts = 0;
  ASSERT j_row.arrival_otp_locked_until IS NULL;
END;
$$;

-- Simulate Wave 1 TTL elapsed as test owner before Wave 2 dispatch
RESET ROLE;
UPDATE public.job_offers
   SET expires_at = now() - interval '1 second'
 WHERE job_id = current_setting('t09.job_id')::uuid;
SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a     constant uuid := 'a9000000-0000-4000-8000-000000000001'::uuid;
  worker_ok2 constant uuid := 'b9000000-0000-4000-8000-000000000003'::uuid;
  v_job_id   constant uuid := current_setting('t09.job_id')::uuid;
  j_row      public.jobs%ROWTYPE;
  valid_key  text;
BEGIN
  -- 6. Customer advances Wave 2 -> reaches worker_ok2 (rating 3.80), who claims (#2 -> claim_seq = 2)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  PERFORM public.advance_wave(
    v_job_id,
    '{"freshnessWindowSeconds":900,"wave1":{"radiusMeters":3000,"minRating":4.0,"ttlSeconds":60},"wave2":{"radiusMeters":6000,"minRating":3.5,"ttlSeconds":60}}'::jsonb
  );

  PERFORM pg_catalog.set_config('app.user_id', worker_ok2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO j_row FROM public.claim_job(v_job_id);
  ASSERT j_row.claim_seq = 2;
  ASSERT j_row.arrival_otp_attempts = 0;
  ASSERT j_row.arrival_otp_locked_until IS NULL;

  -- 7. Arrive -> in_progress -> work_completed with canonical after_photo_path
  SELECT * INTO j_row FROM public.transition_job(j_row.id, 'arrived_on_site'::public.job_status, NULL);
  ASSERT j_row.status = 'arrived_on_site'::public.job_status;
  SELECT * INTO j_row FROM public.transition_job(j_row.id, 'in_progress'::public.job_status, NULL);
  ASSERT j_row.status = 'in_progress'::public.job_status;

  BEGIN
    PERFORM public.transition_job(j_row.id, 'work_completed'::public.job_status, NULL);
    RAISE EXCEPTION 'Expected after_photo_path required rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'after_photo_path is required%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.transition_job(
      j_row.id,
      'work_completed'::public.job_status,
      '{"after_photo_path":"jobs/00000000-0000-4000-8000-000000000000/after_photo/11111111-1111-4111-8111-111111111111.jpg"}'::jsonb
    );
    RAISE EXCEPTION 'Expected invalid after_photo_path prefix rejection';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'validation_failed%' THEN RAISE; END IF;
  END;

  valid_key := 'jobs/' || j_row.id::text || '/after_photo/11111111-1111-4111-8111-111111111111.jpg';
  SELECT * INTO j_row FROM public.transition_job(
    j_row.id,
    'work_completed'::public.job_status,
    jsonb_build_object('after_photo_path', valid_key)
  );
  ASSERT j_row.status = 'work_completed'::public.job_status;
  ASSERT j_row.after_photo_path = valid_key;
  ASSERT j_row.completed_at IS NOT NULL;
END;
$$;

ROLLBACK;
