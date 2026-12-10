-- DB test 025: Payout accounts onboarding/verification, audit logs, token_version revocation, and lifecycle schedulers
BEGIN;

DO $$
DECLARE
  v_admin_id      uuid := 'a0250000-0000-4000-8000-000000000001';
  v_cust_id       uuid := 'a0250000-0000-4000-8000-000000000002';
  v_worker_id     uuid := 'a0250000-0000-4000-8000-000000000003';
  v_soc_admin_id  uuid := 'a0250000-0000-4000-8000-000000000004';
  v_skill_id      uuid := 'b0250000-0000-4000-8000-000000000001';
  v_svc_id        uuid := 'c0250000-0000-4000-8000-000000000001';
  v_job_exp_id    uuid := 'd0250000-0000-4000-8000-000000000001';
  v_job_ns_id     uuid := 'd0250000-0000-4000-8000-000000000002';
  v_job_ret_id    uuid := 'd0250000-0000-4000-8000-000000000003';
  v_job_open_d_id uuid := 'd0250000-0000-4000-8000-000000000004';
  v_pay_id        uuid := 'e0250000-0000-4000-8000-000000000001';
  v_payout_id     uuid := 'f0250000-0000-4000-8000-000000000001';
  v_pa_row        record;
  v_ver_row       record;
  v_sess          record;
  v_next_tv       int;
  v_expired_cnt   int;
  v_noshow_cnt    int;
  v_ret_batch     record;
  v_ret_fin       int;
  v_manual_out    record;
BEGIN
  INSERT INTO public.users (id, phone, full_name, role, onboarded_at)
  VALUES
    (v_admin_id,     '+919829025001', 'Admin 025',    'super_admin',   now()),
    (v_cust_id,      '+919829025002', 'Customer 025', 'customer',      now()),
    (v_worker_id,    '+919829025003', 'Worker 025',   'worker',        now()),
    (v_soc_admin_id, '+919829025004', 'SocAdmin 025', 'society_admin', now());

  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available)
  VALUES (v_worker_id, 'verified', true);

  INSERT INTO public.skills (id, name) VALUES (v_skill_id, 'pass_c_skill_025');
  INSERT INTO public.services (id, skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (v_svc_id, v_skill_id, 'Pass C Valve', 'standard', 99.00, 499.00, true);

  -- Stale open job, unresponsive assigned job, retention-ready closed job, and closed job with open dispute
  INSERT INTO public.jobs (
    id, box_code, customer_id, worker_id, service_id, status, service_address, location,
    base_price, expires_at, claimed_at, completed_at, warranty_expires_at,
    before_photo_path, after_photo_path
  ) VALUES
    (
      v_job_exp_id, 'EXP025A', v_cust_id, NULL, v_svc_id, 'open', 'Addr 1',
      ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography, 499.00,
      now() - interval '10 minutes', NULL, NULL, NULL, NULL, NULL
    ),
    (
      v_job_ns_id, 'NSH025B', v_cust_id, v_worker_id, v_svc_id, 'assigned', 'Addr 2',
      ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography, 499.00,
      now() + interval '2 hours', now() - interval '45 minutes', NULL, NULL, NULL, NULL
    ),
    (
      v_job_ret_id, 'RET025C', v_cust_id, v_worker_id, v_svc_id, 'closed', 'Addr 3',
      ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography, 499.00,
      now() - interval '100 days', now() - interval '100 days', now() - interval '99 days', now() - interval '95 days',
      'jobs/' || v_job_ret_id::text || '/before_photo/00000000-0000-4000-8000-000000000011.jpg',
      'jobs/' || v_job_ret_id::text || '/after_photo/00000000-0000-4000-8000-000000000012.jpg'
    ),
    (
      v_job_open_d_id, 'OPD025D', v_cust_id, v_worker_id, v_svc_id, 'closed', 'Addr 4',
      ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography, 499.00,
      now() - interval '100 days', now() - interval '100 days', now() - interval '99 days', now() - interval '95 days',
      'jobs/' || v_job_open_d_id::text || '/before_photo/00000000-0000-4000-8000-000000000013.jpg',
      NULL
    );

  INSERT INTO public.job_messages (job_id, sender_id, body, attachment_path)
  VALUES (
    v_job_ret_id,
    v_cust_id,
    'Old message',
    'jobs/' || v_job_ret_id::text || '/message_attachment/00000000-0000-4000-8000-000000000014.png'
  );

  INSERT INTO public.incidents (job_id, reporter_id, incident_type, status, location)
  VALUES (
    v_job_ret_id,
    v_cust_id,
    'safety',
    'resolved',
    ST_SetSRID(ST_MakePoint(75.8, 26.9), 4326)::geography
  );

  -- Open dispute prevents retention purge of v_job_open_d_id
  INSERT INTO public.disputes (job_id, opened_by, reason, status)
  VALUES (v_job_open_d_id, v_cust_id, 'Open dispute holds retention', 'open');

  -- Seed a queued payout with NULL payout_account_id to verify binding upon payout account verification + manual mark-paid
  INSERT INTO public.payments (
    id, job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status
  ) VALUES (
    v_pay_id, v_job_ret_id, 499.00, 399.20, 39.92, 59.88, 'paid'
  );
  INSERT INTO public.payouts (id, job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key, status)
  VALUES (v_payout_id, v_job_ret_id, v_pay_id, v_worker_id, 'worker_initial', 399.20, '025:manual:key', 'queued');

  -- 1. Customer denied upsert_my_payout_account
  PERFORM pg_catalog.set_config('app.user_id', v_cust_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.upsert_my_payout_account('cust@okaxis', 'Customer Name', NULL);
    RAISE EXCEPTION 'Customer was allowed to call upsert_my_payout_account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. Worker submits invalid full bank account number -> rejected; valid UPI succeeds unverified
  PERFORM pg_catalog.set_config('app.user_id', v_worker_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM * FROM public.upsert_my_payout_account(NULL, 'Worker 025', '123456789012');
    RAISE EXCEPTION 'Allowed raw >4 digit bank account number';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  SELECT * INTO v_pa_row
    FROM public.upsert_my_payout_account('worker025@okicici', 'Worker Zero Two Five', NULL);
  IF v_pa_row.account_type <> 'upi' OR v_pa_row.is_verified OR NOT v_pa_row.is_default THEN
    RAISE EXCEPTION 'Unexpected worker payout_account row: %', v_pa_row;
  END IF;

  -- 3. Super admin verifies payout account + fund ref -> binds queued payout & logs ops_audit_logs
  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  SELECT * INTO v_ver_row
    FROM public.admin_verify_payout_account(v_pa_row.id, true, 'fa_test_025_secret');
  IF NOT v_ver_row.is_verified OR NOT v_ver_row.has_fund_account THEN
    RAISE EXCEPTION 'admin_verify_payout_account failed';
  END IF;

  IF (SELECT payout_account_id FROM public.payouts WHERE id = v_payout_id) IS DISTINCT FROM v_pa_row.id THEN
    RAISE EXCEPTION 'Queued payout was not bound to newly verified default account';
  END IF;

  -- Manual payout settlement
  SELECT * INTO v_manual_out
    FROM public.admin_mark_payout_paid_manually(v_payout_id, '123456789012');
  IF v_manual_out.status <> 'paid'::public.payout_status OR v_manual_out.provider_ref <> 'manual_upi_123456789012' THEN
    RAISE EXCEPTION 'admin_mark_payout_paid_manually failed: %', v_manual_out;
  END IF;

  IF (SELECT count(*) FROM public.ops_audit_logs WHERE actor_user_id = v_admin_id) < 2 THEN
    RAISE EXCEPTION 'Expected >= 2 ops_audit_logs entries';
  END IF;

  -- 4. bump_own_token_version & admin_set_user_role increment token_version
  PERFORM pg_catalog.set_config('app.user_id', v_worker_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT public.bump_own_token_version() INTO v_next_tv;
  IF v_next_tv <> 2 THEN
    RAISE EXCEPTION 'Expected token_version=2 after logout bump, got %', v_next_tv;
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', v_admin_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  PERFORM * FROM public.admin_set_user_role(v_soc_admin_id, 'customer'::public.app_role);

  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT * INTO v_sess FROM public.verify_live_session_state(v_soc_admin_id);
  IF v_sess.role <> 'customer'::public.app_role OR v_sess.token_version <> 2 THEN
    RAISE EXCEPTION 'Expected role change to bump token_version to 2, got %', v_sess;
  END IF;

  -- 5. System lifecycle schedulers (non-system denied, system runs cleanly)
  PERFORM pg_catalog.set_config('app.user_id', v_cust_id::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.expire_stale_jobs();
    RAISE EXCEPTION 'Non-system called expire_stale_jobs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT public.expire_stale_jobs() INTO v_expired_cnt;
  IF v_expired_cnt < 1 OR (SELECT status FROM public.jobs WHERE id = v_job_exp_id) <> 'expired'::public.job_status THEN
    RAISE EXCEPTION 'expire_stale_jobs failed';
  END IF;

  SELECT public.process_worker_no_shows(1800) INTO v_noshow_cnt;
  IF v_noshow_cnt < 1 OR (SELECT status FROM public.jobs WHERE id = v_job_ns_id) <> 'open'::public.job_status THEN
    RAISE EXCEPTION 'process_worker_no_shows failed to recycle job to open';
  END IF;

  SELECT * INTO v_ret_batch FROM public.collect_expired_retention_batch(90, 10) WHERE job_id = v_job_ret_id;
  IF v_ret_batch.job_id IS NULL OR array_length(v_ret_batch.object_keys, 1) <> 3 THEN
    RAISE EXCEPTION 'collect_expired_retention_batch unexpected: %', v_ret_batch;
  END IF;
  IF EXISTS (SELECT 1 FROM public.collect_expired_retention_batch(90, 10) WHERE job_id = v_job_open_d_id) THEN
    RAISE EXCEPTION 'Closed job with open dispute must not be queued for retention purge';
  END IF;

  SELECT public.finalize_expired_retention_batch(ARRAY[v_job_ret_id]) INTO v_ret_fin;
  IF v_ret_fin <> 1 THEN
    RAISE EXCEPTION 'finalize_expired_retention_batch failed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.job_messages WHERE job_id = v_job_ret_id) THEN
    RAISE EXCEPTION 'Old job_messages not deleted on retention purge';
  END IF;
  IF (SELECT location FROM public.incidents WHERE job_id = v_job_ret_id LIMIT 1) IS NOT NULL THEN
    RAISE EXCEPTION 'Incident location not nulled on retention purge';
  END IF;
END
$$;

-- Verify giggs_app direct writes on ops_audit_logs denied & RLS enforced
SET LOCAL ROLE giggs_app;

DO $$
BEGIN
  BEGIN
    INSERT INTO public.ops_audit_logs (actor_user_id, action, target_table)
    VALUES ('a0250000-0000-4000-8000-000000000001', 'hack', 'users');
    RAISE EXCEPTION 'giggs_app was allowed direct INSERT on ops_audit_logs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

ROLLBACK;
