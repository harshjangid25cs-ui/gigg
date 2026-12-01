-- ============================================================
-- T13: Payout Queue & Deterministic Idempotency SQL tests
-- Covers:
--   1. enqueue_payout() across all 4 payout_types + repeated-call idempotency (strictly 1 row)
--   2. Role/actor checks (42501 for non-system / non-super_admin)
--   3. claim_queued_payouts():
--      - Skips rows without verified payout_account_id cleanly
--      - Automatically binds newly verified default payout_accounts later
--      - Never double-claims 'processing', 'paid', or 'failed' rows
--   4. mark_payout_dispatch_result() & apply_payout_webhook():
--      - Stores provider_ref and settles processing -> paid / failed
--      - Terminal 'paid' monotonicity: late 'failed' / 'processing' calls are no-ops
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a      constant uuid := 'a1300000-0000-4000-8000-000000000001'::uuid;
  worker_a    constant uuid := 'b1300000-0000-4000-8000-000000000001'::uuid;
  rework_w    constant uuid := 'b1300000-0000-4000-8000-000000000002'::uuid;
  soc_admin_a constant uuid := 'c1300000-0000-4000-8000-000000000001'::uuid;

  sk_id       uuid;
  svc_id      uuid;
  soc_id      uuid;
  flat_id     uuid;
  drv_id      uuid;
  job_id      uuid;
  pay_id      uuid;
  claim_id    uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,      'T13 Cust A',      '+916300000001'),
    (worker_a,    'T13 Worker A',    '+916300000002'),
    (rework_w,    'T13 Rework W',    '+916300000003'),
    (soc_admin_a, 'T13 Soc Admin A', '+916300000004');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_a, 'verified', 'kyc_t13_wa', 4.90, 10, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
    (rework_w, 'verified', 'kyc_t13_rw', 4.80,  5, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now());

  -- Verified account for worker_a; soc_admin_a starts WITHOUT a verified payout account
  INSERT INTO public.payout_accounts
    (user_id, account_type, upi_vpa, provider_fund_account_id, is_default, is_verified)
  VALUES
    (worker_a, 'upi', 'worker13@upi', 'fa_t13_worker_1', true, true),
    (soc_admin_a, 'upi', 'socadmin13@upi', 'fa_t13_soc_unverified', true, false);

  INSERT INTO public.skills (name) VALUES ('carpenter_t13') RETURNING id INTO sk_id;
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
  VALUES (sk_id, 'Door Hinge T13', 'standard', 120.00, 380.00, true)
  RETURNING id INTO svc_id;

  INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps)
  VALUES ('T13 Enclave', '13 Society Rd', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, soc_admin_a, 200)
  RETURNING id INTO soc_id;

  INSERT INTO public.flats (society_id, block, flat_number)
  VALUES (soc_id, 'A', '101')
  RETURNING id INTO flat_id;

  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
  VALUES (soc_id, sk_id, CURRENT_DATE + 1, 'tok_t13_drive', 'assigned', now() + interval '2 days')
  RETURNING id INTO drv_id;

  INSERT INTO public.jobs (
    box_code, customer_id, worker_id, drive_id, flat_id, service_id,
    status, location, base_price, after_photo_path, claimed_at, completed_at
  ) VALUES (
    'T13-JOB-001', cust_a, worker_a, drv_id, flat_id, svc_id,
    'work_completed', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography,
    500.00, 'jobs/00000000-0000-4000-8000-000000000000/after_photo/00000000-0000-4000-8000-000000000001.jpg',
    now() - interval '1 hour', now() - interval '10 minutes'
  ) RETURNING id INTO job_id;

  INSERT INTO public.payments (
    job_id, attempt_number, total_amount,
    worker_initial_payout, warranty_hold_amount, platform_gross_fee, society_admin_commission,
    status
  ) VALUES (
    job_id, 1, 500.00,
    400.00, 40.00, 60.00, 10.00,
    'pending'
  ) RETURNING id INTO pay_id;

  INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason, status, rework_cost)
  VALUES (job_id, rework_w, 'Rework test T13', 'approved', 40.00)
  RETURNING id INTO claim_id;

  PERFORM pg_catalog.set_config('t13.job_id', job_id::text, true);
  PERFORM pg_catalog.set_config('t13.pay_id', pay_id::text, true);
  PERFORM pg_catalog.set_config('t13.claim_id', claim_id::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a      constant uuid := 'a1300000-0000-4000-8000-000000000001'::uuid;
  worker_a    constant uuid := 'b1300000-0000-4000-8000-000000000001'::uuid;
  rework_w    constant uuid := 'b1300000-0000-4000-8000-000000000002'::uuid;
  soc_admin_a constant uuid := 'c1300000-0000-4000-8000-000000000001'::uuid;
  job_id      constant uuid := current_setting('t13.job_id')::uuid;
  pay_id      constant uuid := current_setting('t13.pay_id')::uuid;
  claim_id    constant uuid := current_setting('t13.claim_id')::uuid;

  app_res     record;
  enq1        record;
  enq2        record;
  hold_enq    record;
  rew_enq     record;
  claim1      record;
  claim2      record;
  disp_res    record;
  wh_res      record;
  cnt         int;
BEGIN
  -- 1. Non-system roles cannot call enqueue_payout, claim_queued_payouts, mark_payout_dispatch_result, or apply_payout_webhook
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM * FROM public.enqueue_payout(job_id, 'worker_initial', worker_a, 400.00, pay_id, NULL);
    RAISE EXCEPTION 'Expected 42501 for worker calling enqueue_payout';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.claim_queued_payouts(10);
    RAISE EXCEPTION 'Expected 42501 for worker calling claim_queued_payouts';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.apply_payout_webhook(gen_random_uuid(), 'pout_x', 'paid', NULL);
    RAISE EXCEPTION 'Expected 42501 for worker calling apply_payout_webhook';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.mark_payout_dispatch_result(gen_random_uuid(), 'failed', NULL);
    RAISE EXCEPTION 'Expected 42501 for customer calling mark_payout_dispatch_result';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. System mode: apply_payment_success queues worker_initial & society_admin_commission via enqueue_payout()
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  SELECT * INTO app_res FROM public.apply_payment_success(pay_id, 'pay_t13_1', 48, NULL);
  IF app_res.outcome <> 'applied' OR app_res.job_status <> 'paid_initial' THEN
    RAISE EXCEPTION 'Expected applied/paid_initial, got % %', app_res.outcome, app_res.job_status;
  END IF;

  -- Repeating enqueue_payout for all 4 types creates ZERO duplicates
  SELECT * INTO enq1 FROM public.enqueue_payout(job_id, 'worker_initial', worker_a, 400.00, pay_id, NULL);
  IF enq1.created IS DISTINCT FROM false OR enq1.idempotency_key <> (pay_id::text || ':worker_initial') THEN
    RAISE EXCEPTION 'Expected deduplicated worker_initial payout, got created=% key=%', enq1.created, enq1.idempotency_key;
  END IF;

  SELECT * INTO enq2 FROM public.enqueue_payout(job_id, 'society_admin_commission', soc_admin_a, 10.00, pay_id, NULL);
  IF enq2.created IS DISTINCT FROM false OR enq2.idempotency_key <> (pay_id::text || ':society_admin_commission') THEN
    RAISE EXCEPTION 'Expected deduplicated society_admin_commission payout';
  END IF;

  SELECT * INTO hold_enq FROM public.enqueue_payout(job_id, 'warranty_hold_release', worker_a, 40.00, pay_id, NULL);
  IF hold_enq.created IS DISTINCT FROM true OR hold_enq.idempotency_key <> (pay_id::text || ':warranty_hold_release') THEN
    RAISE EXCEPTION 'Expected fresh warranty_hold_release payout';
  END IF;
  SELECT * INTO hold_enq FROM public.enqueue_payout(job_id, 'warranty_hold_release', worker_a, 40.00, pay_id, NULL);
  IF hold_enq.created IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Expected duplicate warranty_hold_release enqueue_payout to return created=false';
  END IF;

  SELECT * INTO rew_enq FROM public.enqueue_payout(job_id, 'rework_worker', rework_w, 40.00, NULL, claim_id);
  IF rew_enq.created IS DISTINCT FROM true OR rew_enq.idempotency_key <> (claim_id::text || ':rework_worker') THEN
    RAISE EXCEPTION 'Expected fresh rework_worker payout';
  END IF;
  SELECT * INTO rew_enq FROM public.enqueue_payout(job_id, 'rework_worker', rework_w, 40.00, NULL, claim_id);
  IF rew_enq.created IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Expected duplicate rework_worker enqueue_payout to return created=false';
  END IF;

  -- 3. claim_queued_payouts() claims verified worker_a payouts (worker_initial + warranty_hold_release = 2)
  --    and skips unverified soc_admin_a + rework_w (skipped_unverified = 2)
  SELECT * INTO claim1 FROM public.claim_queued_payouts(20);
  IF jsonb_array_length(claim1.claimed) <> 2 THEN
    RAISE EXCEPTION 'Expected 2 claimed payouts for verified worker_a, got %', jsonb_array_length(claim1.claimed);
  END IF;
  IF claim1.skipped_unverified <> 2 THEN
    RAISE EXCEPTION 'Expected 2 skipped_unverified rows (soc_admin_a + rework_w), got %', claim1.skipped_unverified;
  END IF;
  IF (claim1.claimed->0->>'provider_fund_account_id') <> 'fa_t13_worker_1' THEN
    RAISE EXCEPTION 'Expected server fund_account_id fa_t13_worker_1, got %', claim1.claimed->0->>'provider_fund_account_id';
  END IF;

  -- Second claim_queued_payouts immediately returns 0 (no double-claim of processing rows)
  SELECT * INTO claim2 FROM public.claim_queued_payouts(20);
  IF jsonb_array_length(claim2.claimed) <> 0 THEN
    RAISE EXCEPTION 'Expected 0 claimed rows on repeat claim_queued_payouts, got %', jsonb_array_length(claim2.claimed);
  END IF;

  -- 4. Dispatch result + webhook settlement + terminal 'paid' monotonicity
  SELECT * INTO disp_res FROM public.mark_payout_dispatch_result(enq1.payout_id, 'processing', 'pout_t13_worker_1');
  IF disp_res.outcome <> 'updated' OR disp_res.status <> 'processing' OR disp_res.provider_ref <> 'pout_t13_worker_1' THEN
    RAISE EXCEPTION 'Unexpected mark_payout_dispatch_result outcome';
  END IF;

  SELECT * INTO wh_res FROM public.apply_payout_webhook(NULL, 'pout_t13_worker_1', 'paid', NULL);
  IF wh_res.outcome <> 'settled_paid' OR wh_res.status <> 'paid' THEN
    RAISE EXCEPTION 'Expected settled_paid, got % %', wh_res.outcome, wh_res.status;
  END IF;

  -- Late/out-of-order 'failed' webhook or dispatch result CANNOT downgrade 'paid'
  SELECT * INTO wh_res FROM public.apply_payout_webhook(enq1.payout_id, 'pout_t13_worker_1', 'failed', NULL);
  IF wh_res.outcome <> 'already_paid' OR wh_res.status <> 'paid' THEN
    RAISE EXCEPTION 'Expected terminal paid monotonicity on apply_payout_webhook, got % %', wh_res.outcome, wh_res.status;
  END IF;
  SELECT * INTO disp_res FROM public.mark_payout_dispatch_result(enq1.payout_id, 'failed', NULL);
  IF disp_res.outcome <> 'already_paid' OR disp_res.status <> 'paid' THEN
    RAISE EXCEPTION 'Expected terminal paid monotonicity on mark_payout_dispatch_result, got % %', disp_res.outcome, disp_res.status;
  END IF;

  -- Hold release failed payout stays failed and untouched on subsequent claim_queued_payouts
  SELECT * INTO wh_res FROM public.apply_payout_webhook(hold_enq.payout_id, 'pout_t13_hold_fail', 'failed', NULL);
  IF wh_res.outcome <> 'settled_failed' OR wh_res.status <> 'failed' THEN
    RAISE EXCEPTION 'Expected settled_failed on hold_enq, got % %', wh_res.outcome, wh_res.status;
  END IF;
END;
$$;

RESET ROLE;

-- Verify soc_admin_a getting a verified payout account allows automatic bind & claim
UPDATE public.payout_accounts
   SET is_verified = true,
       provider_fund_account_id = 'fa_t13_soc_verified'
 WHERE user_id = 'c1300000-0000-4000-8000-000000000001'::uuid;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  soc_claim record;
BEGIN
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  SELECT * INTO soc_claim FROM public.claim_queued_payouts(20);
  IF jsonb_array_length(soc_claim.claimed) <> 1
     OR (soc_claim.claimed->0->>'payout_type') <> 'society_admin_commission'
     OR (soc_claim.claimed->0->>'provider_fund_account_id') <> 'fa_t13_soc_verified'
     OR soc_claim.skipped_unverified <> 1 THEN
    RAISE EXCEPTION 'Expected soc_admin_a payout bound and claimed cleanly, got claimed=% skipped=%',
      soc_claim.claimed, soc_claim.skipped_unverified;
  END IF;
END;
$$;

ROLLBACK;
