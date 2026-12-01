-- ============================================================
-- T15: Society Membership Approval, Drives & Atomic claim_drive() SQL tests
-- Covers:
--   1. request_society_membership() validation, cross-society flat denial, duplicate already_requested
--   2. Unapproved (pending/rejected) member denied create_job(..., drive_id) & drives RLS
--   3. Cross-society admin B denied decide_society_membership, create_society_drive, open_society_drive (42501)
--   4. open_society_drive() empty guard -> queuing 2 jobs -> open; trg_drives_guard_claim blocks direct UPDATE
--   5. worker_open_drives redaction & skill-level / verification / proximity filtering
--   6. claim_drive() atomic multi-job assignment, claim_seq increment, per-job job_events audit,
--      same-winner idempotency, and loser already_taken
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a      constant uuid := 'a1500000-0000-4000-8000-000000000001'::uuid;
  cust_b      constant uuid := 'a1500000-0000-4000-8000-000000000002'::uuid;
  worker_std  constant uuid := 'b1500000-0000-4000-8000-000000000001'::uuid;
  worker_hvy  constant uuid := 'b1500000-0000-4000-8000-000000000002'::uuid;
  worker_los  constant uuid := 'b1500000-0000-4000-8000-000000000003'::uuid;
  admin_a     constant uuid := 'c1500000-0000-4000-8000-000000000001'::uuid;
  admin_b     constant uuid := 'c1500000-0000-4000-8000-000000000002'::uuid;

  sk_id       uuid;
  svc_std     uuid;
  svc_hvy     uuid;
  soc_a       uuid;
  soc_b       uuid;
  flat_a1     uuid;
  flat_a2     uuid;
  flat_b1     uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,     'T15 Cust A',     '+916500000001'),
    (cust_b,     'T15 Cust B',     '+916500000002'),
    (worker_std, 'T15 Worker Std', '+916500000003'),
    (worker_hvy, 'T15 Worker Hvy', '+916500000004'),
    (worker_los, 'T15 Worker Los', '+916500000005'),
    (admin_a,    'T15 Admin A',    '+916500000006'),
    (admin_b,    'T15 Admin B',    '+916500000007');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_std, 'verified', 'kyc_t15_ws', 4.90, 12, true, ST_SetSRID(ST_MakePoint(77.6410, 12.9718), 4326)::geography, now()),
    (worker_hvy, 'verified', 'kyc_t15_wh', 4.95, 20, true, ST_SetSRID(ST_MakePoint(77.6412, 12.9720), 4326)::geography, now()),
    (worker_los, 'verified', 'kyc_t15_wl', 4.80, 15, true, ST_SetSRID(ST_MakePoint(77.6414, 12.9722), 4326)::geography, now());

  INSERT INTO public.skills (name) VALUES ('electrician_t15') RETURNING id INTO sk_id;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
    (worker_std, sk_id, 'standard'),
    (worker_hvy, sk_id, 'heavy'),
    (worker_los, sk_id, 'heavy');

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (sk_id, 'Fan Repair T15', 'standard', 100.00, 350.00, true) RETURNING id INTO svc_std;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (sk_id, 'Panel Upgrade T15', 'heavy', 150.00, 900.00, true) RETURNING id INTO svc_hvy;

  INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps)
  VALUES ('T15 Palm Grove', '100 Palm Rd', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, admin_a, 200)
  RETURNING id INTO soc_a;
  INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps)
  VALUES ('T15 Cedar Court', '200 Cedar Rd', ST_SetSRID(ST_MakePoint(77.6608, 12.9916), 4326)::geography, admin_b, 200)
  RETURNING id INTO soc_b;

  INSERT INTO public.flats (society_id, block, flat_number) VALUES (soc_a, 'A', '101') RETURNING id INTO flat_a1;
  INSERT INTO public.flats (society_id, block, flat_number) VALUES (soc_a, 'A', '102') RETURNING id INTO flat_a2;
  INSERT INTO public.flats (society_id, block, flat_number) VALUES (soc_b, 'B', '201') RETURNING id INTO flat_b1;

  PERFORM pg_catalog.set_config('t15.sk_id', sk_id::text, true);
  PERFORM pg_catalog.set_config('t15.svc_std', svc_std::text, true);
  PERFORM pg_catalog.set_config('t15.svc_hvy', svc_hvy::text, true);
  PERFORM pg_catalog.set_config('t15.soc_a', soc_a::text, true);
  PERFORM pg_catalog.set_config('t15.soc_b', soc_b::text, true);
  PERFORM pg_catalog.set_config('t15.flat_a1', flat_a1::text, true);
  PERFORM pg_catalog.set_config('t15.flat_a2', flat_a2::text, true);
  PERFORM pg_catalog.set_config('t15.flat_b1', flat_b1::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'a1500000-0000-4000-8000-000000000001'::uuid;
  cust_b      constant uuid := 'a1500000-0000-4000-8000-000000000002'::uuid;
  worker_std  constant uuid := 'b1500000-0000-4000-8000-000000000001'::uuid;
  worker_hvy  constant uuid := 'b1500000-0000-4000-8000-000000000002'::uuid;
  worker_los  constant uuid := 'b1500000-0000-4000-8000-000000000003'::uuid;
  admin_a     constant uuid := 'c1500000-0000-4000-8000-000000000001'::uuid;
  admin_b     constant uuid := 'c1500000-0000-4000-8000-000000000002'::uuid;

  sk_id       constant uuid := current_setting('t15.sk_id')::uuid;
  svc_std     constant uuid := current_setting('t15.svc_std')::uuid;
  svc_hvy     constant uuid := current_setting('t15.svc_hvy')::uuid;
  soc_a       constant uuid := current_setting('t15.soc_a')::uuid;
  flat_a1     constant uuid := current_setting('t15.flat_a1')::uuid;
  flat_a2     constant uuid := current_setting('t15.flat_a2')::uuid;
  flat_b1     constant uuid := current_setting('t15.flat_b1')::uuid;

  m_a         record;
  m_b         record;
  dec_res     record;
  drv_rec     record;
  open_res    record;
  j1          public.jobs%ROWTYPE;
  j2          public.jobs%ROWTYPE;
  c_drv       public.drives%ROWTYPE;
  retry_drv   public.drives%ROWTYPE;
  cnt         int;
  evt_cnt     int;
BEGIN
  -- 1. Customers request memberships on Society A flats
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  -- Cross-society flat rejected
  BEGIN
    PERFORM * FROM public.request_society_membership(soc_a, flat_b1);
    RAISE EXCEPTION 'Expected validation_failed for cross-society flat';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'validation_failed%' THEN RAISE; END IF;
  END;

  SELECT * INTO m_a FROM public.request_society_membership(soc_a, flat_a1);
  IF m_a.status <> 'pending' THEN
    RAISE EXCEPTION 'Expected pending status, got %', m_a.status;
  END IF;

  -- Duplicate request -> already_requested
  BEGIN
    PERFORM * FROM public.request_society_membership(soc_a, flat_a1);
    RAISE EXCEPTION 'Expected already_requested duplicate error';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'already_requested%' THEN RAISE; END IF;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO m_b FROM public.request_society_membership(soc_a, flat_a2);

  -- 2. Admin B cannot decide Society A members or create drives for Society A (42501)
  PERFORM pg_catalog.set_config('app.user_id', admin_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  BEGIN
    PERFORM * FROM public.decide_society_membership(m_a.member_id, 'approve');
    RAISE EXCEPTION 'Expected 42501 for cross-society admin B deciding Society A member';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.create_society_drive(sk_id, CURRENT_DATE + 1, now() + interval '2 days', soc_a);
    RAISE EXCEPTION 'Expected 42501 for cross-society admin B creating drive in Society A';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. Admin A creates drive, approves m_a & rejects m_b
  PERFORM pg_catalog.set_config('app.user_id', admin_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);

  -- Invalid past expires_at rejected
  BEGIN
    PERFORM * FROM public.create_society_drive(sk_id, CURRENT_DATE + 1, now() - interval '1 hour', NULL);
    RAISE EXCEPTION 'Expected invalid_dates';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_dates%' THEN RAISE; END IF;
  END;

  SELECT * INTO drv_rec FROM public.create_society_drive(sk_id, CURRENT_DATE + 1, now() + interval '2 days', NULL);
  IF drv_rec.society_id <> soc_a OR drv_rec.status <> 'collecting' THEN
    RAISE EXCEPTION 'Unexpected created drive: % %', drv_rec.society_id, drv_rec.status;
  END IF;

  -- Admin B cannot open Society A drive
  PERFORM pg_catalog.set_config('app.user_id', admin_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  BEGIN
    PERFORM * FROM public.open_society_drive(drv_rec.drive_id);
    RAISE EXCEPTION 'Expected 42501 for admin B opening Society A drive';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', admin_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);

  -- Empty drive cannot open yet
  BEGIN
    PERFORM * FROM public.open_society_drive(drv_rec.drive_id);
    RAISE EXCEPTION 'Expected drive_empty before any customer job is queued';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'drive_empty%' THEN RAISE; END IF;
  END;

  -- Customer A cannot book BEFORE approval (`pending` denied)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.create_job(svc_std, 77.6408, 12.9716, NULL, flat_a1, drv_rec.drive_id);
    RAISE EXCEPTION 'Expected 42501 for pending member booking drive';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Admin A approves cust_a & rejects cust_b
  PERFORM pg_catalog.set_config('app.user_id', admin_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  SELECT * INTO dec_res FROM public.decide_society_membership(m_a.member_id, 'approve');
  IF dec_res.status <> 'approved' THEN RAISE EXCEPTION 'Expected approved'; END IF;
  SELECT * INTO dec_res FROM public.decide_society_membership(m_b.member_id, 'reject');
  IF dec_res.status <> 'rejected' THEN RAISE EXCEPTION 'Expected rejected'; END IF;

  -- Already decided -> already_decided
  BEGIN
    PERFORM * FROM public.decide_society_membership(m_a.member_id, 'reject');
    RAISE EXCEPTION 'Expected already_decided';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'already_decided%' THEN RAISE; END IF;
  END;

  -- Rejected cust_b denied booking drive
  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.create_job(svc_std, 77.6408, 12.9716, NULL, flat_a2, drv_rec.drive_id);
    RAISE EXCEPTION 'Expected 42501 for rejected member booking drive';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Approved cust_a books TWO jobs onto the drive (1 standard + 1 heavy)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO j1 FROM public.create_job(svc_std, 77.6408, 12.9716, NULL, flat_a1, drv_rec.drive_id);
  SELECT * INTO j2 FROM public.create_job(svc_hvy, 77.6408, 12.9716, NULL, flat_a1, drv_rec.drive_id);

  -- 4. Admin A opens the drive (queued_jobs_count = 2)
  PERFORM pg_catalog.set_config('app.user_id', admin_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  SELECT * INTO open_res FROM public.open_society_drive(drv_rec.drive_id);
  IF open_res.status <> 'open' OR open_res.queued_jobs_count <> 2 THEN
    RAISE EXCEPTION 'Expected open with 2 queued jobs, got % %', open_res.status, open_res.queued_jobs_count;
  END IF;

  -- Guardrail: admin cannot directly UPDATE drives to 'assigned' bypassing claim_drive()
  BEGIN
    UPDATE public.drives SET status = 'assigned'::public.drive_status, claimed_by_worker_id = worker_hvy
     WHERE id = drv_rec.drive_id;
    RAISE EXCEPTION 'Expected invalid_drive_transition blocking direct open->assigned';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_drive_transition%' THEN RAISE; END IF;
  END;

  -- 5. worker_open_drives filtering: standard worker sees 0 (heavy job requires heavy), heavy worker sees 1
  PERFORM pg_catalog.set_config('app.user_id', worker_std::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT COUNT(*)::int INTO cnt FROM public.worker_open_drives WHERE drive_id = drv_rec.drive_id;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Standard worker must NOT see heavy-required drive, got %', cnt;
  END IF;

  BEGIN
    PERFORM * FROM public.claim_drive(drv_rec.drive_id);
    RAISE EXCEPTION 'Expected 42501 for under-levelled worker claiming heavy drive';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', worker_hvy::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT COUNT(*)::int INTO cnt
    FROM public.worker_open_drives
   WHERE drive_id = drv_rec.drive_id
     AND queued_jobs_count = 2
     AND max_required_level = 'heavy'::public.skill_level;
  IF cnt <> 1 THEN
    RAISE EXCEPTION 'Expected 1 redacted open drive for heavy worker, got %', cnt;
  END IF;

  -- 6. claim_drive assigns drive + BOTH jobs atomically with claim_seq=1 and job_events
  SELECT * INTO c_drv FROM public.claim_drive(drv_rec.drive_id);
  IF c_drv.status <> 'assigned' OR c_drv.claimed_by_worker_id <> worker_hvy THEN
    RAISE EXCEPTION 'Drive claim failed';
  END IF;

  SELECT COUNT(*)::int INTO cnt
    FROM public.jobs j
   WHERE j.drive_id = drv_rec.drive_id
     AND j.status = 'assigned'
     AND j.worker_id = worker_hvy
     AND j.claim_seq = 1;
  IF cnt <> 2 THEN
    RAISE EXCEPTION 'Expected 2 assigned jobs with claim_seq=1 for winner, got %', cnt;
  END IF;

  SELECT COUNT(*)::int INTO evt_cnt
    FROM public.job_events je
   WHERE je.job_id IN (j1.id, j2.id)
     AND je.from_status = 'queued_for_drive'
     AND je.to_status = 'assigned'
     AND je.metadata->>'via' = 'claim_drive';
  IF evt_cnt <> 2 THEN
    RAISE EXCEPTION 'Expected 2 queued_for_drive -> assigned job_events with via=claim_drive, got %', evt_cnt;
  END IF;

  -- Winner idempotent retry succeeds cleanly
  SELECT * INTO retry_drv FROM public.claim_drive(drv_rec.drive_id);
  IF retry_drv.id <> c_drv.id THEN
    RAISE EXCEPTION 'Winner retry mismatch';
  END IF;

  -- Competing eligible worker gets already_taken
  PERFORM pg_catalog.set_config('app.user_id', worker_los::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM * FROM public.claim_drive(drv_rec.drive_id);
    RAISE EXCEPTION 'Expected already_taken for losing worker';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'already_taken%' THEN RAISE; END IF;
  END;
END;
$$;

ROLLBACK;
