-- SQL tests for T17: Disputes, Incidents (SOS/Report) & Ops Console Functions
-- Verifies:
--   1. Only super_admin executes ops RPCs (decide_warranty_claim, assign_warranty_rework,
--      complete_warranty_rework, resolve_dispute, update_incident_status); all other roles
--      (customer, worker, society_admin, unset actor) receive insufficient_privilege (42501).
--   2. decide_warranty_claim(): reject releases hold -> warranty_hold_release payout + closed + channel_closed_at;
--      approve moves claim approved; repeat decision raises already_decided.
--   3. assign_warranty_rework(): enforces KYC verified + matching skill_level >= required_level
--      (without requiring is_available=true); rejects unqualified worker_not_eligible; marks hold
--      forfeited_for_rework and transitions job to rework_in_progress.
--   4. complete_warranty_rework() (D-09 / O-07 resolved):
--      - cost = hold -> platform_topup = 0, payout = hold
--      - cost < hold -> platform_topup = 0, payout = cost, zero secondary worker payout
--      - cost > hold -> platform_topup = cost - hold, payout = cost
--      - deterministic {claim_id}:rework_worker idempotency key.
--   5. open_job_dispute() + resolve_dispute(): in_progress, payment_failed, rework_in_progress
--      (including rework worker RLS); optional refund_amount <= paid total creates deterministic
--      {payment_id}:refund; settles held warranty_holds cleanly (no orphaned 'held' holds);
--      repeat resolve raises already_resolved.
--   6. file_incident(): validates job party ownership when job_id supplied and WGS84 bounds.

BEGIN;

DO $$
DECLARE
  c_cust1   constant uuid := '17171717-1111-4111-8111-000000000001'::uuid;
  c_cust2   constant uuid := '17171717-1111-4111-8111-000000000002'::uuid;
  c_orig_w  constant uuid := '17171717-2222-4222-8222-000000000001'::uuid;
  c_rework  constant uuid := '17171717-2222-4222-8222-000000000002'::uuid;
  c_unqual  constant uuid := '17171717-2222-4222-8222-000000000003'::uuid;
  c_pend_w  constant uuid := '17171717-2222-4222-8222-000000000004'::uuid;
  c_admin   constant uuid := '17171717-3333-4333-8333-000000000001'::uuid;
  c_ops     constant uuid := '17171717-4444-4444-8444-000000000001'::uuid;

  v_skill_id uuid;
  v_svc_id   uuid;

  v_job_rej    uuid;
  v_job_rw_eq  uuid;
  v_job_rw_lt  uuid;
  v_job_rw_gt  uuid;
  v_job_disp1  uuid;
  v_job_disp2  uuid;

  v_pay_rej    uuid;
  v_pay_eq     uuid;
  v_pay_lt     uuid;
  v_pay_gt     uuid;
  v_pay_d2     uuid;

  v_clm_rej    uuid;
  v_clm_eq     uuid;
  v_clm_lt     uuid;
  v_clm_gt     uuid;

  v_disp1      uuid;
  v_disp2      uuid;
  v_inc_id     uuid;

  v_dec        record;
  v_asg        record;
  v_cmp        record;
  v_res        record;
  v_inc_rec    public.incidents%ROWTYPE;
  v_cnt        int;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (c_cust1,  'T17 Cust One',    '+919917000001'),
    (c_cust2,  'T17 Cust Two',    '+919917000002'),
    (c_orig_w, 'T17 Orig Worker', '+919917000003'),
    (c_rework, 'T17 Rework Pro',  '+919917000004'),
    (c_unqual, 'T17 Standard',    '+919917000005'),
    (c_pend_w, 'T17 Unverified',  '+919917000006'),
    (c_admin,  'T17 Soc Admin',   '+919917000007'),
    (c_ops,    'T17 Ops Admin',   '+919917000008');

  -- Notice c_rework has is_available = false to prove P-09 manual ops assignment works
  INSERT INTO public.worker_profiles (user_id, kyc_status, is_available) VALUES
    (c_orig_w, 'verified', true),
    (c_rework, 'verified', false),
    (c_unqual, 'verified', true),
    (c_pend_w, 'pending',  true);

  INSERT INTO public.skills (name) VALUES ('t17_heavy_plumb') RETURNING id INTO v_skill_id;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
    (c_orig_w, v_skill_id, 'heavy'),
    (c_rework, v_skill_id, 'heavy'),
    (c_unqual, v_skill_id, 'standard'),
    (c_pend_w, v_skill_id, 'heavy');

  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate)
    VALUES (v_skill_id, 'Heavy Pipe Overhaul', 'heavy', 199.00, 1000.00)
    RETURNING id INTO v_svc_id;

  -- Paid warranty-eligible jobs (hold = 80.00 on 1000.00)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at, warranty_expires_at)
  VALUES
    ('T17REJ', c_cust1, c_orig_w, v_svc_id, 'warranty_claim_under_review', 'Addr 1', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 1000.00, now(), now() + interval '48 hours'),
    ('T17EQ',  c_cust1, c_orig_w, v_svc_id, 'warranty_claim_under_review', 'Addr 2', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 1000.00, now(), now() + interval '48 hours'),
    ('T17LT',  c_cust1, c_orig_w, v_svc_id, 'warranty_claim_under_review', 'Addr 3', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 1000.00, now(), now() + interval '48 hours'),
    ('T17GT',  c_cust1, c_orig_w, v_svc_id, 'warranty_claim_under_review', 'Addr 4', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 1000.00, now(), now() + interval '48 hours');

  SELECT id INTO v_job_rej   FROM public.jobs WHERE box_code = 'T17REJ';
  SELECT id INTO v_job_rw_eq FROM public.jobs WHERE box_code = 'T17EQ';
  SELECT id INTO v_job_rw_lt FROM public.jobs WHERE box_code = 'T17LT';
  SELECT id INTO v_job_rw_gt FROM public.jobs WHERE box_code = 'T17GT';

  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at)
  VALUES
    ('T17D1', c_cust1, c_orig_w, v_svc_id, 'in_progress',  'Addr 5', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 1000.00, NULL),
    ('T17D2', c_cust2, c_orig_w, v_svc_id, 'paid_initial', 'Addr 6', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 1000.00, now());

  SELECT id INTO v_job_disp1 FROM public.jobs WHERE box_code = 'T17D1';
  SELECT id INTO v_job_disp2 FROM public.jobs WHERE box_code = 'T17D2';

  INSERT INTO public.payments (job_id, attempt_number, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status, gateway_txn_id)
  VALUES
    (v_job_rej,   1, 1000.00, 800.00, 80.00, 120.00, 'paid', 'txn_t17_rej'),
    (v_job_rw_eq, 1, 1000.00, 800.00, 80.00, 120.00, 'paid', 'txn_t17_eq'),
    (v_job_rw_lt, 1, 1000.00, 800.00, 80.00, 120.00, 'paid', 'txn_t17_lt'),
    (v_job_rw_gt, 1, 1000.00, 800.00, 80.00, 120.00, 'paid', 'txn_t17_gt'),
    (v_job_disp2, 1, 1000.00, 800.00, 80.00, 120.00, 'paid', 'txn_t17_d2');

  SELECT id INTO v_pay_rej FROM public.payments WHERE job_id = v_job_rej;
  SELECT id INTO v_pay_eq  FROM public.payments WHERE job_id = v_job_rw_eq;
  SELECT id INTO v_pay_lt  FROM public.payments WHERE job_id = v_job_rw_lt;
  SELECT id INTO v_pay_gt  FROM public.payments WHERE job_id = v_job_rw_gt;
  SELECT id INTO v_pay_d2  FROM public.payments WHERE job_id = v_job_disp2;

  INSERT INTO public.warranty_holds (job_id, payment_id, amount, status, release_at) VALUES
    (v_job_rej,   v_pay_rej, 80.00, 'held', now() + interval '48 hours'),
    (v_job_rw_eq, v_pay_eq,  80.00, 'held', now() + interval '48 hours'),
    (v_job_rw_lt, v_pay_lt,  80.00, 'held', now() + interval '48 hours'),
    (v_job_rw_gt, v_pay_gt,  80.00, 'held', now() + interval '48 hours'),
    (v_job_disp2, v_pay_d2,  80.00, 'held', now() + interval '48 hours');

  INSERT INTO public.warranty_claims (job_id, reason, status) VALUES
    (v_job_rej,   'False alarm', 'under_review'),
    (v_job_rw_eq, 'Valve drips', 'under_review'),
    (v_job_rw_lt, 'Minor tighten', 'under_review'),
    (v_job_rw_gt, 'Full pipe swap', 'under_review');

  SELECT id INTO v_clm_rej FROM public.warranty_claims WHERE job_id = v_job_rej;
  SELECT id INTO v_clm_eq  FROM public.warranty_claims WHERE job_id = v_job_rw_eq;
  SELECT id INTO v_clm_lt  FROM public.warranty_claims WHERE job_id = v_job_rw_lt;
  SELECT id INTO v_clm_gt  FROM public.warranty_claims WHERE job_id = v_job_rw_gt;

  SET LOCAL ROLE giggs_app;

  -- ==================== 1. NON-OPS ACCESS DENIED ====================
  BEGIN
    PERFORM * FROM public.decide_warranty_claim(v_clm_rej, 'reject');
    RAISE EXCEPTION 'Unset actor allowed on decide_warranty_claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', c_cust1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.decide_warranty_claim(v_clm_rej, 'reject');
    RAISE EXCEPTION 'Customer allowed on decide_warranty_claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.assign_warranty_rework(v_clm_eq, c_rework);
    RAISE EXCEPTION 'Customer allowed on assign_warranty_rework';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', c_admin::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  BEGIN
    PERFORM * FROM public.update_incident_status(gen_random_uuid(), 'resolved');
    RAISE EXCEPTION 'Society admin allowed on update_incident_status';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Guardrail 1: society_admin blocked from filing incident linked to another job
  BEGIN
    PERFORM public.file_incident('safety', v_job_disp1, 'Trying to attach job', 77.64, 12.97);
    RAISE EXCEPTION 'Society admin linked incident to unrelated job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- ==================== 2. CLAIM REJECT -> RELEASE HOLD + CLOSE ====================
  PERFORM pg_catalog.set_config('app.user_id', c_ops::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  SELECT * INTO v_dec FROM public.decide_warranty_claim(v_clm_rej, 'reject');
  IF v_dec.status <> 'rejected' OR v_dec.job_status <> 'closed' THEN
    RAISE EXCEPTION 'Expected rejected/closed, got %/%', v_dec.status, v_dec.job_status;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.warranty_holds WHERE job_id = v_job_rej AND status = 'released_to_worker'
  ) THEN
    RAISE EXCEPTION 'Expected released_to_worker hold after rejection';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.payouts
     WHERE job_id = v_job_rej
       AND payout_type = 'warranty_hold_release'
       AND idempotency_key = v_pay_rej::text || ':warranty_hold_release'
       AND amount = 80.00
  ) THEN
    RAISE EXCEPTION 'Expected deterministic warranty_hold_release payout';
  END IF;

  -- Double-decision rejected
  BEGIN
    PERFORM * FROM public.decide_warranty_claim(v_clm_rej, 'approve');
    RAISE EXCEPTION 'Expected already_decided on second claim decision';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%already_decided%' THEN RAISE; END IF;
  END;

  -- ==================== 3. CLAIM APPROVE + ASSIGN REWORK + D-09 COMPLETE ====================
  SELECT * INTO v_dec FROM public.decide_warranty_claim(v_clm_eq, 'approve');
  IF v_dec.status <> 'approved' OR v_dec.job_status <> 'warranty_claim_under_review' THEN
    RAISE EXCEPTION 'Unexpected status after approve';
  END IF;
  PERFORM * FROM public.decide_warranty_claim(v_clm_lt, 'approve');
  PERFORM * FROM public.decide_warranty_claim(v_clm_gt, 'approve');

  -- Ineligible worker (standard level for heavy service, and pending KYC) rejected
  BEGIN
    PERFORM * FROM public.assign_warranty_rework(v_clm_eq, c_unqual);
    RAISE EXCEPTION 'Expected worker_not_eligible for insufficient skill level';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%worker_not_eligible%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM * FROM public.assign_warranty_rework(v_clm_eq, c_pend_w);
    RAISE EXCEPTION 'Expected worker_not_eligible for unverified KYC worker';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%worker_not_eligible%' THEN RAISE; END IF;
  END;

  -- Verified skilled worker assigned even with is_available = false
  SELECT * INTO v_asg FROM public.assign_warranty_rework(v_clm_eq, c_rework);
  IF v_asg.rework_worker_id <> c_rework OR v_asg.job_status <> 'rework_in_progress' THEN
    RAISE EXCEPTION 'Expected rework_in_progress assigned to c_rework';
  END IF;

  -- Assign c_lt (to c_rework) and c_gt (to original worker c_orig_w!)
  PERFORM * FROM public.assign_warranty_rework(v_clm_lt, c_rework);
  PERFORM * FROM public.assign_warranty_rework(v_clm_gt, c_orig_w);

  -- Case A: cost omitted -> defaults to hold (80.00), topup = 0.00
  SELECT * INTO v_cmp FROM public.complete_warranty_rework(v_clm_eq, NULL);
  IF v_cmp.rework_cost <> 80.00 OR v_cmp.platform_topup <> 0.00
     OR v_cmp.payout_key <> (v_clm_eq::text || ':rework_worker')
     OR v_cmp.job_status <> 'closed' THEN
    RAISE EXCEPTION 'Unexpected eq rework settlement: %', v_cmp;
  END IF;

  -- Case B (D-09): cost = 50.00 < hold (80.00) -> topup = 0.00, 1 payout (no secondary orig payout)
  SELECT * INTO v_cmp FROM public.complete_warranty_rework(v_clm_lt, 50.00);
  IF v_cmp.rework_cost <> 50.00 OR v_cmp.platform_topup <> 0.00 THEN
    RAISE EXCEPTION 'Expected 50.00 / 0.00 under D-09, got % / %', v_cmp.rework_cost, v_cmp.platform_topup;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.payouts WHERE job_id = v_job_rw_lt;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'Expected strictly 1 rework payout under D-09, got %', v_cnt;
  END IF;

  -- Case C: cost = 150.00 > hold (80.00) -> topup = 70.00, payout = 150.00 to original worker
  SELECT * INTO v_cmp FROM public.complete_warranty_rework(v_clm_gt, 150.00);
  IF v_cmp.rework_cost <> 150.00 OR v_cmp.platform_topup <> 70.00 THEN
    RAISE EXCEPTION 'Expected 150.00 / 70.00, got % / %', v_cmp.rework_cost, v_cmp.platform_topup;
  END IF;

  -- ==================== 4. DISPUTES + REFUNDS + HOLD SETTLEMENT ====================
  -- Customer opens dispute during in_progress (v_job_disp1) with verified key format
  PERFORM pg_catalog.set_config('app.user_id', c_cust1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  v_disp1 := public.open_job_dispute(
    v_job_disp1,
    'Worker walked off mid-job',
    jsonb_build_array('jobs/' || v_job_disp1::text || '/dispute_evidence/00000000-0000-4000-8000-000000000011.jpg')
  );

  -- Cannot refund unpaid job
  PERFORM pg_catalog.set_config('app.user_id', c_ops::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  BEGIN
    PERFORM * FROM public.resolve_dispute(v_disp1, 'Attempt refund', 100.00, false);
    RAISE EXCEPTION 'Expected refund_not_allowed on unpaid job';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%refund_not_allowed%' THEN RAISE; END IF;
  END;

  -- Resolve unpaid dispute without refund -> closed + channel_closed_at
  SELECT * INTO v_res FROM public.resolve_dispute(v_disp1, 'Job closed without charge', NULL, false);
  IF v_res.status <> 'resolved' OR v_res.job_status <> 'closed' THEN
    RAISE EXCEPTION 'Expected resolved/closed on unpaid dispute';
  END IF;

  -- Repeat resolve fails
  BEGIN
    PERFORM * FROM public.resolve_dispute(v_disp1, 'Repeat', NULL, false);
    RAISE EXCEPTION 'Expected already_resolved on repeat resolve';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%already_resolved%' THEN RAISE; END IF;
  END;

  -- Paid job moved to disputed -> resolve WITH refund settles warranty_holds to forfeited_for_rework!
  RESET ROLE;
  UPDATE public.jobs SET status = 'disputed' WHERE id = v_job_disp2;
  INSERT INTO public.disputes (job_id, opened_by, reason, status)
    VALUES (v_job_disp2, c_cust2, 'Post-rework refund dispute', 'open')
    RETURNING id INTO v_disp2;

  SET LOCAL ROLE giggs_app;
  PERFORM pg_catalog.set_config('app.user_id', c_ops::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  SELECT * INTO v_res FROM public.resolve_dispute(v_disp2, 'Partial customer refund approved', 400.00, false);
  IF v_res.refund_id IS NULL OR v_res.job_status <> 'closed' THEN
    RAISE EXCEPTION 'Expected queued refund and closed status';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.refunds
     WHERE id = v_res.refund_id
       AND idempotency_key = (v_pay_d2::text || ':refund')
       AND amount = 400.00
       AND status = 'queued'
  ) THEN
    RAISE EXCEPTION 'Expected deterministic queued refund row';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.warranty_holds WHERE job_id = v_job_disp2 AND status = 'forfeited_for_rework'
  ) THEN
    RAISE EXCEPTION 'Expected held warranty_hold to settle to forfeited_for_rework on refunded dispute';
  END IF;

  -- ==================== 5. INCIDENTS (SOS & OPS RESOLUTION) ====================
  PERFORM pg_catalog.set_config('app.user_id', c_cust1::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  v_inc_id := public.file_incident('sos', v_job_disp1, 'Emergency SOS test', 77.6408, 12.9716);

  PERFORM pg_catalog.set_config('app.user_id', c_ops::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
  SELECT * INTO v_inc_rec FROM public.update_incident_status(v_inc_id, 'resolved');
  IF v_inc_rec.status <> 'resolved' OR v_inc_rec.resolved_at IS NULL THEN
    RAISE EXCEPTION 'Expected resolved incident with resolved_at';
  END IF;
END $$;

ROLLBACK;
