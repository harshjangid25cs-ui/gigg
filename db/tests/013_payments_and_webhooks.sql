-- ============================================================
-- T12: Payments, Webhooks & State Ledger SQL tests
-- Covers:
--   1. create_payment_attempt() access control, state guard, pending reuse
--   2. record_webhook_event() + mark_webhook_event_processed() system-only guard & dedupe
--   3. apply_payment_failure() -> payment_failed + retry via Transition 24 (attempt_number = 2)
--   4. apply_payment_success() -> payments.status = 'paid', warranty_holds created,
--      payouts queued (worker_initial + society_admin_commission with deterministic keys),
--      job transitioned to paid_initial with warranty_expires_at = completed_at + 48h
--   5. Distinct-event duplicate apply_payment_success() returns 'already_paid' no-op;
--      create_payment_attempt() on paid job raises already_paid
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a      constant uuid := 'a1200000-0000-4000-8000-000000000001'::uuid;
  cust_b      constant uuid := 'a1200000-0000-4000-8000-000000000002'::uuid;
  worker_a    constant uuid := 'b1200000-0000-4000-8000-000000000001'::uuid;
  soc_admin_a constant uuid := 'c1200000-0000-4000-8000-000000000001'::uuid;

  sk_id       uuid;
  svc_id      uuid;
  soc_id      uuid;
  flat_id     uuid;
  drv_id      uuid;
  acct_id     uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,      'T12 Cust A',      '+916200000001'),
    (cust_b,      'T12 Cust B',      '+916200000002'),
    (worker_a,    'T12 Worker A',    '+916200000003'),
    (soc_admin_a, 'T12 Soc Admin A', '+916200000004');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_a, 'verified', 'kyc_t12_wa', 4.90, 15, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now());

  INSERT INTO public.payout_accounts (user_id, account_type, upi_vpa, is_default, is_verified)
  VALUES (worker_a, 'upi', 'worker12@upi', true, true)
  RETURNING id INTO acct_id;

  INSERT INTO public.skills (name) VALUES ('plumbing_t12') RETURNING id INTO sk_id;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES (worker_a, sk_id, 'heavy');
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (sk_id, 'Valve Replacement T12', 'standard', 120.00, 380.00, true)
  RETURNING id INTO svc_id;

  INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps)
  VALUES (
    'T12 Heights',
    '12 Society Ave',
    ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
    soc_admin_a,
    250
  )
  RETURNING id INTO soc_id;

  INSERT INTO public.flats (society_id, block, flat_number)
  VALUES (soc_id, 'B', '402')
  RETURNING id INTO flat_id;

  INSERT INTO public.society_members (user_id, flat_id, status, approved_by, approved_at)
  VALUES (cust_a, flat_id, 'approved', soc_admin_a, now());

  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
  VALUES (soc_id, sk_id, CURRENT_DATE + 1, 'tok_t12_drive', 'collecting', now() + interval '2 days')
  RETURNING id INTO drv_id;

  PERFORM pg_catalog.set_config('t12.svc_id', svc_id::text, true);
  PERFORM pg_catalog.set_config('t12.flat_id', flat_id::text, true);
  PERFORM pg_catalog.set_config('t12.drv_id', drv_id::text, true);
  PERFORM pg_catalog.set_config('t12.acct_id', acct_id::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'a1200000-0000-4000-8000-000000000001'::uuid;
  cust_b      constant uuid := 'a1200000-0000-4000-8000-000000000002'::uuid;
  worker_a    constant uuid := 'b1200000-0000-4000-8000-000000000001'::uuid;
  soc_admin_a constant uuid := 'c1200000-0000-4000-8000-000000000001'::uuid;
  svc_id      constant uuid := current_setting('t12.svc_id')::uuid;
  flat_id     constant uuid := current_setting('t12.flat_id')::uuid;
  drv_id      constant uuid := current_setting('t12.drv_id')::uuid;
  acct_id     constant uuid := current_setting('t12.acct_id')::uuid;

  j1          public.jobs%ROWTYPE;
  j_drv       public.jobs%ROWTYPE;
  p1          public.payments%ROWTYPE;
  p1_reuse    public.payments%ROWTYPE;
  p2          public.payments%ROWTYPE;
  p_drv       public.payments%ROWTYPE;
  wh_rec      record;
  wh_replay   record;
  app_res     record;
  hold_row    public.warranty_holds%ROWTYPE;
  payout_cnt  int;
  soc_payout  public.payouts%ROWTYPE;
  wrk_payout  public.payouts%ROWTYPE;
  after_key   text;
BEGIN
  -- 1. Create direct job & drive it to work_completed
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO j1 FROM public.create_job(svc_id, 77.6408, 12.9716, '12 T12 Direct St');

  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO j1 FROM public.claim_job(j1.id);
  SELECT * INTO j1 FROM public.transition_job(j1.id, 'arrived_on_site'::public.job_status, NULL);
  SELECT * INTO j1 FROM public.transition_job(j1.id, 'in_progress'::public.job_status, NULL);

  -- Cannot pay while in_progress
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.create_payment_attempt(j1.id);
    RAISE EXCEPTION 'Expected invalid_job_transition while in_progress';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_job_transition%' THEN RAISE; END IF;
  END;

  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  after_key := 'jobs/' || j1.id::text || '/after_photo/00000000-0000-4000-8000-000000000012.jpg';
  SELECT * INTO j1 FROM public.transition_job(
    j1.id,
    'work_completed'::public.job_status,
    jsonb_build_object('after_photo_path', after_key)
  );

  -- 2. Wrong role & non-owner customer denied
  BEGIN
    PERFORM * FROM public.create_payment_attempt(j1.id);
    RAISE EXCEPTION 'Expected 42501 for worker';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.create_payment_attempt(j1.id);
    RAISE EXCEPTION 'Expected 42501 for cust_b';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Non-system roles cannot invoke system-only webhook/ledger functions
  BEGIN
    PERFORM * FROM public.record_webhook_event('razorpay', 'evt_x', 'payment.captured', '{}'::jsonb);
    RAISE EXCEPTION 'Expected 42501 for customer calling record_webhook_event';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.apply_payment_success(gen_random_uuid(), 'pay_x', 48, NULL);
    RAISE EXCEPTION 'Expected 42501 for customer calling apply_payment_success';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.apply_payment_failure(gen_random_uuid(), 'pay_x', NULL);
    RAISE EXCEPTION 'Expected 42501 for customer calling apply_payment_failure';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. Customer creates attempt 1, attaches gateway_order_id, and pending reuse returns same row
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO p1 FROM public.create_payment_attempt(j1.id);
  IF p1.attempt_number <> 1 OR p1.status <> 'pending' THEN
    RAISE EXCEPTION 'Expected attempt 1 pending, got % %', p1.attempt_number, p1.status;
  END IF;
  IF p1.total_amount <> j1.base_price OR p1.society_admin_commission <> 0 THEN
    RAISE EXCEPTION 'Unexpected amount/commission on direct payment: % %', p1.total_amount, p1.society_admin_commission;
  END IF;
  IF p1.worker_initial_payout + p1.warranty_hold_amount + p1.platform_gross_fee <> p1.total_amount THEN
    RAISE EXCEPTION 'Split sum mismatch';
  END IF;

  SELECT * INTO p1 FROM public.set_payment_gateway_order_id(p1.id, 'order_t12_attempt_1');
  SELECT * INTO p1_reuse FROM public.create_payment_attempt(j1.id);
  IF p1_reuse.id <> p1.id OR p1_reuse.gateway_order_id <> 'order_t12_attempt_1' THEN
    RAISE EXCEPTION 'Pending reuse failed: % vs %', p1_reuse.id, p1.id;
  END IF;

  -- 4. System records failure webhook, applies payment failure -> payment_failed
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  SELECT * INTO wh_rec
    FROM public.record_webhook_event('razorpay', 'evt_fail_1', 'payment.failed', '{"id":"evt_fail_1"}'::jsonb);
  IF wh_rec.is_new IS DISTINCT FROM true OR wh_rec.already_processed IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Expected fresh webhook event';
  END IF;

  SELECT * INTO wh_replay
    FROM public.record_webhook_event('razorpay', 'evt_fail_1', 'payment.failed', '{"id":"evt_fail_1"}'::jsonb);
  IF wh_replay.is_new IS DISTINCT FROM false OR wh_replay.event_row_id <> wh_rec.event_row_id THEN
    RAISE EXCEPTION 'Expected deduplicated webhook event before processing';
  END IF;

  SELECT * INTO app_res FROM public.apply_payment_failure(NULL, 'pay_fail_1', 'order_t12_attempt_1');
  IF app_res.outcome <> 'failed' OR app_res.job_status <> 'payment_failed' THEN
    RAISE EXCEPTION 'Expected failed/payment_failed, got % %', app_res.outcome, app_res.job_status;
  END IF;
  PERFORM public.mark_webhook_event_processed(wh_rec.event_row_id);

  SELECT * INTO wh_replay
    FROM public.record_webhook_event('razorpay', 'evt_fail_1', 'payment.failed', '{"id":"evt_fail_1"}'::jsonb);
  IF wh_replay.is_new IS DISTINCT FROM false OR wh_replay.already_processed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Expected already_processed=true after mark_webhook_event_processed';
  END IF;

  -- 5. Customer retries -> Transition 24 payment_failed -> work_completed + attempt_number = 2
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO p2 FROM public.create_payment_attempt(j1.id);
  IF p2.attempt_number <> 2 OR p2.status <> 'pending' OR p2.id = p1.id THEN
    RAISE EXCEPTION 'Expected attempt 2 pending, got attempt=% status=%', p2.attempt_number, p2.status;
  END IF;
  SELECT * INTO p2 FROM public.set_payment_gateway_order_id(p2.id, 'order_t12_attempt_2');

  -- 6. System applies payment success + distinct-event duplicate no-op
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  SELECT * INTO app_res FROM public.apply_payment_success(p2.id, 'pay_succ_2', 48, 'order_t12_attempt_2');
  IF app_res.outcome <> 'applied' OR app_res.job_status <> 'paid_initial' THEN
    RAISE EXCEPTION 'Expected applied/paid_initial, got % %', app_res.outcome, app_res.job_status;
  END IF;

  SELECT * INTO app_res FROM public.apply_payment_success(p2.id, 'pay_succ_2', 48, 'order_t12_attempt_2');
  IF app_res.outcome <> 'already_paid' OR app_res.job_status <> 'paid_initial' THEN
    RAISE EXCEPTION 'Expected already_paid idempotent no-op, got % %', app_res.outcome, app_res.job_status;
  END IF;

  -- Verify job warranty_expires_at, warranty_holds, and worker_initial payout
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  SELECT * INTO j1 FROM public.jobs WHERE id = j1.id;
  IF j1.warranty_expires_at <> COALESCE(j1.completed_at, j1.warranty_expires_at - interval '48 hours') + interval '48 hours' THEN
    RAISE EXCEPTION 'warranty_expires_at mismatch';
  END IF;

  SELECT * INTO hold_row FROM public.warranty_holds WHERE job_id = j1.id;
  IF hold_row.payment_id <> p2.id OR hold_row.amount <> p2.warranty_hold_amount OR hold_row.status <> 'held' THEN
    RAISE EXCEPTION 'warranty_holds mismatch';
  END IF;

  SELECT COUNT(*)::int INTO payout_cnt FROM public.payouts WHERE payment_id = p2.id;
  IF payout_cnt <> 1 THEN
    RAISE EXCEPTION 'Expected strictly 1 payout on direct job, got %', payout_cnt;
  END IF;

  SELECT * INTO wrk_payout FROM public.payouts WHERE payment_id = p2.id;
  IF wrk_payout.payout_type <> 'worker_initial'
     OR wrk_payout.idempotency_key <> (p2.id::text || ':worker_initial')
     OR wrk_payout.payout_account_id <> acct_id THEN
    RAISE EXCEPTION 'Worker payout mismatch';
  END IF;

  -- Customer calling create_payment_attempt on paid job raises already_paid
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.create_payment_attempt(j1.id);
    RAISE EXCEPTION 'Expected already_paid on paid job';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'already_paid%' THEN RAISE; END IF;
  END;

  -- 7. Customer creates a drive booking while collecting
  SELECT * INTO j_drv FROM public.create_job(svc_id, 77.6408, 12.9716, NULL, flat_id, drv_id);
  PERFORM pg_catalog.set_config('t12.j_drv_id', j_drv.id::text, true);
END;
$$;

RESET ROLE;

UPDATE public.drives
   SET status               = 'assigned'::public.drive_status,
       claimed_by_worker_id = 'b1200000-0000-4000-8000-000000000001'::uuid,
       claimed_at           = now()
 WHERE id = current_setting('t12.drv_id')::uuid;

UPDATE public.jobs
   SET status     = 'assigned'::public.job_status,
       worker_id  = 'b1200000-0000-4000-8000-000000000001'::uuid,
       claimed_at = now()
 WHERE id = current_setting('t12.j_drv_id')::uuid;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'a1200000-0000-4000-8000-000000000001'::uuid;
  worker_a    constant uuid := 'b1200000-0000-4000-8000-000000000001'::uuid;
  soc_admin_a constant uuid := 'c1200000-0000-4000-8000-000000000001'::uuid;
  j_drv_id    constant uuid := current_setting('t12.j_drv_id')::uuid;

  p_drv       public.payments%ROWTYPE;
  app_res     record;
  soc_payout  public.payouts%ROWTYPE;
  payout_cnt  int;
  after_key   text;
BEGIN
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  PERFORM * FROM public.transition_job(j_drv_id, 'arrived_on_site'::public.job_status, NULL);
  PERFORM * FROM public.transition_job(j_drv_id, 'in_progress'::public.job_status, NULL);
  after_key := 'jobs/' || j_drv_id::text || '/after_photo/00000000-0000-4000-8000-000000000013.jpg';
  PERFORM * FROM public.transition_job(
    j_drv_id,
    'work_completed'::public.job_status,
    jsonb_build_object('after_photo_path', after_key)
  );

  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO p_drv FROM public.create_payment_attempt(j_drv_id);
  IF p_drv.society_admin_commission <= 0 THEN
    RAISE EXCEPTION 'Expected positive society_admin_commission on drive job, got %', p_drv.society_admin_commission;
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT * INTO app_res FROM public.apply_payment_success(p_drv.id, 'pay_drv_1', 48, NULL);
  IF app_res.outcome <> 'applied' OR app_res.job_status <> 'paid_initial' THEN
    RAISE EXCEPTION 'Expected drive capture applied, got % %', app_res.outcome, app_res.job_status;
  END IF;

  -- Verify worker_initial AND society_admin_commission payouts as society_admin
  PERFORM pg_catalog.set_config('app.user_id', soc_admin_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  SELECT * INTO soc_payout FROM public.payouts WHERE payment_id = p_drv.id;
  IF soc_payout.payout_type <> 'society_admin_commission'
     OR soc_payout.recipient_user_id <> soc_admin_a
     OR soc_payout.payout_account_id IS NOT NULL
     OR soc_payout.amount <> p_drv.society_admin_commission
     OR soc_payout.idempotency_key <> (p_drv.id::text || ':society_admin_commission') THEN
    RAISE EXCEPTION 'Society admin commission payout mismatch';
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT COUNT(*)::int INTO payout_cnt FROM public.payouts WHERE payment_id = p_drv.id;
  IF payout_cnt <> 1 THEN
    RAISE EXCEPTION 'Worker RLS should expose strictly 1 payout on society drive job, got %', payout_cnt;
  END IF;
END;
$$;

RESET ROLE;

DO $$
DECLARE
  v_total_payouts int;
BEGIN
  SELECT COUNT(*)::int
    INTO v_total_payouts
    FROM public.payouts p
    JOIN public.jobs j ON j.id = p.job_id
   WHERE j.drive_id = current_setting('t12.drv_id')::uuid;
  IF v_total_payouts <> 2 THEN
    RAISE EXCEPTION 'Expected 2 total payouts (worker_initial + society_admin_commission) on drive job, got %', v_total_payouts;
  END IF;
END;
$$;

ROLLBACK;
