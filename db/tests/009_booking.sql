-- ============================================================
-- T08: Customer Booking (create_job) SQL tests
-- Covers:
--   1. Direct booking: open status, server base_rate snapshot, 12-char box_code,
--      3h expires_at, job_events initial log, Wave 1 offers created in same tx
--   2. Society drive booking: queued_for_drive, NULL expires_at, approved member check
--   3. Denials: unset/worker role (42501), unapproved member (42501),
--      inactive service (P0001), non-collecting drive (P0001), skill mismatch (P0001),
--      invalid coordinate bounds (P0001)
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a      constant uuid := '94000000-0000-4000-8000-000000000001'::uuid;
  cust_pend   constant uuid := '94000000-0000-4000-8000-000000000002'::uuid;
  worker_a    constant uuid := '95000000-0000-4000-8000-000000000001'::uuid;
  admin_a     constant uuid := '96000000-0000-4000-8000-000000000001'::uuid;

  sk_plumb    uuid;
  sk_carp     uuid;
  svc_act     uuid;
  svc_inact   uuid;
  svc_carp    uuid;
  soc_id      uuid;
  flat_id     uuid;
  drv_coll    uuid;
  drv_open    uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,    'T08 Cust A',   '+916400000001'),
    (cust_pend, 'T08 Pending',  '+916400000002'),
    (worker_a,  'T08 Worker A', '+916400000003'),
    (admin_a,   'T08 Admin A',  '+916400000004');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_a, 'verified', 'kyc_t08_wa', 4.60, 8, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9750), 4326)::geography, now());

  INSERT INTO public.skills (name) VALUES ('plumber_t08') RETURNING id INTO sk_plumb;
  INSERT INTO public.skills (name) VALUES ('carpenter_t08') RETURNING id INTO sk_carp;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES (worker_a, sk_plumb, 'heavy');

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
    VALUES (sk_plumb, 'Leak Fix T08', 'standard', 99.00, 525.00, true) RETURNING id INTO svc_act;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
    VALUES (sk_plumb, 'Old Service T08', 'standard', 99.00, 300.00, false) RETURNING id INTO svc_inact;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
    VALUES (sk_carp, 'Door Fix T08', 'standard', 99.00, 450.00, true) RETURNING id INTO svc_carp;

  INSERT INTO public.societies (name, address, location, admin_user_id)
    VALUES ('T08 Soc', 'T08 Addr', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, admin_a)
    RETURNING id INTO soc_id;
  INSERT INTO public.flats (society_id, block, flat_number)
    VALUES (soc_id, 'A', '404') RETURNING id INTO flat_id;

  INSERT INTO public.society_members (user_id, flat_id, status, approved_by, approved_at)
    VALUES
      (cust_a, flat_id, 'approved', admin_a, now()),
      (cust_pend, flat_id, 'pending', NULL, NULL);

  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
    VALUES
      (soc_id, sk_plumb, current_date + 2, 't08_coll_tok', 'collecting', now() + interval '2 days')
    RETURNING id INTO drv_coll;
  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
    VALUES
      (soc_id, sk_plumb, current_date + 3, 't08_open_tok', 'open', now() + interval '2 days')
    RETURNING id INTO drv_open;

  PERFORM pg_catalog.set_config('t08.svc_act', svc_act::text, true);
  PERFORM pg_catalog.set_config('t08.svc_inact', svc_inact::text, true);
  PERFORM pg_catalog.set_config('t08.svc_carp', svc_carp::text, true);
  PERFORM pg_catalog.set_config('t08.flat_id', flat_id::text, true);
  PERFORM pg_catalog.set_config('t08.drv_coll', drv_coll::text, true);
  PERFORM pg_catalog.set_config('t08.drv_open', drv_open::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a    constant uuid := '94000000-0000-4000-8000-000000000001'::uuid;
  cust_pend constant uuid := '94000000-0000-4000-8000-000000000002'::uuid;
  worker_a  constant uuid := '95000000-0000-4000-8000-000000000001'::uuid;

  svc_act   constant uuid := current_setting('t08.svc_act')::uuid;
  svc_inact constant uuid := current_setting('t08.svc_inact')::uuid;
  svc_carp  constant uuid := current_setting('t08.svc_carp')::uuid;
  flat_id   constant uuid := current_setting('t08.flat_id')::uuid;
  drv_coll  constant uuid := current_setting('t08.drv_coll')::uuid;
  drv_open  constant uuid := current_setting('t08.drv_open')::uuid;

  j_direct  public.jobs%ROWTYPE;
  j_drive   public.jobs%ROWTYPE;
  cnt       int;
BEGIN
  -- 1. Unset actor -> 42501
  BEGIN
    PERFORM public.create_job(svc_act, 77.6408, 12.9716, '123 Indiranagar');
    RAISE EXCEPTION 'Expected 42501 for unset actor';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. Worker role -> 42501
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.create_job(svc_act, 77.6408, 12.9716, '123 Indiranagar');
    RAISE EXCEPTION 'Expected 42501 for worker booking';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Switch to Customer A
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  -- 3. Out-of-range coordinates -> P0001
  BEGIN
    PERFORM public.create_job(svc_act, 200.0, 12.9716, 'Bad Lng');
    RAISE EXCEPTION 'Expected P0001 for invalid lng';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  -- 4. Inactive service -> P0001 (service_inactive)
  BEGIN
    PERFORM public.create_job(svc_inact, 77.6408, 12.9716, '123 Indiranagar');
    RAISE EXCEPTION 'Expected P0001 for inactive service';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%service_inactive%' THEN
      RAISE EXCEPTION 'Expected service_inactive error, got %', SQLERRM;
    END IF;
  END;

  -- 5. Direct booking succeeds: status='open', base_price=525.00, box_code 12 chars, Wave 1 offer created, event logged
  SELECT * INTO j_direct
    FROM public.create_job(svc_act, 77.6408, 12.9716, '123 Indiranagar, Bengaluru');

  IF j_direct.status <> 'open' OR j_direct.base_price <> 525.00 OR length(j_direct.box_code) <> 12 OR j_direct.expires_at IS NULL THEN
    RAISE EXCEPTION 'Direct booking mismatch: status=%, price=%, box=%, exp=%',
      j_direct.status, j_direct.base_price, j_direct.box_code, j_direct.expires_at;
  END IF;

  SELECT count(*) INTO cnt FROM public.job_events WHERE job_id = j_direct.id AND from_status IS NULL AND to_status = 'open';
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected 1 initial open job_event, got %', cnt;
  END IF;

  -- Verify Wave 1 offer reached worker_a
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO cnt FROM public.worker_open_offers WHERE job_id = j_direct.id;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected 1 Wave 1 offer in worker_open_offers, got %', cnt;
  END IF;

  -- 6. Drive errors: non-collecting drive -> P0001; skill mismatch -> P0001; pending member -> 42501
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  BEGIN
    PERFORM public.create_job(svc_act, 77.64, 12.97, NULL, flat_id, drv_open);
    RAISE EXCEPTION 'Expected P0001 for non-collecting drive';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%drive_not_collecting%' THEN
      RAISE EXCEPTION 'Expected drive_not_collecting error, got %', SQLERRM;
    END IF;
  END;

  BEGIN
    PERFORM public.create_job(svc_carp, 77.64, 12.97, NULL, flat_id, drv_coll);
    RAISE EXCEPTION 'Expected P0001 for skill mismatch';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%drive_skill_mismatch%' THEN
      RAISE EXCEPTION 'Expected drive_skill_mismatch error, got %', SQLERRM;
    END IF;
  END;

  -- Pending member rejected with 42501
  PERFORM pg_catalog.set_config('app.user_id', cust_pend::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.create_job(svc_act, 77.64, 12.97, NULL, flat_id, drv_coll);
    RAISE EXCEPTION 'Expected 42501 for pending member';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 7. Approved member drive booking -> queued_for_drive, NULL expires_at
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO j_drive
    FROM public.create_job(svc_act, 77.64, 12.97, NULL, flat_id, drv_coll);

  IF j_drive.status <> 'queued_for_drive' OR j_drive.drive_id <> drv_coll OR j_drive.expires_at IS NOT NULL THEN
    RAISE EXCEPTION 'Drive booking mismatch: status=%, drive=%, exp=%',
      j_drive.status, j_drive.drive_id, j_drive.expires_at;
  END IF;

  RAISE NOTICE '=== T08 booking SQL tests: ALL PASSED ===';
END;
$$;

ROLLBACK;
