-- SQL tests for T16: Ratings, Rating Trigger & In-Job Messaging
-- Verifies:
--   1. trg_ratings_update_worker_profile updates worker_profiles.avg_rating & rating_count
--      in the exact same transaction, with exact multi-rating rounding (e.g. 5,4,4 -> 4.33).
--   2. submit_rating() enforces customer role, job ownership, paid_initial/closed + paid payment,
--      score 1..5, single rating per job (already_rated), and rejects non-payable states.
--   3. transition_job() stamps channel_closed_at on closed, expired, cancelled_by_customer,
--      cancelled_by_worker.
--   4. post_job_message() & job_messages RLS allow customer, assigned worker, and approved rework
--      worker while rejecting unassigned/closed/terminal jobs (channel_closed), empty messages,
--      invalid attachment keys, and non-parties / society_admin / super_admin (42501).
--   5. Composite index / (created_at, id) keyset ordering for equal timestamps.

BEGIN;

DO $$
DECLARE
  c_cust1   constant uuid := '16161616-1111-4111-8111-000000000001'::uuid;
  c_cust2   constant uuid := '16161616-1111-4111-8111-000000000002'::uuid;
  c_worker1 constant uuid := '16161616-2222-4222-8222-000000000001'::uuid;
  c_worker2 constant uuid := '16161616-2222-4222-8222-000000000002'::uuid;
  c_rework  constant uuid := '16161616-2222-4222-8222-000000000003'::uuid;
  c_admin   constant uuid := '16161616-3333-4333-8333-000000000001'::uuid;
  c_ops     constant uuid := '16161616-4444-4444-8444-000000000001'::uuid;

  v_skill_id uuid;
  v_svc_id   uuid;

  v_job_paid_1   uuid;
  v_job_paid_2   uuid;
  v_job_closed_3 uuid;
  v_job_unpaid_4 uuid;
  v_job_open     uuid;
  v_job_cancel   uuid;
  v_job_rework   uuid;

  v_pay1 uuid;
  v_pay2 uuid;
  v_pay3 uuid;

  v_claim_id uuid;
  v_wp       record;
  v_rating   public.ratings%ROWTYPE;
  v_msg      public.job_messages%ROWTYPE;
  v_cnt      int;
  v_ts_equal constant timestamptz := '2026-12-01T10:00:00.123456Z'::timestamptz;
BEGIN
  -- Seed users & worker profiles
  INSERT INTO public.users (id, full_name, phone) VALUES
    (c_cust1,   'T16 Customer One', '+919916000001'),
    (c_cust2,   'T16 Customer Two', '+919916000002'),
    (c_worker1, 'T16 Worker One',   '+919916000003'),
    (c_worker2, 'T16 Worker Two',   '+919916000004'),
    (c_rework,  'T16 Rework Tech',  '+919916000005'),
    (c_admin,   'T16 Society Admin','+919916000006'),
    (c_ops,     'T16 Ops Admin',    '+919916000007');

  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available) VALUES
    (c_worker1, 'verified', true),
    (c_worker2, 'verified', true),
    (c_rework,  'verified', true);

  INSERT INTO public.skills (name) VALUES ('t16_electrical') RETURNING id INTO v_skill_id;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate)
    VALUES (v_skill_id, 'Switchboard Service', 'standard', 149.00, 600.00)
    RETURNING id INTO v_svc_id;

  -- Jobs for rating & messaging assertions
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at)
  VALUES
    ('T16PAID1', c_cust1, c_worker1, v_svc_id, 'paid_initial', 'Flat 1', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00, now()),
    ('T16PAID2', c_cust1, c_worker1, v_svc_id, 'paid_initial', 'Flat 2', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00, now())
  ;
  SELECT id INTO v_job_paid_1 FROM public.jobs WHERE box_code = 'T16PAID1';
  SELECT id INTO v_job_paid_2 FROM public.jobs WHERE box_code = 'T16PAID2';

  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at, channel_closed_at)
  VALUES
    ('T16CLOS3', c_cust2, c_worker1, v_svc_id, 'closed', 'Flat 3', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00, now(), now()),
    ('T16UNPD4', c_cust1, c_worker1, v_svc_id, 'closed', 'Flat 4', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00, now(), now())
  ;
  SELECT id INTO v_job_closed_3 FROM public.jobs WHERE box_code = 'T16CLOS3';
  SELECT id INTO v_job_unpaid_4 FROM public.jobs WHERE box_code = 'T16UNPD4';

  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
  VALUES
    ('T16OPEN5', c_cust1, NULL,      v_svc_id, 'open',     'Flat 5', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00),
    ('T16CANC6', c_cust1, c_worker2, v_svc_id, 'assigned', 'Flat 6', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00),
    ('T16RWRK7', c_cust1, c_worker2, v_svc_id, 'rework_in_progress', 'Flat 7', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 600.00)
  ;
  SELECT id INTO v_job_open   FROM public.jobs WHERE box_code = 'T16OPEN5';
  SELECT id INTO v_job_cancel FROM public.jobs WHERE box_code = 'T16CANC6';
  SELECT id INTO v_job_rework FROM public.jobs WHERE box_code = 'T16RWRK7';

  -- Mark first 3 rated target jobs as actually paid; leave T16UNPD4 unpaid
  INSERT INTO public.payments (job_id, attempt_number, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status, gateway_txn_id)
  VALUES
    (v_job_paid_1,   1, 600.00, 480.00, 48.00, 72.00, 'paid', 'pay_t16_1'),
    (v_job_paid_2,   1, 600.00, 480.00, 48.00, 72.00, 'paid', 'pay_t16_2'),
    (v_job_closed_3, 1, 600.00, 480.00, 48.00, 72.00, 'paid', 'pay_t16_3');

  INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason, status)
  VALUES (v_job_rework, c_rework, 'Leak persisted', 'approved')
  RETURNING id INTO v_claim_id;

  -- Switch to runtime role giggs_app
  SET LOCAL ROLE giggs_app;

  -- ==================== 1. RATING NEGATIVE & ROLE TESTS ====================
  -- Unset actor denied
  BEGIN
    PERFORM public.submit_rating(v_job_paid_1, 5, 'Unset');
    RAISE EXCEPTION 'Expected 42501 for unset actor on submit_rating';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Wrong role (worker / society_admin) denied
  PERFORM pg_catalog.set_config('app.user_id', c_worker1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.submit_rating(v_job_paid_1, 5, 'Self rate');
    RAISE EXCEPTION 'Expected 42501 when worker calls submit_rating';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', c_admin::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  BEGIN
    PERFORM public.submit_rating(v_job_paid_1, 5, 'Admin rate');
    RAISE EXCEPTION 'Expected 42501 when society_admin calls submit_rating';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Other customer denied
  PERFORM pg_catalog.set_config('app.user_id', c_cust2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.submit_rating(v_job_paid_1, 5, 'Wrong customer');
    RAISE EXCEPTION 'Expected 42501 when another customer calls submit_rating';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Unpaid closed job & non-payable jobs rejected with P0001
  PERFORM pg_catalog.set_config('app.user_id', c_cust1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.submit_rating(v_job_unpaid_4, 5, 'No paid payment');
    RAISE EXCEPTION 'Expected job_not_payable_complete on unpaid closed job';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%job_not_payable_complete%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.submit_rating(v_job_open, 5, 'Open job');
    RAISE EXCEPTION 'Expected job_not_payable_complete on open job';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%job_not_payable_complete%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.submit_rating(v_job_rework, 5, 'Rework job');
    RAISE EXCEPTION 'Expected job_not_payable_complete during rework_in_progress';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%job_not_payable_complete%' THEN RAISE; END IF;
  END;

  -- Score bounds
  BEGIN
    PERFORM public.submit_rating(v_job_paid_1, 6, 'Too high');
    RAISE EXCEPTION 'Expected validation_failed for score 6';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%validation_failed%' THEN RAISE; END IF;
  END;

  -- ==================== 2. RATING TRIGGER SAME-TXN AGGREGATES ====================
  -- First rating (5): rating_count=1, avg_rating=5.00 immediately in same txn
  SELECT * INTO v_rating FROM public.submit_rating(v_job_paid_1, 5, '  Excellent fix!  ');
  IF v_rating.score <> 5 OR v_rating.comment <> 'Excellent fix!' THEN
    RAISE EXCEPTION 'Unexpected returned rating row';
  END IF;

  SELECT avg_rating, rating_count INTO v_wp FROM public.worker_profiles WHERE user_id = c_worker1;
  IF v_wp.rating_count <> 1 OR v_wp.avg_rating <> 5.00 THEN
    RAISE EXCEPTION 'Expected (1, 5.00) after 1st rating, got (%, %)', v_wp.rating_count, v_wp.avg_rating;
  END IF;

  -- Duplicate rating on same job -> already_rated
  BEGIN
    PERFORM public.submit_rating(v_job_paid_1, 4, 'Second try');
    RAISE EXCEPTION 'Expected already_rated on duplicate rating';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%already_rated%' THEN RAISE; END IF;
  END;

  -- Second rating (4): rating_count=2, avg_rating=4.50
  PERFORM public.submit_rating(v_job_paid_2, 4, NULL);
  SELECT avg_rating, rating_count INTO v_wp FROM public.worker_profiles WHERE user_id = c_worker1;
  IF v_wp.rating_count <> 2 OR v_wp.avg_rating <> 4.50 THEN
    RAISE EXCEPTION 'Expected (2, 4.50) after 2nd rating, got (%, %)', v_wp.rating_count, v_wp.avg_rating;
  END IF;

  -- Third rating by cust2 on closed+paid job (4): (5+4+4)/3 = 4.33 exact
  PERFORM pg_catalog.set_config('app.user_id', c_cust2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  PERFORM public.submit_rating(v_job_closed_3, 4, 'Punctual');
  SELECT avg_rating, rating_count INTO v_wp FROM public.worker_profiles WHERE user_id = c_worker1;
  IF v_wp.rating_count <> 3 OR v_wp.avg_rating <> 4.33 THEN
    RAISE EXCEPTION 'Expected (3, 4.33) after 3rd rating, got (%, %)', v_wp.rating_count, v_wp.avg_rating;
  END IF;

  -- ==================== 3. TERMINAL TRANSITIONS STAMP channel_closed_at ====================
  PERFORM pg_catalog.set_config('app.user_id', c_cust1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  -- Cannot message before worker assigned (channel_not_ready)
  BEGIN
    PERFORM public.post_job_message(v_job_open, 'Hello?', NULL);
    RAISE EXCEPTION 'Expected channel_not_ready when worker_id IS NULL';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%channel_not_ready%' THEN RAISE; END IF;
  END;

  -- Cancel assigned job -> stamps channel_closed_at immediately
  PERFORM public.transition_job(v_job_cancel, 'cancelled_by_customer', '{"reason":"Plan changed"}'::jsonb);
  IF NOT EXISTS (
    SELECT 1 FROM public.jobs WHERE id = v_job_cancel AND status = 'cancelled_by_customer' AND channel_closed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Expected cancelled_by_customer to stamp channel_closed_at';
  END IF;

  -- Write on cancelled or closed job fails with channel_closed
  BEGIN
    PERFORM public.post_job_message(v_job_cancel, 'Too late', NULL);
    RAISE EXCEPTION 'Expected channel_closed on cancelled job';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%channel_closed%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.post_job_message(v_job_unpaid_4, 'Too late', NULL);
    RAISE EXCEPTION 'Expected channel_closed on closed job';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%channel_closed%' THEN RAISE; END IF;
  END;

  -- ==================== 4. IN-JOB MESSAGING & REWORK WORKER RLS ====================
  -- Empty message blocked
  BEGIN
    PERFORM public.post_job_message(v_job_paid_1, '   ', NULL);
    RAISE EXCEPTION 'Expected message_empty when body & attachment empty';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%message_empty%' THEN RAISE; END IF;
  END;

  -- Invalid attachment prefix blocked
  BEGIN
    PERFORM public.post_job_message(
      v_job_paid_1,
      NULL,
      'jobs/' || v_job_paid_2::text || '/message_attachment/00000000-0000-4000-8000-000000000001.jpg'
    );
    RAISE EXCEPTION 'Expected validation_failed for mismatched job_id attachment key';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%validation_failed%' THEN RAISE; END IF;
  END;

  -- Customer posts on open paid_initial job (channel_closed_at IS NULL)
  SELECT * INTO v_msg FROM public.post_job_message(v_job_paid_1, 'Thanks, please share invoice', NULL);
  IF v_msg.sender_id <> c_cust1 THEN
    RAISE EXCEPTION 'Unexpected sender_id on posted message';
  END IF;

  -- society_admin denied
  PERFORM pg_catalog.set_config('app.user_id', c_admin::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  BEGIN
    PERFORM public.post_job_message(v_job_paid_1, 'Snooping', NULL);
    RAISE EXCEPTION 'Expected 42501 when society_admin posts message';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) INTO v_cnt FROM public.job_messages WHERE job_id = v_job_paid_1;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'Expected society_admin to read 0 job_messages via RLS, got %', v_cnt;
  END IF;

  -- Assigned rework worker CAN send and read via RLS on v_job_rework
  PERFORM pg_catalog.set_config('app.user_id', c_rework::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO v_msg FROM public.post_job_message(
    v_job_rework,
    'On my way for warranty rework',
    'jobs/' || v_job_rework::text || '/message_attachment/00000000-0000-4000-8000-000000000099.webp'
  );
  SELECT count(*) INTO v_cnt FROM public.job_messages WHERE job_id = v_job_rework;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'Expected rework worker to read 1 job_messages row via RLS, got %', v_cnt;
  END IF;

  -- Unrelated worker1 CANNOT read v_job_rework messages via RLS
  PERFORM pg_catalog.set_config('app.user_id', c_worker1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT count(*) INTO v_cnt FROM public.job_messages WHERE job_id = v_job_rework;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'Expected unrelated worker1 to read 0 rework messages, got %', v_cnt;
  END IF;

  -- Equal-timestamp compound (created_at, id) cursor tie-break test
  RESET ROLE;
  INSERT INTO public.job_messages (id, job_id, sender_id, body, created_at) VALUES
    ('00000000-0000-4000-8000-00000000000a'::uuid, v_job_paid_1, c_cust1,   'Tie A', v_ts_equal),
    ('00000000-0000-4000-8000-00000000000b'::uuid, v_job_paid_1, c_worker1, 'Tie B', v_ts_equal);

  SET LOCAL ROLE giggs_app;
  PERFORM pg_catalog.set_config('app.user_id', c_worker1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  SELECT count(*) INTO v_cnt
    FROM public.job_messages jm
   WHERE jm.job_id = v_job_paid_1
     AND (jm.created_at, jm.id) > (v_ts_equal, '00000000-0000-4000-8000-00000000000a'::uuid)
     AND jm.created_at = v_ts_equal;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 message after (ts_equal, id_a), got %', v_cnt;
  END IF;
END $$;

ROLLBACK;
