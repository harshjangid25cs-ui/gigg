-- ============================================================
-- T14: Warranty Hold Release & Claim SQL tests
-- Covers:
--   1. role/ownership checks (42501) on file_warranty_claim & release_warranty_hold
--   2. release_warranty_hold() before release_at -> 0 released
--   3. file_warranty_claim() photo regex + window + single-claim guards
--   4. release_warranty_hold() after claim exists -> 0 released (claim wins)
--   5. release_warranty_hold() when release_at <= now() & no claim ->
--      released_to_worker + settled_at + warranty_hold_release payout + closed + channel_closed_at
--   6. Idempotency: repeat release_warranty_hold() -> 0 released, still 1 payout;
--      late file_warranty_claim() -> hold_already_released (or warranty_window_expired)
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a    constant uuid := 'a1400000-0000-4000-8000-000000000001'::uuid;
  cust_b    constant uuid := 'a1400000-0000-4000-8000-000000000002'::uuid;
  worker_a  constant uuid := 'b1400000-0000-4000-8000-000000000001'::uuid;

  sk_id     uuid;
  svc_id    uuid;
  job_rel   uuid;
  pay_rel   uuid;
  job_clm   uuid;
  pay_clm   uuid;
  job_exp   uuid;
  pay_exp   uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,   'T14 Cust A',   '+916400000001'),
    (cust_b,   'T14 Cust B',   '+916400000002'),
    (worker_a, 'T14 Worker A', '+916400000003');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_a, 'verified', 'kyc_t14_wa', 4.90, 20, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now());

  INSERT INTO public.skills (name) VALUES ('plumber_t14') RETURNING id INTO sk_id;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (sk_id, 'Leak Sealing T14', 'standard', 120.00, 380.00, true)
  RETURNING id INTO svc_id;

  -- Job 1: due for release (release_at in past)
  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, service_id,
    status, service_address, location, base_price, after_photo_path,
    claimed_at, completed_at, warranty_expires_at
  ) VALUES (
    'T14-REL-001', cust_a, worker_a, svc_id,
    'paid_initial', '14 Release Ln', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
    500.00, 'jobs/00000000-0000-4000-8000-000000000001/after_photo/00000000-0000-4000-8000-000000000001.jpg',
    now() - interval '50 hours', now() - interval '49 hours', now() - interval '1 hour'
  ) RETURNING id INTO job_rel;

  INSERT INTO public.payments (
    job_id, attempt_number, total_amount,
    worker_initial_payout, warranty_hold_amount, platform_gross_fee, status
  ) VALUES (job_rel, 1, 500.00, 400.00, 40.00, 60.00, 'paid')
  RETURNING id INTO pay_rel;

  INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
  VALUES (job_rel, pay_rel, 40.00, 'held', now() - interval '1 hour');

  -- Job 2: active warranty window (release_at in future)
  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, service_id,
    status, service_address, location, base_price, after_photo_path,
    claimed_at, completed_at, warranty_expires_at
  ) VALUES (
    'T14-CLM-001', cust_a, worker_a, svc_id,
    'paid_initial', '14 Claim Ln', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
    500.00, 'jobs/00000000-0000-4000-8000-000000000002/after_photo/00000000-0000-4000-8000-000000000002.jpg',
    now() - interval '3 hours', now() - interval '2 hours', now() + interval '46 hours'
  ) RETURNING id INTO job_clm;

  INSERT INTO public.payments (
    job_id, attempt_number, total_amount,
    worker_initial_payout, warranty_hold_amount, platform_gross_fee, status
  ) VALUES (job_clm, 1, 500.00, 400.00, 40.00, 60.00, 'paid')
  RETURNING id INTO pay_clm;

  INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
  VALUES (job_clm, pay_clm, 40.00, 'held', now() + interval '46 hours');

  -- Job 3: past release_at but not released yet (late claim must fail with warranty_window_expired)
  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, service_id,
    status, service_address, location, base_price, after_photo_path,
    claimed_at, completed_at, warranty_expires_at
  ) VALUES (
    'T14-EXP-001', cust_a, worker_a, svc_id,
    'paid_initial', '14 Expired Ln', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
    500.00, 'jobs/00000000-0000-4000-8000-000000000003/after_photo/00000000-0000-4000-8000-000000000003.jpg',
    now() - interval '50 hours', now() - interval '49 hours', now() - interval '30 minutes'
  ) RETURNING id INTO job_exp;

  INSERT INTO public.payments (
    job_id, attempt_number, total_amount,
    worker_initial_payout, warranty_hold_amount, platform_gross_fee, status
  ) VALUES (job_exp, 1, 500.00, 400.00, 40.00, 60.00, 'paid')
  RETURNING id INTO pay_exp;

  INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
  VALUES (job_exp, pay_exp, 40.00, 'held', now() - interval '30 minutes');

  PERFORM pg_catalog.set_config('t14.job_rel', job_rel::text, true);
  PERFORM pg_catalog.set_config('t14.pay_rel', pay_rel::text, true);
  PERFORM pg_catalog.set_config('t14.job_clm', job_clm::text, true);
  PERFORM pg_catalog.set_config('t14.job_exp', job_exp::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a    constant uuid := 'a1400000-0000-4000-8000-000000000001'::uuid;
  cust_b    constant uuid := 'a1400000-0000-4000-8000-000000000002'::uuid;
  worker_a  constant uuid := 'b1400000-0000-4000-8000-000000000001'::uuid;
  job_rel   constant uuid := current_setting('t14.job_rel')::uuid;
  pay_rel   constant uuid := current_setting('t14.pay_rel')::uuid;
  job_clm   constant uuid := current_setting('t14.job_clm')::uuid;
  job_exp   constant uuid := current_setting('t14.job_exp')::uuid;

  rel_res   record;
  claim_id  uuid;
  j_row     public.jobs%ROWTYPE;
  h_row     public.warranty_holds%ROWTYPE;
  p_cnt     int;
  bad_key   text;
  valid_key text;
BEGIN
  -- 1. Access control checks (42501)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.file_warranty_claim(job_clm, 'Worker cannot file claim', NULL);
    RAISE EXCEPTION 'Expected 42501 for worker calling file_warranty_claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM public.release_warranty_hold(job_rel);
    RAISE EXCEPTION 'Expected 42501 for worker calling release_warranty_hold';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.file_warranty_claim(job_clm, 'Wrong customer', NULL);
    RAISE EXCEPTION 'Expected 42501 for cust_b calling file_warranty_claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. Photo regex guard & late-window claim rejection
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  bad_key := 'jobs/' || job_clm::text || '/after_photo/00000000-0000-4000-8000-000000000014.jpg';
  BEGIN
    PERFORM public.file_warranty_claim(job_clm, 'Wrong purpose photo', bad_key);
    RAISE EXCEPTION 'Expected validation_failed for non-claim_photo key';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'validation_failed%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.file_warranty_claim(job_exp, 'Too late claim', NULL);
    RAISE EXCEPTION 'Expected warranty_window_expired for expired hold';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'warranty_window_expired%' THEN RAISE; END IF;
  END;

  -- 3. Valid claim within 48h window -> warranty_claim_under_review; repeat rejected
  valid_key := 'jobs/' || job_clm::text || '/claim_photo/00000000-0000-4000-8000-000000000014.jpg';
  claim_id := public.file_warranty_claim(job_clm, 'Valve still dripping slowly', valid_key);
  IF claim_id IS NULL THEN
    RAISE EXCEPTION 'Expected non-null claim_id';
  END IF;

  SELECT * INTO j_row FROM public.jobs WHERE id = job_clm;
  IF j_row.status <> 'warranty_claim_under_review' OR j_row.channel_closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Expected warranty_claim_under_review and open channel, got %', j_row.status;
  END IF;

  BEGIN
    PERFORM public.file_warranty_claim(job_clm, 'Second duplicate claim', NULL);
    RAISE EXCEPTION 'Expected claim_already_exists';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'claim_already_exists%' THEN RAISE; END IF;
  END;

  -- 4. System hold release: before release_at on job_clm -> 0; on job_rel -> 1 released
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  SELECT * INTO rel_res FROM public.release_warranty_hold(job_clm);
  IF rel_res.released_count <> 0 THEN
    RAISE EXCEPTION 'Expected 0 released on claimed job_clm, got %', rel_res.released_count;
  END IF;

  SELECT * INTO rel_res FROM public.release_warranty_hold(job_rel);
  IF rel_res.released_count <> 1 OR NOT (job_rel = ANY (rel_res.released_job_ids)) THEN
    RAISE EXCEPTION 'Expected 1 released on job_rel, got %', rel_res.released_count;
  END IF;

  -- Repeat release_warranty_hold() changes nothing (idempotent)
  SELECT * INTO rel_res FROM public.release_warranty_hold(job_rel);
  IF rel_res.released_count <> 0 THEN
    RAISE EXCEPTION 'Expected 0 on repeat release_warranty_hold, got %', rel_res.released_count;
  END IF;

  -- Verify job_rel -> closed, channel_closed_at set, hold -> released_to_worker + settled_at set, and 1 payout queued
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  SELECT * INTO j_row FROM public.jobs WHERE id = job_rel;
  IF j_row.status <> 'closed' OR j_row.channel_closed_at IS NULL THEN
    RAISE EXCEPTION 'Expected closed + channel_closed_at on job_rel, got status=% closed_at=%',
      j_row.status, j_row.channel_closed_at;
  END IF;

  SELECT * INTO h_row FROM public.warranty_holds WHERE job_id = job_rel;
  IF h_row.status <> 'released_to_worker' OR h_row.settled_at IS NULL THEN
    RAISE EXCEPTION 'Expected released_to_worker + settled_at on warranty_holds, got status=% settled=%',
      h_row.status, h_row.settled_at;
  END IF;

  SELECT COUNT(*)::int INTO p_cnt
    FROM public.payouts p
   WHERE p.job_id = job_rel
     AND p.payout_type = 'warranty_hold_release'
     AND p.idempotency_key = (pay_rel::text || ':warranty_hold_release')
     AND p.amount = 40.00;
  IF p_cnt <> 1 THEN
    RAISE EXCEPTION 'Expected strictly 1 warranty_hold_release payout row, got %', p_cnt;
  END IF;

  -- Late customer claim on already-released job_rel fails with hold_already_released
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.file_warranty_claim(job_rel, 'Late claim after hold released', NULL);
    RAISE EXCEPTION 'Expected hold_already_released on job_rel';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'hold_already_released%' THEN RAISE; END IF;
  END;
END;
$$;

ROLLBACK;
