-- DB test 024: Rate limiting RPC, giggs_wa_session isolation, and worker payment privacy
BEGIN;

-- 1. Verify schema & role flags while postgres/owner
DO $$
DECLARE
  v_wa_role record;
  v_bad_col int;
  v_rls boolean;
BEGIN
  SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin
    INTO v_wa_role
    FROM pg_roles
   WHERE rolname = 'giggs_wa_session';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Role giggs_wa_session does not exist';
  END IF;

  IF v_wa_role.rolsuper OR v_wa_role.rolcreaterole OR v_wa_role.rolcreatedb OR v_wa_role.rolbypassrls OR v_wa_role.rolcanlogin THEN
    RAISE EXCEPTION 'Unsafe role attributes on giggs_wa_session';
  END IF;

  SELECT relrowsecurity INTO v_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'rate_limit_buckets';
  IF v_rls IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'rate_limit_buckets must have RLS enabled';
  END IF;

  -- Confirm sensitive columns are strictly omitted from public.worker_job_payments
  SELECT count(*) INTO v_bad_col
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name   = 'worker_job_payments'
     AND column_name IN (
       'payer_vpa',
       'utr_number',
       'upi_rejection_reason',
       'upi_verification_status',
       'upi_verified_by',
       'upi_verified_at',
       'gateway_txn_id',
       'gateway_order_id'
     );

  IF v_bad_col > 0 THEN
    RAISE EXCEPTION 'Sensitive payment column exposed in public.worker_job_payments';
  END IF;
END
$$;

-- Seed payment fixture for worker privacy verification
DO $$
DECLARE
  v_cust_id    uuid := 'a0240000-0000-4000-8000-000000000001';
  v_worker1_id uuid := 'b0240000-0000-4000-8000-000000000001';
  v_worker2_id uuid := 'b0240000-0000-4000-8000-000000000002';
  v_skill_id   uuid := 'c0240000-0000-4000-8000-000000000001';
  v_svc_id     uuid := 'd0240000-0000-4000-8000-000000000001';
  v_job1_id    uuid := 'e0240000-0000-4000-8000-000000000001';
  v_job2_id    uuid := 'e0240000-0000-4000-8000-000000000002';
BEGIN
  INSERT INTO public.users (id, phone, full_name, role, onboarded_at)
  VALUES
    (v_cust_id,    '+919829024001', 'Cust 024',    'customer', now()),
    (v_worker1_id, '+919829024002', 'Worker 024A', 'worker',   now()),
    (v_worker2_id, '+919829024003', 'Worker 024B', 'worker',   now());

  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
  VALUES
    (v_worker1_id, 'verified', true),
    (v_worker2_id, 'verified', true);

  INSERT INTO public.skills (id, name) VALUES (v_skill_id, 'hardening_skill_024');
  INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (v_svc_id, v_skill_id, 'Hardening Svc 024', 'standard', 99.00, 499.00, true);

  INSERT INTO public.jobs (id, box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, final_price)
  VALUES
    (v_job1_id, 'J024AAAA', v_cust_id, v_worker1_id, v_svc_id, 'paid_initial', 'Addr 1', ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography, 499.00, 499.00),
    (v_job2_id, 'J024BBBB', v_cust_id, v_worker2_id, v_svc_id, 'paid_initial', 'Addr 2', ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography, 599.00, 599.00);

  INSERT INTO public.payments (
    job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee,
    status, payment_method, utr_number, payer_vpa, upi_verification_status
  )
  VALUES
    (v_job1_id, 499.00, 399.20, 39.92, 59.88, 'paid', 'direct_upi_utr', '123456789012', 'secretcust@okicici', 'verified'),
    (v_job2_id, 599.00, 479.20, 47.92, 71.88, 'paid', 'direct_upi_utr', '999999999999', 'othercust@okhdfc',   'verified');
END
$$;

-- 2. Verify giggs_wa_session least-privilege isolation
SET LOCAL ROLE giggs_wa_session;

DO $$
BEGIN
  INSERT INTO public.wa_session_files (filename, content)
  VALUES ('creds.json', 'eyJ0ZXN0IjoxfQ==');

  IF (SELECT count(*) FROM public.wa_session_files WHERE filename = 'creds.json') <> 1 THEN
    RAISE EXCEPTION 'giggs_wa_session failed to read its own wa_session_files row';
  END IF;

  UPDATE public.wa_session_files SET content = 'dXBkYXRlZA==' WHERE filename = 'creds.json';
  DELETE FROM public.wa_session_files WHERE filename = 'creds.json';

  BEGIN
    PERFORM count(*) FROM public.users;
    RAISE EXCEPTION 'giggs_wa_session was allowed to read public.users';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM count(*) FROM public.payments;
    RAISE EXCEPTION 'giggs_wa_session was allowed to read public.payments';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM count(*) FROM public.jobs;
    RAISE EXCEPTION 'giggs_wa_session was allowed to read public.jobs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM count(*) FROM public.otp_challenges;
    RAISE EXCEPTION 'giggs_wa_session was allowed to read public.otp_challenges';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM count(*) FROM public.rate_limit_buckets;
    RAISE EXCEPTION 'giggs_wa_session was allowed to read public.rate_limit_buckets';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM public.check_rate_limit('test:wa', 5, 60);
    RAISE EXCEPTION 'giggs_wa_session was allowed to execute check_rate_limit';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

-- 3. Verify rate limiting + worker payment privacy under giggs_app
SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  v_rl record;
BEGIN
  -- Direct access to rate_limit_buckets denied
  BEGIN
    PERFORM count(*) FROM public.rate_limit_buckets;
    RAISE EXCEPTION 'giggs_app was allowed direct SELECT on rate_limit_buckets';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- First 2 calls allowed, 3rd denied with retry_after_seconds >= 1
  SELECT * INTO v_rl FROM public.check_rate_limit('test:024:bucket', 2, 60);
  IF NOT v_rl.allowed OR v_rl.remaining <> 1 OR v_rl.retry_after_seconds <> 0 THEN
    RAISE EXCEPTION 'Rate limit hit #1 unexpected: %', v_rl;
  END IF;

  SELECT * INTO v_rl FROM public.check_rate_limit('test:024:bucket', 2, 60);
  IF NOT v_rl.allowed OR v_rl.remaining <> 0 OR v_rl.retry_after_seconds <> 0 THEN
    RAISE EXCEPTION 'Rate limit hit #2 unexpected: %', v_rl;
  END IF;

  SELECT * INTO v_rl FROM public.check_rate_limit('test:024:bucket', 2, 60);
  IF v_rl.allowed OR v_rl.remaining <> 0 OR v_rl.retry_after_seconds < 1 THEN
    RAISE EXCEPTION 'Rate limit hit #3 should have blocked: %', v_rl;
  END IF;

  -- Worker A sees 0 rows on public.payments directly, but sees ONLY Worker A amounts on worker_job_payments
  PERFORM pg_catalog.set_config('app.user_id', 'b0240000-0000-4000-8000-000000000001', true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  IF (SELECT count(*) FROM public.payments) <> 0 THEN
    RAISE EXCEPTION 'Worker A was able to read rows from public.payments directly!';
  END IF;

  IF (SELECT count(*) FROM public.worker_job_payments) <> 1 THEN
    RAISE EXCEPTION 'Worker A expected exactly 1 row in public.worker_job_payments';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.worker_job_payments WHERE job_id = 'e0240000-0000-4000-8000-000000000002'
  ) THEN
    RAISE EXCEPTION 'Worker A saw Worker B payment row in worker_job_payments';
  END IF;

  -- Customer A still reads own public.payments row
  PERFORM pg_catalog.set_config('app.user_id', 'a0240000-0000-4000-8000-000000000001', true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  IF (SELECT count(*) FROM public.payments) <> 2 THEN
    RAISE EXCEPTION 'Customer A expected 2 own rows in public.payments';
  END IF;

  -- Unset actor reads 0 rows from worker_job_payments and payments
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  IF (SELECT count(*) FROM public.worker_job_payments) <> 0 THEN
    RAISE EXCEPTION 'Unset actor read public.worker_job_payments';
  END IF;
END
$$;

RESET ROLE;

-- Verify rate-limit window expiry reset cleanly
DO $$
DECLARE
  v_rl record;
BEGIN
  UPDATE public.rate_limit_buckets
     SET window_started_at = clock_timestamp() - interval '61 seconds'
   WHERE bucket = 'test:024:bucket';
END
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  v_rl record;
BEGIN
  SELECT * INTO v_rl FROM public.check_rate_limit('test:024:bucket', 2, 60);
  IF NOT v_rl.allowed OR v_rl.remaining <> 1 THEN
    RAISE EXCEPTION 'Rate limit window reset failed: %', v_rl;
  END IF;

  -- Non-system actor cannot invoke prune_expired_rate_limits
  PERFORM pg_catalog.set_config('app.user_id', 'a0240000-0000-4000-8000-000000000001', true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.prune_expired_rate_limits(86400);
    RAISE EXCEPTION 'Customer actor was allowed to call prune_expired_rate_limits';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

RESET ROLE;

-- Seed stale + fresh rate_limit_buckets and confirm system prune_expired_rate_limits removes stale only
INSERT INTO public.rate_limit_buckets (bucket, window_started_at, hit_count)
VALUES
  ('test:024:stale', clock_timestamp() - interval '2 days', 4),
  ('test:024:fresh', clock_timestamp(), 1);

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  v_pruned int;
BEGIN
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT public.prune_expired_rate_limits(86400) INTO v_pruned;
  IF v_pruned < 1 THEN
    RAISE EXCEPTION 'Expected prune_expired_rate_limits to delete stale bucket, got %', v_pruned;
  END IF;
END
$$;

RESET ROLE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rate_limit_buckets WHERE bucket = 'test:024:stale') THEN
    RAISE EXCEPTION 'Stale bucket was not pruned';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rate_limit_buckets WHERE bucket = 'test:024:fresh') THEN
    RAISE EXCEPTION 'Fresh bucket should not have been pruned';
  END IF;
END
$$;

ROLLBACK;
