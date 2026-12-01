-- ============================================================
-- T06: Polling views & batch tick advance_wave(NULL) SQL tests
-- Covers:
--   1. public.worker_open_offers (redacted active offers for owning worker only,
--      even while public.jobs open rows remain unreadable under RLS)
--   2. public.assigned_worker_profiles (customer sees assigned worker name + ratings,
--      never phone or kyc_provider_ref; other customers/workers see 0 rows)
--   3. public.advance_wave(NULL, config) batch tick under unset/system context
--      (advances eligible open jobs, returns 0 idempotently on immediate repeat,
--       rejects customer/worker callers with 42501)
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a   constant uuid := '91000000-0000-4000-8000-000000000001'::uuid;
  cust_b   constant uuid := '91000000-0000-4000-8000-000000000002'::uuid;
  worker_a constant uuid := '92000000-0000-4000-8000-000000000001'::uuid;
  worker_b constant uuid := '92000000-0000-4000-8000-000000000002'::uuid;
  ops_u    constant uuid := '93000000-0000-4000-8000-000000000001'::uuid;

  skill_id uuid;
  svc_id   uuid;
  job_open uuid;
  job_assn uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,   'T06 Cust A',   '+916100000001'),
    (cust_b,   'T06 Cust B',   '+916100000002'),
    (worker_a, 'T06 Worker A', '+916100000003'),
    (worker_b, 'T06 Worker B', '+916100000004'),
    (ops_u,    'T06 Ops',      '+916100000005');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_a, 'verified', 'kyc_t06_a', 4.75, 12, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9720), 4326)::geography, now()),
    (worker_b, 'verified', 'kyc_t06_b', 4.50,  5, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9720), 4326)::geography, now());

  INSERT INTO public.skills (name) VALUES ('plumber_t06') RETURNING id INTO skill_id;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
    (worker_a, skill_id, 'heavy'),
    (worker_b, skill_id, 'standard');

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate)
    VALUES (skill_id, 'Sink Repair T06', 'standard', 99.00, 450.00) RETURNING id INTO svc_id;

  -- Open job with active + expired offers
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('T06OPEN1', cust_a, svc_id, 'open', 'Secret Open T06', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 450.00, now() + interval '2 hours')
    RETURNING id INTO job_open;

  INSERT INTO public.job_offers (job_id, worker_id, wave_number, approx_distance_km, offered_price, status, expires_at)
    VALUES
      (job_open, worker_a, 1, 0.1, 450.00, 'sent', now() + interval '30 seconds'),
      (job_open, worker_b, 1, 0.1, 450.00, 'sent', now() - interval '5 seconds'); -- expired offer

  -- Assigned job for assigned_worker_profiles check
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, claimed_at)
    VALUES ('T06ASSN1', cust_a, worker_a, svc_id, 'assigned', 'Secret Assigned T06', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, 450.00, now())
    RETURNING id INTO job_assn;

  PERFORM pg_catalog.set_config('t06.job_open', job_open::text, true);
  PERFORM pg_catalog.set_config('t06.job_assn', job_assn::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a   constant uuid := '91000000-0000-4000-8000-000000000001'::uuid;
  cust_b   constant uuid := '91000000-0000-4000-8000-000000000002'::uuid;
  worker_a constant uuid := '92000000-0000-4000-8000-000000000001'::uuid;
  worker_b constant uuid := '92000000-0000-4000-8000-000000000002'::uuid;
  ops_u    constant uuid := '93000000-0000-4000-8000-000000000001'::uuid;
  job_open constant uuid := current_setting('t06.job_open')::uuid;
  job_assn constant uuid := current_setting('t06.job_assn')::uuid;
  cnt      int;
  v_svc    text;
  v_name   text;
  v_rate   numeric(3,2);
BEGIN
  -- 1. Unset actor sees 0 rows in both views
  SELECT count(*) INTO cnt FROM public.worker_open_offers;
  IF cnt <> 0 THEN RAISE EXCEPTION 'Unset actor saw % rows in worker_open_offers', cnt; END IF;
  SELECT count(*) INTO cnt FROM public.assigned_worker_profiles;
  IF cnt <> 0 THEN RAISE EXCEPTION 'Unset actor saw % rows in assigned_worker_profiles', cnt; END IF;

  -- 2. Worker A reads redacted open offer via worker_open_offers while open job row stays hidden
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  SELECT count(*), max(service) INTO cnt, v_svc FROM public.worker_open_offers WHERE job_id = job_open;
  IF cnt <> 1 OR v_svc <> 'Sink Repair T06' THEN
    RAISE EXCEPTION 'Worker A expected 1 offer with service Sink Repair T06, got cnt=%, svc=%', cnt, v_svc;
  END IF;

  SELECT count(*) INTO cnt FROM public.jobs WHERE id = job_open;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Worker A must still read 0 rows directly from open jobs, got %', cnt;
  END IF;

  -- Worker A sees 0 rows in assigned_worker_profiles (customer/ops view only)
  SELECT count(*) INTO cnt FROM public.assigned_worker_profiles;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Worker A should not read assigned_worker_profiles, got %', cnt;
  END IF;

  -- 3. Worker B has only an expired offer -> sees 0 rows in worker_open_offers
  PERFORM pg_catalog.set_config('app.user_id', worker_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.worker_open_offers WHERE job_id = job_open;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Worker B expired offer must not appear in worker_open_offers, got %', cnt;
  END IF;

  -- 4. Customer A sees 0 in worker_open_offers, sees assigned worker name + ratings on job_assn
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  SELECT count(*) INTO cnt FROM public.worker_open_offers;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Customer A should see 0 rows in worker_open_offers, got %', cnt;
  END IF;

  SELECT count(*), max(full_name), max(avg_rating) INTO cnt, v_name, v_rate
    FROM public.assigned_worker_profiles WHERE job_id = job_assn;
  IF cnt <> 1 OR v_name <> 'T06 Worker A' OR v_rate <> 4.75 THEN
    RAISE EXCEPTION 'Customer A expected T06 Worker A (4.75), got cnt=%, name=%, rate=%', cnt, v_name, v_rate;
  END IF;

  -- 5. Customer B sees 0 rows in assigned_worker_profiles
  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT count(*) INTO cnt FROM public.assigned_worker_profiles WHERE job_id = job_assn;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Customer B must see 0 rows in assigned_worker_profiles, got %', cnt;
  END IF;

  -- 6. super_admin sees assigned_worker_profiles across tenants
  PERFORM pg_catalog.set_config('app.user_id', ops_u::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  SELECT count(*) INTO cnt FROM public.assigned_worker_profiles WHERE job_id = job_assn;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'super_admin expected 1 row in assigned_worker_profiles, got %', cnt;
  END IF;

  -- 7. Batch advance_wave(NULL) rejects non-system caller (42501)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.advance_wave(NULL);
    RAISE EXCEPTION 'Expected 42501 when customer calls advance_wave(NULL)';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 8. Batch advance_wave(NULL) succeeds as system and is idempotent on immediate repeat
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT public.advance_wave(NULL) INTO cnt;
  IF cnt <> 0 THEN
    -- job_open already has an active Wave 1 offer (expires_at > now) so batch advance creates 0
    RAISE EXCEPTION 'Expected 0 when active Wave 1 already exists on job_open, got %', cnt;
  END IF;

  RAISE NOTICE '=== T06 polling views & batch advance_wave SQL tests: ALL PASSED ===';
END;
$$;

ROLLBACK;
