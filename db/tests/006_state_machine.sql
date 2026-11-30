-- ============================================================
-- T04: State-machine transition tests
-- Covers: transition_job(), log_job_status_change() trigger,
--         job_events append-only enforcement.
-- All fixtures seeded as owner and all assertions run under
-- giggs_app inside one transaction that is rolled back.
-- ============================================================

BEGIN;

DO $$
DECLARE
  -- ---- Actor UUIDs ----
  cust_a   constant uuid := 'a0000000-0000-4000-8000-000000000001'::uuid;
  cust_b   constant uuid := 'a0000000-0000-4000-8000-000000000002'::uuid;
  worker_a constant uuid := 'b0000000-0000-4000-8000-000000000001'::uuid;
  worker_b constant uuid := 'b0000000-0000-4000-8000-000000000002'::uuid;
  rework_w constant uuid := 'b0000000-0000-4000-8000-000000000003'::uuid;
  ops_u    constant uuid := 'c0000000-0000-4000-8000-000000000001'::uuid;

  -- ---- Catalog UUIDs ----
  skill_id uuid;
  svc_id   uuid;

  -- ---- Society / flat / drive UUIDs ----
  soc_id   uuid;
  flat_id  uuid;
  drive_id uuid;

  -- ---- Job UUIDs for positive tests ----
  job_queued    uuid;   -- T5: queued_for_drive -> cancelled_by_customer
  job_open      uuid;   -- T8: open -> cancelled_by_customer
  job_assigned  uuid;   -- T9: assigned -> arrived_on_site, then T16: -> in_progress
  job_assign_d  uuid;   -- T10: assigned (drive) -> cancelled_by_customer
  job_assign_d2 uuid;   -- T12: assigned (drive) -> cancelled_by_worker
  job_t11       uuid;   -- T11: assigned (on-demand) -> open
  job_t17       uuid;   -- T17: in_progress -> price_revision_pending
  job_prpend    uuid;   -- T18: price_revision_pending -> in_progress (approved)
  job_t19       uuid;   -- T19: price_revision_pending -> work_completed (rejected)
  job_inprog    uuid;   -- T20: in_progress -> work_completed (with photo)
  job_t21       uuid;   -- T21: in_progress -> disputed
  job_payfail   uuid;   -- T24: payment_failed -> work_completed
  job_t25       uuid;   -- T25: payment_failed -> disputed
  job_rework    uuid;   -- T31: rework_in_progress -> disputed (original worker)
  job_t31b      uuid;   -- T31B: rework_in_progress -> disputed (rework worker)

  -- ---- Job UUIDs for negative tests ----
  job_wcomp     uuid;   -- NEG1: work_completed -> open (invalid pair)
  job_closed    uuid;   -- NEG2: closed -> open (terminal)
  job_neg3      uuid;   -- NEG3: assigned -> arrived_on_site by customer (wrong role)
  job_cust_a    uuid;   -- NEG4: open -> cancelled_by_customer by cust_b (wrong ownership)
  job_wa        uuid;   -- NEG5: assigned -> arrived_on_site by worker_b (wrong ownership)
  job_drv_ne    uuid;   -- NEG6: assigned (drive) -> open (guard fail)
  job_nopend    uuid;   -- NEG7: in_progress -> price_revision_pending (no revision)
  job_inprog2   uuid;   -- NEG8: in_progress -> work_completed (no photo)
  job_unset     uuid;   -- NEG9: open -> cancelled_by_customer with unset actor
  job_ne_rsv    uuid;   -- NEG13: open -> assigned via transition_job (reserved)

  -- ---- Downstream fixture UUIDs ----
  rev_id      uuid;
  rev19_id    uuid;
  dispute_id  uuid;
  dis21_id    uuid;
  dis25_id    uuid;
  wclaim_id   uuid;
  wc31b_id    uuid;
  dis31b_id   uuid;

  -- ---- Verification vars ----
  ev_count    int;
  before_ev   int;
  ev_from     public.job_status;
  ev_to       public.job_status;
  ev_actor    uuid;
  ev_meta     jsonb;
  res         public.jobs%ROWTYPE;
BEGIN

  -- ==========================================================
  -- SECTION 0: Seed fixtures (running as owner before role switch)
  -- ==========================================================
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,   'Cust Alpha SM',   '+918800000001'),
    (cust_b,   'Cust Beta SM',    '+918800000002'),
    (worker_a, 'Worker Alpha SM', '+918800000003'),
    (worker_b, 'Worker Beta SM',  '+918800000004'),
    (rework_w, 'Rework Worker SM','+918800000005'),
    (ops_u,    'Ops SM',          '+918800000006');

  INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, is_available) VALUES
    (worker_a, 'verified', 'kyc_sm_wa', true),
    (worker_b, 'verified', 'kyc_sm_wb', true),
    (rework_w, 'verified', 'kyc_sm_rw', true);

  INSERT INTO public.skills (name) VALUES ('electrician_sm') RETURNING id INTO skill_id;
  INSERT INTO public.services (skill_id, name, visit_fee, base_rate)
    VALUES (skill_id, 'Fan Install SM', 150.00, 600.00) RETURNING id INTO svc_id;

  INSERT INTO public.societies (name, address, location, admin_user_id)
    VALUES ('SM Society', 'SM Nagar', ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, ops_u)
    RETURNING id INTO soc_id;
  INSERT INTO public.flats (society_id, block, flat_number)
    VALUES (soc_id, 'SM', '001') RETURNING id INTO flat_id;
  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
    VALUES (soc_id, skill_id, current_date + 7, 'sm_drv_tok', 'assigned', now() + interval '7 days')
    RETURNING id INTO drive_id;

  -- 1. job_queued (T5)
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('SMQD001', cust_a, svc_id, 'queued_for_drive', 'SM Addr 1',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now() + interval '2 hours')
    RETURNING id INTO job_queued;

  -- 2. job_open (T8)
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('SMOP001', cust_a, svc_id, 'open', 'SM Addr 2',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now() + interval '2 hours')
    RETURNING id INTO job_open;

  -- 3. job_assigned (T9, T16)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, claimed_at, expires_at)
    VALUES ('SMAS001', cust_a, worker_a, svc_id, 'assigned', 'SM Addr 3',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), now() + interval '2 hours')
    RETURNING id INTO job_assigned;

  -- 4. job_assign_d (T10)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, drive_id, flat_id, service_id, status, location, base_price, claimed_at)
    VALUES ('SMASD01', cust_a, worker_a, drive_id, flat_id, svc_id, 'assigned',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now())
    RETURNING id INTO job_assign_d;

  -- 5. job_assign_d2 (T12)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, drive_id, flat_id, service_id, status, location, base_price, claimed_at)
    VALUES ('SMASD02', cust_a, worker_a, drive_id, flat_id, svc_id, 'assigned',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now())
    RETURNING id INTO job_assign_d2;

  -- 6. job_t11 (T11)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, claimed_at, expires_at)
    VALUES ('SMT11', cust_a, worker_a, svc_id, 'assigned', 'SM T11',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), now() + interval '2 hours')
    RETURNING id INTO job_t11;

  -- 7. job_t17 (T17)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMT17', cust_a, worker_a, svc_id, 'in_progress', 'SM T17',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_t17;
  INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason)
    VALUES (job_t17, worker_a, 800.00, 'Extra labour');

  -- 8. job_prpend (T18)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMPRP001', cust_a, worker_a, svc_id, 'price_revision_pending', 'SM Addr 9',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_prpend;
  INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason)
    VALUES (job_prpend, worker_a, 750.00, 'Extra parts needed') RETURNING id INTO rev_id;

  -- 9. job_t19 (T19)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMT19', cust_a, worker_a, svc_id, 'price_revision_pending', 'SM T19',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_t19;
  INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason)
    VALUES (job_t19, worker_a, 900.00, 'Full rewire') RETURNING id INTO rev19_id;

  -- 10. job_inprog (T20)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, after_photo_path)
    VALUES ('SMIN001', cust_a, worker_a, svc_id, 'in_progress', 'SM Addr 7',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, 'r2/jobs/sm/after.jpg')
    RETURNING id INTO job_inprog;

  -- 11. job_t21 (T21)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMT21', cust_a, worker_a, svc_id, 'in_progress', 'SM T21',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_t21;
  INSERT INTO public.disputes (job_id, opened_by, reason, status)
    VALUES (job_t21, cust_a, 'Worker rude', 'open') RETURNING id INTO dis21_id;

  -- 12. job_payfail (T24)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at, after_photo_path)
    VALUES ('SMPF001', cust_a, worker_a, svc_id, 'payment_failed', 'SM Addr 11',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), 'r2/jobs/sm/pf_after.jpg')
    RETURNING id INTO job_payfail;

  -- 13. job_t25 (T25)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at, after_photo_path)
    VALUES ('SMT25', cust_a, worker_a, svc_id, 'payment_failed', 'SM T25',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), 'r2/t25/after.jpg')
    RETURNING id INTO job_t25;
  INSERT INTO public.disputes (job_id, opened_by, reason, status)
    VALUES (job_t25, cust_a, 'Payment keeps failing', 'open') RETURNING id INTO dis25_id;

  -- 14. job_rework (T31)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMRW001', cust_a, worker_a, svc_id, 'rework_in_progress', 'SM Addr 12',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_rework;
  INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason, status)
    VALUES (job_rework, rework_w, 'Fan still broken', 'approved') RETURNING id INTO wclaim_id;
  INSERT INTO public.disputes (job_id, opened_by, reason, status)
    VALUES (job_rework, cust_a, 'Rework failed', 'open') RETURNING id INTO dispute_id;

  -- 15. job_t31b (T31B)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMT31B', cust_a, worker_a, svc_id, 'rework_in_progress', 'SM T31B',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_t31b;
  INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason, status)
    VALUES (job_t31b, rework_w, 'Still broken', 'approved') RETURNING id INTO wc31b_id;
  INSERT INTO public.disputes (job_id, opened_by, reason, status)
    VALUES (job_t31b, cust_a, 'Rework worker did nothing', 'open') RETURNING id INTO dis31b_id;

  -- 16. job_wcomp (NEG1)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, completed_at, after_photo_path)
    VALUES ('SMWC001', cust_a, worker_a, svc_id, 'work_completed', 'SM Addr 10',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), 'r2/jobs/sm/wc_after.jpg')
    RETURNING id INTO job_wcomp;

  -- 17. job_closed (NEG2)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, channel_closed_at)
    VALUES ('SMCL001', cust_a, worker_a, svc_id, 'closed', 'SM Addr 13',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now())
    RETURNING id INTO job_closed;

  -- 18. job_neg3 (NEG3)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, claimed_at, expires_at)
    VALUES ('SMNEG3', cust_a, worker_a, svc_id, 'assigned', 'SM NEG3',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), now() + interval '2 hours')
    RETURNING id INTO job_neg3;

  -- 19. job_cust_a (NEG4)
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('SMNEG4', cust_a, svc_id, 'open', 'SM NEG4',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now() + interval '2 hours')
    RETURNING id INTO job_cust_a;

  -- 20. job_wa (NEG5)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, claimed_at, expires_at)
    VALUES ('SMNEG5', cust_a, worker_a, svc_id, 'assigned', 'SM NEG5',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now(), now() + interval '2 hours')
    RETURNING id INTO job_wa;

  -- 21. job_drv_ne (NEG6)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, drive_id, flat_id, service_id, status, location, base_price, claimed_at)
    VALUES ('SMNEG6', cust_a, worker_a, drive_id, flat_id, svc_id, 'assigned',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now())
    RETURNING id INTO job_drv_ne;

  -- 22. job_nopend (NEG7)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMNEG7', cust_a, worker_a, svc_id, 'in_progress', 'SM NEG7',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_nopend;

  -- 23. job_inprog2 (NEG8)
  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('SMIN002', cust_a, worker_a, svc_id, 'in_progress', 'SM Addr 8',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00)
    RETURNING id INTO job_inprog2;

  -- 24. job_unset (NEG9)
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('SMNEG9', cust_a, svc_id, 'open', 'SM NEG9',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now() + interval '2 hours')
    RETURNING id INTO job_unset;

  -- 25. job_ne_rsv (NEG13)
  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price, expires_at)
    VALUES ('SMNEG13', cust_a, svc_id, 'open', 'SM NEG13',
            ST_SetSRID(ST_MakePoint(77.5, 12.9), 4326)::geography, 500.00, now() + interval '2 hours')
    RETURNING id INTO job_ne_rsv;

  RAISE NOTICE 'T04 fixtures seeded OK.';

  -- ==========================================================
  -- SECTION 1: Trigger fires on INSERT (initial status logged)
  -- ==========================================================
  SELECT count(*) INTO ev_count FROM public.job_events WHERE job_id = job_open AND from_status IS NULL AND to_status = 'open';
  IF ev_count <> 1 THEN
    RAISE EXCEPTION 'T1-INSERT-TRIGGER: expected 1 job_events row for initial open status, got %', ev_count;
  END IF;
  SELECT actor_user_id INTO ev_actor FROM public.job_events WHERE job_id = job_open AND from_status IS NULL;
  IF ev_actor IS NOT NULL THEN
    RAISE EXCEPTION 'T1-INSERT-TRIGGER: actor_user_id should be NULL for seeded insert, got %', ev_actor;
  END IF;
  RAISE NOTICE 'T1 INSERT trigger OK';

  -- ==========================================================
  -- SECTION 2: No-op guard — SET status = status must NOT fire trigger
  -- ==========================================================
  SELECT count(*) INTO ev_count FROM public.job_events WHERE job_id = job_closed;
  UPDATE public.jobs SET status = 'closed' WHERE id = job_closed;  -- no-op
  IF (SELECT count(*) FROM public.job_events WHERE job_id = job_closed) <> ev_count THEN
    RAISE EXCEPTION 'T2-NOOP: no-op status update must not insert a job_events row';
  END IF;
  RAISE NOTICE 'T2 no-op guard OK';

  -- ==========================================================
  -- SWITCH TO RUNTIME ROLE giggs_app
  -- ==========================================================
  SET LOCAL ROLE giggs_app;

  -- ==========================================================
  -- SECTION 3: Positive transitions (via transition_job)
  -- ==========================================================

  -- T5: queued_for_drive → cancelled_by_customer (customer)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_queued, 'cancelled_by_customer', '{"reason":"changed mind"}'::jsonb);
  IF res.status <> 'cancelled_by_customer' THEN
    RAISE EXCEPTION 'T5: expected cancelled_by_customer, got %', res.status;
  END IF;
  IF res.cancelled_at IS NULL THEN
    RAISE EXCEPTION 'T5: cancelled_at must be set';
  END IF;
  SELECT from_status, to_status, actor_user_id, metadata INTO ev_from, ev_to, ev_actor, ev_meta
    FROM public.job_events WHERE job_id = job_queued AND to_status = 'cancelled_by_customer';
  IF ev_from <> 'queued_for_drive' OR ev_actor <> cust_a THEN
    RAISE EXCEPTION 'T5: job_events mismatch: from=% actor=%', ev_from, ev_actor;
  END IF;
  IF ev_meta ->> 'reason' <> 'changed mind' THEN
    RAISE EXCEPTION 'T5: metadata not forwarded to job_events, got %', ev_meta;
  END IF;
  RAISE NOTICE 'T5 queued_for_drive->cancelled_by_customer OK';

  -- T8: open → cancelled_by_customer (customer)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_open, 'cancelled_by_customer');
  IF res.status <> 'cancelled_by_customer' OR res.cancelled_at IS NULL THEN
    RAISE EXCEPTION 'T8: failed status=% cancelled_at=%', res.status, res.cancelled_at;
  END IF;
  RAISE NOTICE 'T8 open->cancelled_by_customer OK';

  -- T9: assigned → arrived_on_site (worker)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_assigned, 'arrived_on_site');
  IF res.status <> 'arrived_on_site' THEN
    RAISE EXCEPTION 'T9: expected arrived_on_site, got %', res.status;
  END IF;
  RAISE NOTICE 'T9 assigned->arrived_on_site OK';

  -- T16: arrived_on_site → in_progress (worker, chaining from T9 job)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_assigned, 'in_progress');
  IF res.status <> 'in_progress' THEN
    RAISE EXCEPTION 'T16: expected in_progress, got %', res.status;
  END IF;
  SELECT count(*) INTO ev_count FROM public.job_events WHERE job_id = job_assigned;
  IF ev_count < 2 THEN
    RAISE EXCEPTION 'T16: expected >=2 job_events rows, got %', ev_count;
  END IF;
  RAISE NOTICE 'T16 arrived_on_site->in_progress OK';

  -- T10: assigned → cancelled_by_customer (customer)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_assign_d, 'cancelled_by_customer');
  IF res.status <> 'cancelled_by_customer' OR res.cancelled_at IS NULL THEN
    RAISE EXCEPTION 'T10: failed status=% cancelled_at=%', res.status, res.cancelled_at;
  END IF;
  RAISE NOTICE 'T10 assigned->cancelled_by_customer OK';

  -- T12: assigned (drive job) → cancelled_by_worker (worker)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_assign_d2, 'cancelled_by_worker');
  IF res.status <> 'cancelled_by_worker' OR res.cancelled_at IS NULL THEN
    RAISE EXCEPTION 'T12: failed status=% cancelled_at=%', res.status, res.cancelled_at;
  END IF;
  RAISE NOTICE 'T12 assigned(drive)->cancelled_by_worker OK';

  -- T11: assigned (on-demand) → open (worker revert; clears worker_id/claimed_at)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_t11, 'open');
  IF res.status <> 'open' THEN
    RAISE EXCEPTION 'T11: expected open, got %', res.status;
  END IF;
  IF res.worker_id IS NOT NULL THEN
    RAISE EXCEPTION 'T11: worker_id must be NULL after revert, got %', res.worker_id;
  END IF;
  IF res.claimed_at IS NOT NULL THEN
    RAISE EXCEPTION 'T11: claimed_at must be NULL after revert, got %', res.claimed_at;
  END IF;
  RAISE NOTICE 'T11 assigned->open (worker revert) OK';

  -- T17: in_progress → price_revision_pending (worker)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_t17, 'price_revision_pending');
  IF res.status <> 'price_revision_pending' THEN
    RAISE EXCEPTION 'T17: expected price_revision_pending, got %', res.status;
  END IF;
  RAISE NOTICE 'T17 in_progress->price_revision_pending OK';

  -- T18: price_revision_pending → in_progress (customer approves; final_price = 750.00)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_prpend, 'in_progress');
  IF res.status <> 'in_progress' THEN
    RAISE EXCEPTION 'T18: expected in_progress, got %', res.status;
  END IF;
  IF res.final_price <> 750.00 THEN
    RAISE EXCEPTION 'T18: expected final_price=750.00, got %', res.final_price;
  END IF;
  IF (SELECT status FROM public.price_revisions WHERE id = rev_id) <> 'approved' THEN
    RAISE EXCEPTION 'T18: price_revision status must be approved';
  END IF;
  RAISE NOTICE 'T18 price_revision_pending->in_progress (approve) OK';

  -- T19: price_revision_pending → work_completed (customer rejects; final_price = 150.00)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_t19, 'work_completed');
  IF res.status <> 'work_completed' THEN
    RAISE EXCEPTION 'T19: expected work_completed, got %', res.status;
  END IF;
  IF res.final_price <> 150.00 THEN
    RAISE EXCEPTION 'T19: expected final_price=150.00 (visit_fee), got %', res.final_price;
  END IF;
  IF res.completed_at IS NULL THEN
    RAISE EXCEPTION 'T19: completed_at must be set';
  END IF;
  IF (SELECT status FROM public.price_revisions WHERE id = rev19_id) <> 'rejected' THEN
    RAISE EXCEPTION 'T19: price_revision status must be rejected';
  END IF;
  RAISE NOTICE 'T19 price_revision_pending->work_completed (reject) OK';

  -- T20: in_progress → work_completed (worker; after_photo_path set; completed_at set)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_inprog, 'work_completed');
  IF res.status <> 'work_completed' THEN
    RAISE EXCEPTION 'T20: expected work_completed, got %', res.status;
  END IF;
  IF res.completed_at IS NULL THEN
    RAISE EXCEPTION 'T20: completed_at must be set';
  END IF;
  RAISE NOTICE 'T20 in_progress->work_completed OK';

  -- T21: in_progress → disputed (customer; open dispute exists)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_t21, 'disputed');
  IF res.status <> 'disputed' THEN
    RAISE EXCEPTION 'T21: expected disputed, got %', res.status;
  END IF;
  RAISE NOTICE 'T21 in_progress->disputed OK';

  -- T24: payment_failed → work_completed (customer retry)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_payfail, 'work_completed');
  IF res.status <> 'work_completed' THEN
    RAISE EXCEPTION 'T24: expected work_completed, got %', res.status;
  END IF;
  RAISE NOTICE 'T24 payment_failed->work_completed OK';

  -- T25: payment_failed → disputed (customer)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO res FROM public.transition_job(job_t25, 'disputed');
  IF res.status <> 'disputed' THEN
    RAISE EXCEPTION 'T25: expected disputed, got %', res.status;
  END IF;
  RAISE NOTICE 'T25 payment_failed->disputed OK';

  -- T31: rework_in_progress → disputed (original worker)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_rework, 'disputed');
  IF res.status <> 'disputed' THEN
    RAISE EXCEPTION 'T31: expected disputed, got %', res.status;
  END IF;
  RAISE NOTICE 'T31 rework_in_progress->disputed (original worker) OK';

  -- T31B: rework_in_progress → disputed (rework worker via warranty_claims)
  PERFORM pg_catalog.set_config('app.user_id', rework_w::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO res FROM public.transition_job(job_t31b, 'disputed');
  IF res.status <> 'disputed' THEN
    RAISE EXCEPTION 'T31B: rework worker should be allowed, got status=%', res.status;
  END IF;
  RAISE NOTICE 'T31B rework_in_progress->disputed (rework worker) OK';

  -- ==========================================================
  -- SECTION 4: Negative tests — invalid/unlisted transitions
  -- ==========================================================

  -- NEG1: Invalid pair: work_completed → open (P0001)
  SELECT count(*) INTO before_ev FROM public.job_events WHERE job_id = job_wcomp;
  BEGIN
    PERFORM public.transition_job(job_wcomp, 'open');
    RAISE EXCEPTION 'NEG1: expected P0001 for work_completed->open, but succeeded';
  EXCEPTION WHEN raise_exception THEN
    NULL; -- expected P0001
  END;
  IF (SELECT status FROM public.jobs WHERE id = job_wcomp) <> 'work_completed' THEN
    RAISE EXCEPTION 'NEG1: job status changed after rejected transition';
  END IF;
  IF (SELECT count(*) FROM public.job_events WHERE job_id = job_wcomp) <> before_ev THEN
    RAISE EXCEPTION 'NEG1: job_events row inserted after rejected transition';
  END IF;
  RAISE NOTICE 'NEG1 invalid transition (work_completed->open) correctly rejected OK';

  -- NEG2: Invalid pair: closed → open (terminal state, P0001)
  BEGIN
    PERFORM public.transition_job(job_closed, 'open');
    RAISE EXCEPTION 'NEG2: expected P0001 for closed->open, but succeeded';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;
  RAISE NOTICE 'NEG2 terminal closed state correctly rejected OK';

  -- NEG3: Wrong role: assigned → arrived_on_site called by customer (42501)
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.transition_job(job_neg3, 'arrived_on_site');
    RAISE EXCEPTION 'NEG3: expected 42501 for customer trying arrived_on_site, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RAISE NOTICE 'NEG3 wrong role (customer->arrived_on_site) correctly rejected OK';

  -- NEG4: Ownership mismatch: Customer B cannot cancel Customer A job (42501)
  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.transition_job(job_cust_a, 'cancelled_by_customer');
    RAISE EXCEPTION 'NEG4: expected 42501 for customer B cancelling customer A job, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  IF (SELECT status FROM public.jobs WHERE id = job_cust_a) <> 'open' THEN
    RAISE EXCEPTION 'NEG4: job status changed after ownership rejection';
  END IF;
  RAISE NOTICE 'NEG4 customer B cannot cancel customer A job OK';

  -- NEG5: Ownership mismatch: Worker B cannot arrive on Worker A job (42501)
  PERFORM pg_catalog.set_config('app.user_id', worker_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.transition_job(job_wa, 'arrived_on_site');
    RAISE EXCEPTION 'NEG5: expected 42501 for worker B arriving on worker A job, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  IF (SELECT status FROM public.jobs WHERE id = job_wa) <> 'assigned' THEN
    RAISE EXCEPTION 'NEG5: job status changed after worker ownership rejection';
  END IF;
  RAISE NOTICE 'NEG5 worker B cannot arrive on worker A job OK';

  -- NEG6: Guard fail T11: drive job cannot revert to open (P0001)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.transition_job(job_drv_ne, 'open');
    RAISE EXCEPTION 'NEG6: expected P0001 for drive job reverting to open, but succeeded';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;
  RAISE NOTICE 'NEG6 drive job cannot revert to open OK';

  -- NEG7: Guard fail T17: in_progress → price_revision_pending without pending revision (P0001)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.transition_job(job_nopend, 'price_revision_pending');
    RAISE EXCEPTION 'NEG7: expected P0001 for missing pending revision, but succeeded';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;
  RAISE NOTICE 'NEG7 price_revision_pending guard (no revision) OK';

  -- NEG8: Guard fail T20: after_photo_path IS NULL (P0001)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.transition_job(job_inprog2, 'work_completed');
    RAISE EXCEPTION 'NEG8: expected P0001 for missing after_photo_path, but succeeded';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;
  RAISE NOTICE 'NEG8 work_completed guard (no after_photo_path) OK';

  -- NEG9: Unset actor: transition_job with no app.user_id/app.role → 42501
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  BEGIN
    PERFORM public.transition_job(job_unset, 'cancelled_by_customer');
    RAISE EXCEPTION 'NEG9: expected 42501 for unset actor, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RAISE NOTICE 'NEG9 unset actor rejected OK';

  -- ==========================================================
  -- SECTION 5: job_events is append-only (direct writes denied for giggs_app)
  -- ==========================================================

  -- NEG10: Direct INSERT on job_events by giggs_app → 42501
  BEGIN
    INSERT INTO public.job_events (job_id, to_status, actor_user_id)
      VALUES (job_wcomp, 'closed', cust_a);
    RAISE EXCEPTION 'NEG10: expected 42501 for direct INSERT on job_events, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RAISE NOTICE 'NEG10 direct INSERT on job_events denied OK';

  -- NEG11: Direct UPDATE on job_events by giggs_app → 42501
  BEGIN
    UPDATE public.job_events SET metadata = '{"x":1}' WHERE job_id = job_wcomp;
    RAISE EXCEPTION 'NEG11: expected 42501 for direct UPDATE on job_events, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RAISE NOTICE 'NEG11 direct UPDATE on job_events denied OK';

  -- NEG12: Direct DELETE on job_events by giggs_app → 42501
  BEGIN
    DELETE FROM public.job_events WHERE job_id = job_wcomp;
    RAISE EXCEPTION 'NEG12: expected 42501 for direct DELETE on job_events, but succeeded';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RAISE NOTICE 'NEG12 direct DELETE on job_events denied OK';

  -- NEG13: Reserved open → assigned transition via transition_job must raise P0001
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM public.transition_job(job_ne_rsv, 'assigned');
    RAISE EXCEPTION 'NEG13: expected P0001 for open->assigned via transition_job, but succeeded';
  EXCEPTION WHEN raise_exception THEN
    NULL;
  END;
  RAISE NOTICE 'NEG13 reserved open->assigned transition correctly rejected OK';

  RAISE NOTICE '=== T04 state machine SQL tests: ALL PASSED ===';
END;
$$;

ROLLBACK;
