-- ============================================================
-- T10: Price Revisions Flow SQL tests
-- Covers:
--   1. propose_price_revision() role/ownership/state/amount/photo validation
--   2. One-pending-revision-per-job partial unique index & state guard
--   3. respond_to_price_revision('approve'): in_progress + final_price = proposed_amount
--   4. Sequential second revision allowed once prior is approved
--   5. respond_to_price_revision('reject'): work_completed + final_price = visit_fee + completed_at set
--      without tripping Transition 20 after_photo_path requirement
--   6. Duplicate respond_to_price_revision() rejected with already_responded
-- ============================================================

BEGIN;

DO $$
DECLARE
  cust_a    constant uuid := 'a1000000-0000-4000-8000-000000000001'::uuid;
  cust_b    constant uuid := 'a1000000-0000-4000-8000-000000000002'::uuid;
  worker_a  constant uuid := 'b1000000-0000-4000-8000-000000000001'::uuid;
  worker_b  constant uuid := 'b1000000-0000-4000-8000-000000000002'::uuid;

  sk_id     uuid;
  svc_id    uuid;
BEGIN
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a,   'T10 Cust A',   '+916100000001'),
    (cust_b,   'T10 Cust B',   '+916100000002'),
    (worker_a, 'T10 Worker A', '+916100000003'),
    (worker_b, 'T10 Worker B', '+916100000004');

  INSERT INTO public.worker_profiles
    (user_id, kyc_status, kyc_provider_ref, avg_rating, rating_count, is_available, location, last_seen_at)
  VALUES
    (worker_a, 'verified', 'kyc_t10_wa', 4.80, 10, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now()),
    (worker_b, 'verified', 'kyc_t10_wb', 4.70,  8, true, ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, now());

  INSERT INTO public.skills (name) VALUES ('electrician_t10') RETURNING id INTO sk_id;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES (worker_a, sk_id, 'heavy');
  INSERT INTO public.services (skill_id, name, required_level, visit_fee, base_rate, is_active)
    VALUES (sk_id, 'MCB Panel Overhaul T10', 'standard', 120.00, 600.00, true)
    RETURNING id INTO svc_id;

  PERFORM pg_catalog.set_config('t10.svc_id', svc_id::text, true);
END;
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cust_a    constant uuid := 'a1000000-0000-4000-8000-000000000001'::uuid;
  cust_b    constant uuid := 'a1000000-0000-4000-8000-000000000002'::uuid;
  worker_a  constant uuid := 'b1000000-0000-4000-8000-000000000001'::uuid;
  worker_b  constant uuid := 'b1000000-0000-4000-8000-000000000002'::uuid;
  svc_id    constant uuid := current_setting('t10.svc_id')::uuid;

  j_row     public.jobs%ROWTYPE;
  prop_res  record;
  resp_res  record;
  rev1_id   uuid;
  rev2_id   uuid;
  valid_key text;
BEGIN
  -- 1. Customer books, worker_a claims -> assigned
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO j_row FROM public.create_job(svc_id, 77.6408, 12.9716, '10 T10 Main Rd');

  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO j_row FROM public.claim_job(j_row.id);

  -- Cannot propose revision while assigned (before arrive -> in_progress)
  BEGIN
    PERFORM * FROM public.propose_price_revision(j_row.id, 850.00, 'Extra wire', NULL);
    RAISE EXCEPTION 'Expected invalid_job_transition while assigned';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_job_transition%' THEN RAISE; END IF;
  END;

  -- Move assigned -> arrived_on_site -> in_progress
  SELECT * INTO j_row FROM public.transition_job(j_row.id, 'arrived_on_site'::public.job_status, NULL);
  SELECT * INTO j_row FROM public.transition_job(j_row.id, 'in_progress'::public.job_status, NULL);

  -- 2. Wrong roles / wrong worker rejected (42501)
  PERFORM pg_catalog.set_config('app.user_id', worker_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  BEGIN
    PERFORM * FROM public.propose_price_revision(j_row.id, 850.00, 'Wrong worker', NULL);
    RAISE EXCEPTION 'Expected 42501 for wrong worker';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.propose_price_revision(j_row.id, 850.00, 'Customer cannot propose', NULL);
    RAISE EXCEPTION 'Expected 42501 for customer';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. Amount & photo validation rejections (worker_a)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  BEGIN
    PERFORM * FROM public.propose_price_revision(j_row.id, 0.00, 'Zero price', NULL);
    RAISE EXCEPTION 'Expected validation_failed for 0 amount';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'validation_failed%' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM * FROM public.propose_price_revision(
      j_row.id,
      850.00,
      'Wrong prefix',
      'jobs/00000000-0000-4000-8000-000000000000/revision_photo/11111111-1111-4111-8111-111111111111.jpg'
    );
    RAISE EXCEPTION 'Expected validation_failed for wrong job photo prefix';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'validation_failed%' THEN RAISE; END IF;
  END;

  -- 4. Worker A proposes valid revision #1 with photo_path
  valid_key := 'jobs/' || j_row.id::text || '/revision_photo/11111111-1111-4111-8111-111111111111.jpg';
  SELECT * INTO prop_res FROM public.propose_price_revision(
    j_row.id,
    850.00,
    'Heavy copper breaker replacement',
    valid_key
  );
  rev1_id := prop_res.revision_id;
  ASSERT prop_res.job_status = 'price_revision_pending'::public.job_status;

  -- Second propose while pending rejected
  BEGIN
    PERFORM * FROM public.propose_price_revision(j_row.id, 950.00, 'Duplicate pending', NULL);
    RAISE EXCEPTION 'Expected invalid_job_transition for duplicate pending revision';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'invalid_job_transition%' THEN RAISE; END IF;
  END;

  -- 5. Wrong customer / worker cannot respond (42501)
  BEGIN
    PERFORM * FROM public.respond_to_price_revision(rev1_id, 'approve');
    RAISE EXCEPTION 'Expected 42501 for worker approving own revision';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_catalog.set_config('app.user_id', cust_b::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM * FROM public.respond_to_price_revision(rev1_id, 'approve');
    RAISE EXCEPTION 'Expected 42501 for cust_b responding';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 6. Customer A approves rev1 -> job returns to in_progress, final_price = 850.00
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO resp_res FROM public.respond_to_price_revision(rev1_id, 'approve');
  ASSERT resp_res.status = 'in_progress'::public.job_status;
  ASSERT resp_res.revision_status = 'approved'::public.revision_status;
  ASSERT resp_res.final_price = 850.00;

  -- Duplicate response -> already_responded
  BEGIN
    PERFORM * FROM public.respond_to_price_revision(rev1_id, 'reject');
    RAISE EXCEPTION 'Expected already_responded on second response';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'already_responded%' THEN RAISE; END IF;
  END;

  -- 7. Worker A proposes sequential revision #2 after approval -> Customer A rejects -> work_completed + final_price = visit_fee (120.00)
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  SELECT * INTO prop_res FROM public.propose_price_revision(
    j_row.id,
    1150.00,
    'Additional concealed wiring discovered',
    NULL
  );
  rev2_id := prop_res.revision_id;
  ASSERT prop_res.job_status = 'price_revision_pending'::public.job_status;

  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  SELECT * INTO resp_res FROM public.respond_to_price_revision(rev2_id, 'reject');
  ASSERT resp_res.status = 'work_completed'::public.job_status;
  ASSERT resp_res.revision_status = 'rejected'::public.revision_status;
  ASSERT resp_res.final_price = 120.00;

  SELECT * INTO j_row FROM public.jobs WHERE id = j_row.id;
  ASSERT j_row.status = 'work_completed'::public.job_status;
  ASSERT j_row.final_price = 120.00;
  ASSERT j_row.completed_at IS NOT NULL;
  ASSERT j_row.after_photo_path IS NULL;
END;
$$;

ROLLBACK;
