BEGIN;

DO $$
DECLARE
  cust_u   constant uuid := '99000000-0000-4000-8000-000000000001'::uuid;
  worker_u constant uuid := '99000000-0000-4000-8000-000000000002'::uuid;
  admin_u  constant uuid := '99000000-0000-4000-8000-000000000003'::uuid;
  ops_u    constant uuid := '99000000-0000-4000-8000-000000000004'::uuid;

  v_skill_id uuid;
  v_svc_id   uuid;
  v_job_id   uuid;
  v_role     text;
  v_settings public.platform_settings%ROWTYPE;
  v_user     public.users%ROWTYPE;
  v_wp       public.worker_profiles%ROWTYPE;
  v_payment  public.payments%ROWTYPE;
BEGIN
  -- 1. Seed users as owner
  INSERT INTO public.users (id, full_name, phone, role) VALUES
    (cust_u, 'Admin Test Customer', '+919899000001', 'customer'),
    (worker_u, 'Admin Test Worker', '+919899000002', 'worker'),
    (admin_u, 'Admin Test Society', '+919899000003', 'society_admin'),
    (ops_u, 'Admin Test Ops', '+919899000004', 'super_admin');

  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
  VALUES (worker_u, 'pending', false);

  INSERT INTO public.skills (name) VALUES ('admin_test_plumbing') RETURNING id INTO v_skill_id;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate)
  VALUES (v_skill_id, 'Admin Test Valve', 'standard', 100.00, 1000.00) RETURNING id INTO v_svc_id;

  -- Switch to giggs_app role with NOBYPASSRLS simulation via SET LOCAL ROLE
  SET LOCAL ROLE giggs_app;

  -- 2. Unset actor reads and writes nothing on platform_settings
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  IF (SELECT count(*) FROM public.platform_settings) <> 0 THEN
    RAISE EXCEPTION 'Unset actor read platform_settings!';
  END IF;

  BEGIN
    PERFORM public.admin_update_platform_settings('{"city_name":"Delhi"}'::jsonb);
    RAISE EXCEPTION 'Unset actor updated platform_settings!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.admin_set_user_role(cust_u, 'society_admin'::public.app_role);
    RAISE EXCEPTION 'Unset actor changed user role!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM public.admin_review_worker_kyc(worker_u, 'verified'::public.kyc_status, '1234');
    RAISE EXCEPTION 'Unset actor reviewed worker KYC!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. Customer, worker, society_admin can read platform_settings, CANNOT mutate
  FOREACH v_role IN ARRAY ARRAY['customer', 'worker', 'society_admin'] LOOP
    PERFORM pg_catalog.set_config(
      'app.user_id',
      CASE v_role WHEN 'customer' THEN cust_u::text WHEN 'worker' THEN worker_u::text ELSE admin_u::text END,
      true
    );
    PERFORM pg_catalog.set_config('app.role', v_role, true);

    IF (SELECT count(*) FROM public.platform_settings) <> 1 THEN
      RAISE EXCEPTION 'Authenticated % could not read platform_settings', v_role;
    END IF;

    BEGIN
      UPDATE public.platform_settings SET city_name = 'HackerCity' WHERE id = 1;
      RAISE EXCEPTION '% updated platform_settings directly!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
      PERFORM public.admin_update_platform_settings('{"city_name":"HackerCity"}'::jsonb);
      RAISE EXCEPTION '% invoked admin_update_platform_settings!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
      PERFORM public.admin_set_user_role(cust_u, 'super_admin'::public.app_role);
      RAISE EXCEPTION '% invoked admin_set_user_role!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
      PERFORM public.admin_review_worker_kyc(worker_u, 'verified'::public.kyc_status, '9999');
      RAISE EXCEPTION '% invoked admin_review_worker_kyc!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
      PERFORM 1 FROM public.get_system_runtime_settings();
      RAISE EXCEPTION '% invoked get_system_runtime_settings!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- 4. Public SSR settings function returns safe UI fields even without actor
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  IF NOT EXISTS (SELECT 1 FROM public.get_public_platform_settings() WHERE app_name = 'Giggs') THEN
    RAISE EXCEPTION 'get_public_platform_settings failed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.get_system_runtime_settings() WHERE warranty_hours = 48) THEN
    RAISE EXCEPTION 'system get_system_runtime_settings failed';
  END IF;

  -- 5. super_admin CAN update platform_settings, promote roles, and review KYC
  PERFORM pg_catalog.set_config('app.user_id', ops_u::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  v_settings := public.admin_update_platform_settings(jsonb_build_object(
    'app_name', 'Giggs Pro',
    'city_name', 'Bengaluru',
    'announcement_banner', 'Monsoon rush active',
    'maintenance_mode', false,
    'worker_share_bps', 7500,
    'warranty_hold_bps', 1000,
    'platform_fee_bps', 1500,
    'default_society_commission_bps', 300,
    'warranty_hours', 72
  ));

  IF v_settings.app_name <> 'Giggs Pro'
     OR v_settings.city_name <> 'Bengaluru'
     OR v_settings.worker_share_bps <> 7500
     OR v_settings.warranty_hours <> 72 THEN
    RAISE EXCEPTION 'admin_update_platform_settings did not persist values';
  END IF;

  -- Constraint check: bps sum <> 10000 rejected
  BEGIN
    PERFORM public.admin_update_platform_settings('{"worker_share_bps":9000}'::jsonb);
    RAISE EXCEPTION 'Invalid BPS sum was allowed!';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Self-demotion rejected
  BEGIN
    PERFORM public.admin_set_user_role(ops_u, 'customer'::public.app_role);
    RAISE EXCEPTION 'Self-demotion from super_admin was allowed!';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  -- Promote customer -> worker (auto-creates worker_profiles if missing) and back to society_admin
  v_user := public.admin_set_user_role(cust_u, 'society_admin'::public.app_role);
  IF v_user.role <> 'society_admin'::public.app_role THEN
    RAISE EXCEPTION 'admin_set_user_role failed to set society_admin';
  END IF;
  v_user := public.admin_set_user_role(cust_u, 'customer'::public.app_role);

  -- KYC approval + aadhaar validation
  BEGIN
    PERFORM public.admin_review_worker_kyc(worker_u, 'verified'::public.kyc_status, '12');
    RAISE EXCEPTION 'Invalid aadhaar_last4 was allowed!';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  v_wp := public.admin_review_worker_kyc(worker_u, 'verified'::public.kyc_status, '4321');
  IF v_wp.kyc_status <> 'verified'::public.kyc_status OR v_wp.aadhaar_last4 <> '4321' THEN
    RAISE EXCEPTION 'admin_review_worker_kyc failed to update worker_profiles';
  END IF;

  -- 6. Verify live BPS split propagates into create_payment_attempt()
  RESET ROLE;
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, final_price, completed_at)
  VALUES (
    'ADMINTEST1', cust_u, worker_u, v_svc_id, 'work_completed',
    '100 Indiranagar',
    public.ST_SetSRID(public.ST_MakePoint(77.64, 12.97), 4326)::public.geography,
    1000.00, 1000.00, now()
  )
  RETURNING id INTO v_job_id;

  SET LOCAL ROLE giggs_app;
  PERFORM pg_catalog.set_config('app.user_id', cust_u::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  v_payment := public.create_payment_attempt(v_job_id);
  IF v_payment.worker_share_bps <> 7500
     OR v_payment.warranty_hold_bps <> 1000
     OR v_payment.platform_fee_bps <> 1500
     OR v_payment.worker_initial_payout <> 750.00
     OR v_payment.warranty_hold_amount <> 100.00
     OR v_payment.platform_gross_fee <> 150.00 THEN
    RAISE EXCEPTION 'create_payment_attempt did not use live platform_settings BPS: %', row_to_json(v_payment);
  END IF;
END
$$;

ROLLBACK;
