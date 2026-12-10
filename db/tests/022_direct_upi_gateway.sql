-- DB test 022: Direct UPI QR / UTR gateway (fail-closed verification) & admin pricing controls
BEGIN;

DO $$
DECLARE
  v_admin_id   uuid;
  v_cust_id    uuid;
  v_worker_id  uuid;
  v_skill_id   uuid;
  v_svc_id     uuid;
  v_job1       uuid;
  v_job2       uuid;
  v_upd_ps     public.platform_settings%ROWTYPE;
  v_priced_job public.jobs%ROWTYPE;
  v_adj        record;
  v_sub1       record;
  v_sub2       record;
  v_ver        record;
BEGIN
  -- 1. Seed super_admin, customer, worker
  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829022001', 'UPI Test Admin', 'super_admin', now())
  RETURNING id INTO v_admin_id;

  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829022002', 'UPI Test Customer', 'customer', now())
  RETURNING id INTO v_cust_id;

  INSERT INTO public.users (phone, full_name, role, onboarded_at)
  VALUES ('+919829022003', 'UPI Test Worker', 'worker', now())
  RETURNING id INTO v_worker_id;

  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
  VALUES (v_worker_id, 'verified', true);

  INSERT INTO public.skills (name)
  VALUES ('upi_test_skill')
  ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO v_skill_id;

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (v_skill_id, 'UPI Test Pipe Fix', 'standard', 150.00, 600.00, true)
  RETURNING id INTO v_svc_id;

  -- 2. Verify compute_upi_adjusted_amount integer paise math (-200 bps and +150 bps)
  SELECT * INTO v_adj FROM public.compute_upi_adjusted_amount(500.00, -200);
  ASSERT v_adj.upi_adjustment_amount = -10.00, 'Expected -10.00 UPI discount';
  ASSERT v_adj.adjusted_total = 490.00, 'Expected 490.00 adjusted total';

  SELECT * INTO v_adj FROM public.compute_upi_adjusted_amount(333.33, 150);
  ASSERT v_adj.upi_adjustment_amount = 5.00, 'Expected 5.00 UPI surcharge';
  ASSERT v_adj.adjusted_total = 338.33, 'Expected 338.33 adjusted total';

  -- Create two work_completed jobs
  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, service_id, status, service_address,
    location, base_price, completed_at, after_photo_path
  ) VALUES (
    'UPI001', v_cust_id, v_worker_id, v_svc_id, 'work_completed', 'B-12 Malviya Nagar',
    public.ST_SetSRID(public.ST_MakePoint(75.812, 26.854), 4326)::public.geography, 1000.00, now(),
    'jobs/00000000-0000-0000-0000-000000000001/after_photo/00000000-0000-0000-0000-000000000001.jpg'
  ) RETURNING id INTO v_job1;

  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, service_id, status, service_address,
    location, base_price, completed_at, after_photo_path
  ) VALUES (
    'UPI002', v_cust_id, v_worker_id, v_svc_id, 'work_completed', 'C-44 Vaishali Nagar',
    public.ST_SetSRID(public.ST_MakePoint(75.741, 26.912), 4326)::public.geography, 600.00, now(),
    'jobs/00000000-0000-0000-0000-000000000002/after_photo/00000000-0000-0000-0000-000000000002.jpg'
  ) RETURNING id INTO v_job2;

  SET LOCAL ROLE giggs_app;

  -- 4. Super admin updates merchant UPI ID, payee name, and -500 bps discount and overrides job1 price to 800.00
  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  -- Trying to re-enable upi_auto_confirm = true must fail closed
  BEGIN
    PERFORM public.admin_update_platform_settings(jsonb_build_object('upi_auto_confirm', true));
    RAISE EXCEPTION 'Expected upi_auto_confirm = true to be rejected';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;

  SELECT * INTO v_upd_ps FROM public.admin_update_platform_settings(jsonb_build_object(
    'merchant_upi_vpa', 'giggs.official@okicici',
    'merchant_payee_name', 'Giggs Jaipur Care',
    'active_payment_gateway', 'auto',
    'upi_auto_confirm', false,
    'upi_adjustment_bps', -500
  ));
  ASSERT v_upd_ps.merchant_upi_vpa = 'giggs.official@okicici';
  ASSERT v_upd_ps.upi_auto_confirm = false;
  ASSERT v_upd_ps.upi_adjustment_bps = -500;

  SELECT * INTO v_priced_job FROM public.admin_set_job_price(v_job1, 800.00, 'Festive quote adjustment');
  ASSERT v_priced_job.final_price = 800.00;

  -- Non-admin cannot set job price
  PERFORM pg_catalog.set_config('app.user_id', v_cust_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.admin_set_job_price(v_job1, 100.00, 'hack');
    RAISE EXCEPTION 'Expected customer admin_set_job_price to fail';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- 5. Customer submits 12-digit UTR on job1 (-5% of 800 = 760.00) -> stays pending until verified
  SELECT * INTO v_sub1 FROM public.submit_direct_upi_payment(v_job1, '429183746512', 'cust@okaxis');
  ASSERT v_sub1.status = 'pending'::public.payment_status;
  ASSERT v_sub1.job_status = 'work_completed'::public.job_status;
  ASSERT v_sub1.upi_verification_status = 'pending_verification';
  ASSERT v_sub1.upi_adjustment_amount = -40.00;
  ASSERT v_sub1.total_amount = 760.00;
  ASSERT v_sub1.auto_confirmed = false;

  -- Duplicate UTR replay on job2 must fail
  BEGIN
    PERFORM public.submit_direct_upi_payment(v_job2, '429183746512', 'cust@okaxis');
    RAISE EXCEPTION 'Expected duplicate UTR replay to fail';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;

  -- Switch to super_admin: confirm NO warranty_holds or payouts exist before verification
  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  ASSERT NOT EXISTS (SELECT 1 FROM public.warranty_holds WHERE job_id = v_job1);
  ASSERT NOT EXISTS (SELECT 1 FROM public.payouts WHERE job_id = v_job1);

  -- Calling apply_payment_success under system context on unverified direct_upi_utr must fail
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  BEGIN
    PERFORM * FROM public.apply_payment_success(v_sub1.payment_id, 'UPI_UTR_BYPASS', 48, NULL);
    RAISE EXCEPTION 'Expected apply_payment_success on unverified Direct UPI to fail';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;

  -- 6. Super admin rejects UTR on job1 -> payment becomes failed and job transitions to payment_failed
  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  SELECT * INTO v_ver FROM public.admin_verify_upi_payment(v_sub1.payment_id, 'rejected', 'Bank statement mismatch');
  ASSERT v_ver.upi_verification_status = 'rejected';
  ASSERT v_ver.payment_status = 'failed'::public.payment_status;
  ASSERT v_ver.job_status = 'payment_failed'::public.job_status;
  ASSERT NOT EXISTS (SELECT 1 FROM public.warranty_holds WHERE job_id = v_job1);
  ASSERT NOT EXISTS (SELECT 1 FROM public.payouts WHERE job_id = v_job1);

  -- 7. Reset adjustment to 0, customer retries job1 with new UTR -> stays pending until admin verifies
  PERFORM public.admin_update_platform_settings(jsonb_build_object('upi_adjustment_bps', 0));

  PERFORM pg_catalog.set_config('app.user_id', v_cust_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO v_sub2 FROM public.submit_direct_upi_payment(v_job1, '555666777888', NULL);
  ASSERT v_sub2.status = 'pending'::public.payment_status;
  ASSERT v_sub2.job_status = 'work_completed'::public.job_status;
  ASSERT v_sub2.total_amount = 800.00;
  ASSERT v_sub2.auto_confirmed = false;

  -- Admin verifies pending UTR -> settles payment, hold, payout, paid_initial without GUC hacks
  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  SELECT * INTO v_ver FROM public.admin_verify_upi_payment(v_sub2.payment_id, 'verified', 'Confirmed in HDFC statement');
  ASSERT v_ver.upi_verification_status = 'verified';
  ASSERT v_ver.payment_status = 'paid'::public.payment_status;
  ASSERT v_ver.job_status = 'paid_initial'::public.job_status;
  ASSERT EXISTS (SELECT 1 FROM public.warranty_holds WHERE job_id = v_job1 AND status = 'held');
  ASSERT EXISTS (SELECT 1 FROM public.payouts WHERE job_id = v_job1 AND status = 'queued');

  RAISE NOTICE '022_direct_upi_gateway PASSED';
END $$;

ROLLBACK;
