-- DB test 023: Rework worker RLS visibility, private settlement helper isolation & claim/payout UPI guards
BEGIN;

DO $$
DECLARE
  v_admin_id     uuid;
  v_cust_id      uuid;
  v_worker1_id   uuid;
  v_worker2_id   uuid;
  v_other_w_id   uuid;
  v_skill_id     uuid;
  v_svc_id       uuid;
  v_job_id       uuid;
  v_pay_id       uuid;
  v_claim_id     uuid;
  v_row_count    int;
  v_claimed_json jsonb;
BEGIN
  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829023001', 'Harden Admin', 'super_admin', now())
  RETURNING id INTO v_admin_id;

  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829023002', 'Harden Customer', 'customer', now())
  RETURNING id INTO v_cust_id;

  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829023003', 'Original Worker', 'worker', now())
  RETURNING id INTO v_worker1_id;

  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829023004', 'Rework Worker', 'worker', now())
  RETURNING id INTO v_worker2_id;

  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829023005', 'Unrelated Worker', 'worker', now())
  RETURNING id INTO v_other_w_id;

  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
  VALUES
    (v_worker1_id, 'verified', true),
    (v_worker2_id, 'verified', true),
    (v_other_w_id, 'verified', true);

  INSERT INTO public.payout_accounts (user_id, account_type, account_last4, provider_fund_account_id, is_default, is_verified)
  VALUES
    (v_worker1_id, 'upi', '1111', 'fa_harden_w1', true, true),
    (v_worker2_id, 'upi', '2222', 'fa_harden_w2', true, true);

  INSERT INTO public.skills (name)
  VALUES ('harden_test_skill')
  ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO v_skill_id;

  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level)
  VALUES
    (v_worker1_id, v_skill_id, 'standard'),
    (v_worker2_id, v_skill_id, 'standard'),
    (v_other_w_id, v_skill_id, 'standard');

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (v_skill_id, 'Harden Valve Service', 'standard', 100.00, 500.00, true)
  RETURNING id INTO v_svc_id;

  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, service_id, status, service_address,
    location, base_price, completed_at, after_photo_path
  ) VALUES (
    'HARDN01', v_cust_id, v_worker1_id, v_svc_id, 'paid_initial', 'D-50 Raja Park',
    public.ST_SetSRID(public.ST_MakePoint(75.82, 26.89), 4326)::public.geography,
    500.00, now() - interval '1 hour',
    'jobs/00000000-0000-0000-0000-000000000011/after_photo/00000000-0000-0000-0000-000000000011.jpg'
  ) RETURNING id INTO v_job_id;

  -- Simulate an anomalous unverified direct_upi_utr paid row and confirm claim_queued_payouts + file_warranty_claim block it
  INSERT INTO public.payments (
    job_id, attempt_number, total_amount, worker_share_bps, warranty_hold_bps, platform_fee_bps,
    worker_initial_payout, warranty_hold_amount, platform_gross_fee, society_admin_commission,
    payment_method, utr_number, upi_verification_status, status
  ) VALUES (
    v_job_id, 1, 500.00, 8000, 800, 1200,
    400.00, 40.00, 60.00, 0.00,
    'direct_upi_utr', '333444555666', 'pending_verification', 'paid'
  ) RETURNING id INTO v_pay_id;

  INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at)
  VALUES (v_job_id, v_pay_id, 40.00, 'held', now() + interval '47 hours');

  INSERT INTO public.payouts (
    job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key, status
  ) VALUES (
    v_job_id, v_pay_id, v_worker1_id, 'worker_initial', 400.00, v_pay_id::text || ':worker_initial', 'queued'
  );

  SET LOCAL ROLE giggs_app;

  -- giggs_app must NOT have EXECUTE on _internal_apply_payment_success
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  BEGIN
    PERFORM * FROM public._internal_apply_payment_success(v_pay_id, 'TXN_ILLEGAL', 48, NULL);
    RAISE EXCEPTION 'Expected giggs_app call to _internal_apply_payment_success to fail';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- claim_queued_payouts must skip payouts linked to unverified direct_upi_utr
  SELECT claimed INTO v_claimed_json FROM public.claim_queued_payouts(20);
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_claimed_json) el
    WHERE (el->>'job_id')::uuid = v_job_id
  ) THEN
    RAISE EXCEPTION 'Expected unverified direct_upi_utr payout to be skipped by claim_queued_payouts';
  END IF;

  -- Customer cannot file warranty claim if Direct UPI payment is unverified
  PERFORM pg_catalog.set_config('app.user_id', v_cust_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.file_warranty_claim(v_job_id, 'Still leaking', NULL);
    RAISE EXCEPTION 'Expected warranty claim on unverified direct_upi_utr to fail';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;

  -- Mark payment verified as super_admin, then customer files claim -> admin approves & assigns rework_worker_id = worker2
  RESET ROLE;
  UPDATE public.payments SET upi_verification_status = 'verified' WHERE id = v_pay_id;
  SET LOCAL ROLE giggs_app;

  PERFORM pg_catalog.set_config('app.user_id', v_cust_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  v_claim_id := public.file_warranty_claim(v_job_id, 'Pipe joint dripping again', NULL);

  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  PERFORM * FROM public.decide_warranty_claim(v_claim_id, 'approve');
  PERFORM * FROM public.assign_warranty_rework(v_claim_id, v_worker2_id);

  -- Rework worker (worker2 != jobs.worker_id) CAN select the job row without RLS recursion
  PERFORM pg_catalog.set_config('app.user_id', v_worker2_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT COUNT(*) INTO v_row_count FROM public.jobs WHERE id = v_job_id;
  ASSERT v_row_count = 1, 'Expected rework worker to read assigned rework job row';

  -- Original worker (worker1) still sees own historical job
  PERFORM pg_catalog.set_config('app.user_id', v_worker1_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT COUNT(*) INTO v_row_count FROM public.jobs WHERE id = v_job_id;
  ASSERT v_row_count = 1, 'Expected original worker to read own job row';

  -- Unrelated worker sees 0 rows
  PERFORM pg_catalog.set_config('app.user_id', v_other_w_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT COUNT(*) INTO v_row_count FROM public.jobs WHERE id = v_job_id;
  ASSERT v_row_count = 0, 'Expected unrelated worker to see 0 rows';

  -- Unset actor sees 0 rows (no actor leakage)
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT COUNT(*) INTO v_row_count FROM public.jobs WHERE id = v_job_id;
  ASSERT v_row_count = 0, 'Expected unset actor to see 0 rows';

  RAISE NOTICE '023_hardening_upi_and_rework_rls PASSED';
END $$;

ROLLBACK;
