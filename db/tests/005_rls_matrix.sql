BEGIN;

DO $$
DECLARE
  -- Actors
  cust_a constant uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'::uuid;
  cust_b constant uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'::uuid;
  worker_a constant uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'::uuid;
  worker_b constant uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'::uuid;
  rework_w constant uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3'::uuid;
  admin_a constant uuid := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'::uuid;
  admin_b constant uuid := 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'::uuid;
  ops_u constant uuid := 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'::uuid;

  -- Catalog & Society fixtures
  skill_plumb uuid;
  svc_plumb uuid;
  soc_a uuid;
  soc_b uuid;
  flat_a1 uuid;
  flat_b1 uuid;
  drive_a uuid;
  drive_b uuid;

  -- Jobs & downstream fixtures
  job_open_a uuid;
  job_assigned_a uuid;
  job_closed_a uuid;
  job_b uuid;
  job_drive_a uuid;
  job_drive_b uuid;
  pay_a uuid;
  pay_b uuid;
  claim_a uuid;

  cnt int;
  v_name text;
BEGIN
  -- ==================== SEED FIXTURES AS OWNER ====================
  INSERT INTO public.users (id, full_name, phone) VALUES
    (cust_a, 'Customer Alpha', '+919800000001'),
    (cust_b, 'Customer Beta', '+919800000002'),
    (worker_a, 'Worker Alpha', '+919800000003'),
    (worker_b, 'Worker Beta', '+919800000004'),
    (rework_w, 'Rework Worker', '+919800000005'),
    (admin_a, 'Admin Alpha', '+919800000006'),
    (admin_b, 'Admin Beta', '+919800000007'),
    (ops_u, 'Ops SuperAdmin', '+919800000008');

  INSERT INTO public.device_tokens (user_id, token, platform) VALUES
    (cust_a, 'tok_cust_a', 'android'),
    (cust_b, 'tok_cust_b', 'ios');

  INSERT INTO public.payout_accounts (user_id, account_type, upi_vpa, account_last4, provider_fund_account_id) VALUES
    (worker_a, 'upi', 'wa@upi', '1111', 'fa_secret_wa'),
    (worker_b, 'upi', 'wb@upi', '2222', 'fa_secret_wb');

  INSERT INTO public.worker_profiles (user_id, kyc_status, kyc_provider_ref, aadhaar_last4, is_available) VALUES
    (worker_a, 'verified', 'kyc_secret_wa', '3333', true),
    (worker_b, 'verified', 'kyc_secret_wb', '4444', true),
    (rework_w, 'verified', 'kyc_secret_rw', '5555', true);

  INSERT INTO public.skills (name) VALUES ('plumber') RETURNING id INTO skill_plumb;
  INSERT INTO public.worker_skills (worker_id, skill_id, skill_level) VALUES
    (worker_a, skill_plumb, 'standard'),
    (worker_b, skill_plumb, 'heavy');

  INSERT INTO public.services (skill_id, name, visit_fee, base_rate)
    VALUES (skill_plumb, 'Pipe Repair', 99.00, 500.00) RETURNING id INTO svc_plumb;

  INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps) VALUES
    ('Society Alpha', 'Indiranagar 100ft Rd', ST_SetSRID(ST_MakePoint(77.6408, 12.9716), 4326)::geography, admin_a, 200)
    RETURNING id INTO soc_a;
  INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps) VALUES
    ('Society Beta', 'Whitefield Main Rd', ST_SetSRID(ST_MakePoint(77.7499, 12.9698), 4326)::geography, admin_b, 250)
    RETURNING id INTO soc_b;

  INSERT INTO public.flats (society_id, block, flat_number) VALUES (soc_a, 'A', '101') RETURNING id INTO flat_a1;
  INSERT INTO public.flats (society_id, block, flat_number) VALUES (soc_b, 'B', '202') RETURNING id INTO flat_b1;

  INSERT INTO public.society_members (user_id, flat_id, status, approved_by, approved_at) VALUES
    (cust_a, flat_a1, 'approved', admin_a, now()),
    (cust_b, flat_b1, 'approved', admin_b, now());

  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, expires_at)
    VALUES (soc_a, skill_plumb, current_date + 1, 'drive_tok_a', 'open', now() + interval '2 days') RETURNING id INTO drive_a;
  INSERT INTO public.drives (society_id, skill_id, scheduled_date, share_link_token, status, claimed_by_worker_id, claimed_at, expires_at)
    VALUES (soc_b, skill_plumb, current_date + 1, 'drive_tok_b', 'assigned', worker_b, now(), now() + interval '2 days') RETURNING id INTO drive_b;

  INSERT INTO public.jobs (box_code, customer_id, service_id, status, service_address, location, base_price)
    VALUES ('BOXOPENA1', cust_a, svc_plumb, 'open', 'Cust A Secret Address 1', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 500.00)
    RETURNING id INTO job_open_a;

  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('BOXASSIGNA1', cust_a, worker_a, svc_plumb, 'in_progress', 'Cust A Secret Address 2', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 500.00)
    RETURNING id INTO job_assigned_a;

  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price, channel_closed_at)
    VALUES ('BOXCLOSEDA1', cust_a, worker_a, svc_plumb, 'closed', 'Cust A Secret Address 3', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 500.00, now())
    RETURNING id INTO job_closed_a;

  INSERT INTO public.jobs (box_code, customer_id, worker_id, service_id, status, service_address, location, base_price)
    VALUES ('BOXCUSTB1', cust_b, worker_b, svc_plumb, 'assigned', 'Cust B Secret Address 1', ST_SetSRID(ST_MakePoint(77.74, 12.97), 4326)::geography, 500.00)
    RETURNING id INTO job_b;

  INSERT INTO public.jobs (box_code, customer_id, drive_id, flat_id, service_id, status, location, base_price, arrival_otp_hash)
    VALUES ('BOXDRVA1', cust_a, drive_a, flat_a1, svc_plumb, 'queued_for_drive', ST_SetSRID(ST_MakePoint(77.64, 12.97), 4326)::geography, 500.00, 'secret_otp_hash_a')
    RETURNING id INTO job_drive_a;

  INSERT INTO public.jobs (box_code, customer_id, worker_id, drive_id, flat_id, service_id, status, location, base_price)
    VALUES ('BOXDRVB1', cust_b, worker_b, drive_b, flat_b1, svc_plumb, 'assigned', ST_SetSRID(ST_MakePoint(77.74, 12.97), 4326)::geography, 500.00)
    RETURNING id INTO job_drive_b;

  INSERT INTO public.job_offers (job_id, worker_id, approx_distance_km, offered_price, expires_at) VALUES
    (job_open_a, worker_a, 1.20, 500.00, now() + interval '5 minutes'),
    (job_open_a, worker_b, 2.50, 500.00, now() + interval '5 minutes');

  INSERT INTO public.job_messages (job_id, sender_id, body) VALUES
    (job_assigned_a, cust_a, 'Msg open A'),
    (job_closed_a, cust_a, 'Msg closed A'),
    (job_b, cust_b, 'Msg B');

  INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason) VALUES
    (job_assigned_a, worker_a, 650.00, 'Extra elbow'),
    (job_b, worker_b, 700.00, 'Extra valve');

  INSERT INTO public.job_events (job_id, from_status, to_status, actor_user_id) VALUES
    (job_assigned_a, 'open', 'assigned', worker_a),
    (job_b, 'open', 'assigned', worker_b);

  INSERT INTO public.payments (job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status)
    VALUES (job_assigned_a, 500.00, 400.00, 40.00, 60.00, 'paid') RETURNING id INTO pay_a;
  INSERT INTO public.payments (job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee, status)
    VALUES (job_b, 500.00, 400.00, 40.00, 60.00, 'paid') RETURNING id INTO pay_b;

  INSERT INTO public.warranty_holds (job_id, payment_id, amount, release_at) VALUES
    (job_assigned_a, pay_a, 40.00, now() + interval '48 hours'),
    (job_b, pay_b, 40.00, now() + interval '48 hours');

  INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason)
    VALUES (job_closed_a, rework_w, 'Slow drip') RETURNING id INTO claim_a;

  INSERT INTO public.payouts (job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key) VALUES
    (job_assigned_a, pay_a, worker_a, 'worker_initial', 400.00, pay_a || ':worker_initial'),
    (job_b, pay_b, worker_b, 'worker_initial', 400.00, pay_b || ':worker_initial'),
    (job_drive_a, pay_a, admin_a, 'society_admin_commission', 10.00, pay_a || ':society_admin_commission');

  INSERT INTO public.refunds (payment_id, job_id, amount, reason, idempotency_key) VALUES
    (pay_a, job_assigned_a, 50.00, 'Goodwill', pay_a || ':refund'),
    (pay_b, job_b, 50.00, 'Cancelled', pay_b || ':refund');

  INSERT INTO public.disputes (job_id, opened_by, reason) VALUES
    (job_assigned_a, worker_a, 'Dispute opened by worker A on job A'),
    (job_b, cust_b, 'Dispute opened by cust B on job B');

  INSERT INTO public.incidents (job_id, reporter_id, incident_type, description) VALUES
    (job_assigned_a, cust_a, 'safety', 'Cust A report'),
    (job_b, worker_b, 'sos', 'Worker B SOS');

  INSERT INTO public.ratings (job_id, score, comment) VALUES
    (job_closed_a, 5, 'Great job'),
    (job_b, 4, 'Good');

  -- ==================== SWITCH TO RUNTIME ROLE ====================
  SET LOCAL ROLE giggs_app;

  -- 1. UNSET / ANONYMOUS ACTOR: reads 0 rows everywhere (including catalog & views)
  SELECT
    (SELECT count(*) FROM public.users) +
    (SELECT count(*) FROM public.skills) +
    (SELECT count(*) FROM public.services) +
    (SELECT count(*) FROM public.jobs) +
    (SELECT count(*) FROM public.drives) +
    (SELECT count(*) FROM public.public_profiles) +
    (SELECT count(*) FROM public.society_drive_jobs)
  INTO cnt;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Unset actor read % rows (expected 0)', cnt;
  END IF;

  BEGIN
    INSERT INTO public.device_tokens (user_id, token, platform) VALUES (cust_a, 'anon_tok', 'web');
    RAISE EXCEPTION 'Unset actor was allowed to insert device_tokens';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 2. CUSTOMER A TESTS
  PERFORM pg_catalog.set_config('app.user_id', cust_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  -- Allowed reads: own users, tokens, payout_accounts, skills/services, own society/flats/members/drives, own jobs/messages/revisions/events/payments/refunds/claims/disputes/incidents/ratings
  IF (SELECT count(*) FROM public.users) <> 1 THEN RAISE EXCEPTION 'Customer A users count <> 1'; END IF;
  IF (SELECT count(*) FROM public.device_tokens) <> 1 THEN RAISE EXCEPTION 'Customer A device_tokens count <> 1'; END IF;
  IF (SELECT count(*) FROM public.skills) <> 1 OR (SELECT count(*) FROM public.services) <> 1 THEN RAISE EXCEPTION 'Customer A catalog failed'; END IF;
  IF (SELECT count(*) FROM public.societies) <> 1 THEN RAISE EXCEPTION 'Customer A societies count <> 1'; END IF;
  IF (SELECT count(*) FROM public.flats) <> 1 THEN RAISE EXCEPTION 'Customer A flats count <> 1'; END IF;
  IF (SELECT count(*) FROM public.drives) <> 1 THEN RAISE EXCEPTION 'Customer A drives count <> 1'; END IF;
  IF (SELECT count(*) FROM public.jobs) <> 4 THEN RAISE EXCEPTION 'Customer A own jobs count <> 4'; END IF;
  IF (SELECT count(*) FROM public.payments) <> 1 THEN RAISE EXCEPTION 'Customer A payments count <> 1'; END IF;
  IF (SELECT count(*) FROM public.refunds) <> 1 THEN RAISE EXCEPTION 'Customer A refunds count <> 1'; END IF;
  IF (SELECT count(*) FROM public.warranty_claims) <> 1 THEN RAISE EXCEPTION 'Customer A warranty_claims count <> 1'; END IF;
  IF (SELECT count(*) FROM public.ratings) <> 1 THEN RAISE EXCEPTION 'Customer A ratings count <> 1'; END IF;
  IF (SELECT count(*) FROM public.incidents) <> 1 THEN RAISE EXCEPTION 'Customer A incidents count <> 1'; END IF;

  -- Customer A reads dispute opened by Worker A on Customer A's shared job, but not Job B's dispute
  IF (SELECT count(*) FROM public.disputes) <> 1 THEN RAISE EXCEPTION 'Customer A disputes count <> 1'; END IF;

  -- Denial checks for Customer A: no worker_profiles, worker_skills, job_offers, warranty_holds, payouts, society_drive_jobs
  IF (SELECT count(*) FROM public.worker_profiles) <> 0 THEN RAISE EXCEPTION 'Customer A read worker_profiles'; END IF;
  IF (SELECT count(*) FROM public.worker_skills) <> 0 THEN RAISE EXCEPTION 'Customer A read worker_skills'; END IF;
  IF (SELECT count(*) FROM public.job_offers) <> 0 THEN RAISE EXCEPTION 'Customer A read job_offers'; END IF;
  IF (SELECT count(*) FROM public.warranty_holds) <> 0 THEN RAISE EXCEPTION 'Customer A read warranty_holds'; END IF;
  IF (SELECT count(*) FROM public.payouts) <> 0 THEN RAISE EXCEPTION 'Customer A read payouts'; END IF;
  IF (SELECT count(*) FROM public.society_drive_jobs) <> 0 THEN RAISE EXCEPTION 'Customer A read society_drive_jobs'; END IF;

  -- Proof (b): Customer A cannot read Customer B's data
  IF EXISTS (SELECT 1 FROM public.jobs WHERE id = job_b) THEN RAISE EXCEPTION 'Customer A read Customer B job'; END IF;
  IF EXISTS (SELECT 1 FROM public.payments WHERE id = pay_b) THEN RAISE EXCEPTION 'Customer A read Customer B payment'; END IF;
  IF EXISTS (SELECT 1 FROM public.job_messages WHERE job_id = job_b) THEN RAISE EXCEPTION 'Customer A read Customer B messages'; END IF;
  IF EXISTS (SELECT 1 FROM public.users WHERE id = cust_b) THEN RAISE EXCEPTION 'Customer A read Customer B users row'; END IF;

  -- Proof (e): Customer A reads Worker A + Rework Worker + own via public_profiles, NOT Customer B / Worker B, and cannot read Worker A phone
  SELECT full_name INTO v_name FROM public.public_profiles WHERE id = worker_a;
  IF v_name IS DISTINCT FROM 'Worker Alpha' THEN RAISE EXCEPTION 'Customer A failed public_profiles lookup for worker_a'; END IF;
  SELECT full_name INTO v_name FROM public.public_profiles WHERE id = rework_w;
  IF v_name IS DISTINCT FROM 'Rework Worker' THEN RAISE EXCEPTION 'Customer A failed public_profiles lookup for rework_w'; END IF;
  IF EXISTS (SELECT 1 FROM public.public_profiles WHERE id IN (cust_b, worker_b, admin_b)) THEN
    RAISE EXCEPTION 'Customer A saw unrelated profile in public_profiles';
  END IF;
  IF EXISTS (SELECT 1 FROM public.users WHERE id = worker_a) THEN
    RAISE EXCEPTION 'Customer A read worker_a phone/row directly in users';
  END IF;

  -- job_messages: Customer A can SELECT closed job message AND INSERT on open job, but CANNOT INSERT on closed job
  IF (SELECT count(*) FROM public.job_messages WHERE job_id = job_closed_a) <> 1 THEN
    RAISE EXCEPTION 'Customer A could not read closed job message before retention';
  END IF;
  INSERT INTO public.job_messages (job_id, sender_id, body) VALUES (job_assigned_a, cust_a, 'Cust reply open');
  BEGIN
    INSERT INTO public.job_messages (job_id, sender_id, body) VALUES (job_closed_a, cust_a, 'Msg after close');
    RAISE EXCEPTION 'Customer A inserted message into closed job channel';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Customer A cannot self-approve society_members
  BEGIN
    INSERT INTO public.society_members (user_id, flat_id, status) VALUES (cust_a, flat_b1, 'approved');
    RAISE EXCEPTION 'Customer A self-approved society_members row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO public.society_members (user_id, flat_id, status) VALUES (cust_a, flat_b1, 'pending');

  -- Customer A cannot direct-insert warranty_claims (must use SECURITY DEFINER function)
  BEGIN
    INSERT INTO public.warranty_claims (job_id, reason) VALUES (job_assigned_a, 'Bypass attempt');
    RAISE EXCEPTION 'Customer A inserted directly into warranty_claims';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3. WORKER A TESTS
  PERFORM pg_catalog.set_config('app.user_id', worker_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  -- Proof (a): Unassigned open job (job_open_a) MUST NOT be readable by worker_a
  IF EXISTS (SELECT 1 FROM public.jobs WHERE id = job_open_a OR status = 'open') THEN
    RAISE EXCEPTION 'Worker A read an open job directly!';
  END IF;
  IF (SELECT count(*) FROM public.jobs) <> 2 THEN
    RAISE EXCEPTION 'Worker A expected 2 assigned jobs (job_assigned_a, job_closed_a), got %', (SELECT count(*) FROM public.jobs);
  END IF;

  -- Proof (c): Worker A sees own job_offers, payout_accounts, payouts, warranty_holds; sees 0 of Worker B's
  IF (SELECT count(*) FROM public.job_offers) <> 1 OR EXISTS (SELECT 1 FROM public.job_offers WHERE worker_id = worker_b) THEN
    RAISE EXCEPTION 'Worker A job_offers isolation failed';
  END IF;
  IF (SELECT count(*) FROM public.payout_accounts) <> 1 OR EXISTS (SELECT 1 FROM public.payout_accounts WHERE user_id = worker_b) THEN
    RAISE EXCEPTION 'Worker A payout_accounts isolation failed';
  END IF;
  IF (SELECT count(*) FROM public.payouts) <> 1 OR EXISTS (SELECT 1 FROM public.payouts WHERE recipient_user_id = worker_b) THEN
    RAISE EXCEPTION 'Worker A payouts isolation failed';
  END IF;
  IF (SELECT count(*) FROM public.warranty_holds) <> 1 THEN
    RAISE EXCEPTION 'Worker A warranty_holds count <> 1';
  END IF;

  -- Worker A sees open drives (drive_a) + claimed drives, cannot see societies/refunds/incidents of others
  IF (SELECT count(*) FROM public.drives) <> 1 THEN RAISE EXCEPTION 'Worker A drives count <> 1'; END IF;
  IF (SELECT count(*) FROM public.societies) <> 0 THEN RAISE EXCEPTION 'Worker A read societies'; END IF;
  IF (SELECT count(*) FROM public.refunds) <> 0 THEN RAISE EXCEPTION 'Worker A read refunds'; END IF;

  -- Rework worker sees claim_a via warranty_claims & cust_a via public_profiles
  PERFORM pg_catalog.set_config('app.user_id', rework_w::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);
  IF (SELECT count(*) FROM public.warranty_claims) <> 1 THEN RAISE EXCEPTION 'Rework worker did not see assigned claim'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.public_profiles WHERE id = cust_a) THEN RAISE EXCEPTION 'Rework worker did not see customer in public_profiles'; END IF;

  -- 4. SOCIETY ADMIN A TESTS
  PERFORM pg_catalog.set_config('app.user_id', admin_a::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);

  -- Proof (d): Admin A sees only Society A drives, flats, members, payouts, society_drive_jobs; zero of Society B
  IF (SELECT count(*) FROM public.societies) <> 1 OR EXISTS (SELECT 1 FROM public.societies WHERE id = soc_b) THEN
    RAISE EXCEPTION 'Admin A societies isolation failed';
  END IF;
  IF (SELECT count(*) FROM public.flats) <> 1 OR EXISTS (SELECT 1 FROM public.flats WHERE society_id = soc_b) THEN
    RAISE EXCEPTION 'Admin A flats isolation failed';
  END IF;
  IF (SELECT count(*) FROM public.drives) <> 1 OR EXISTS (SELECT 1 FROM public.drives WHERE society_id = soc_b) THEN
    RAISE EXCEPTION 'Admin A drives isolation failed';
  END IF;
  -- Note: cust_a had a pending request added on flat_b1 earlier, which belongs to soc_b, so Admin A sees ONLY cust_a's row on flat_a1
  IF (SELECT count(*) FROM public.society_members) <> 1 THEN
    RAISE EXCEPTION 'Admin A society_members isolation failed';
  END IF;
  IF (SELECT count(*) FROM public.payouts) <> 1 THEN
    RAISE EXCEPTION 'Admin A payouts count <> 1';
  END IF;

  -- Admin A MUST NOT read jobs directly, MUST read safe columns via society_drive_jobs
  IF (SELECT count(*) FROM public.jobs) <> 0 THEN
    RAISE EXCEPTION 'Society Admin A was able to read jobs table directly!';
  END IF;
  IF (SELECT count(*) FROM public.society_drive_jobs) <> 1 OR EXISTS (SELECT 1 FROM public.society_drive_jobs WHERE drive_id = drive_b) THEN
    RAISE EXCEPTION 'Society Admin A society_drive_jobs isolation failed';
  END IF;

  -- Admin A sees Society A member in public_profiles, NOT Society B member
  IF NOT EXISTS (SELECT 1 FROM public.public_profiles WHERE id = cust_a) THEN
    RAISE EXCEPTION 'Admin A did not see Society A member in public_profiles';
  END IF;
  IF EXISTS (SELECT 1 FROM public.public_profiles WHERE id = cust_b) THEN
    RAISE EXCEPTION 'Admin A saw Society B member in public_profiles';
  END IF;

  -- societies trigger: Admin A CAN update name & address, CANNOT update commission_bps, admin_user_id, or location
  UPDATE public.societies SET name = 'Society Alpha Renamed', address = 'New Indiranagar Addr' WHERE id = soc_a;

  BEGIN
    UPDATE public.societies SET commission_bps = 900 WHERE id = soc_a;
    RAISE EXCEPTION 'Admin A was allowed to change commission_bps!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.societies SET admin_user_id = admin_b WHERE id = soc_a;
    RAISE EXCEPTION 'Admin A was allowed to change admin_user_id!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.societies SET location = ST_SetSRID(ST_MakePoint(77.0, 12.0), 4326)::geography WHERE id = soc_a;
    RAISE EXCEPTION 'Admin A was allowed to change location!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 5. SUPER ADMIN (OPS) TESTS
  PERFORM pg_catalog.set_config('app.user_id', ops_u::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  IF (SELECT count(*) FROM public.users) <> 8 THEN RAISE EXCEPTION 'Ops users count <> 8'; END IF;
  IF (SELECT count(*) FROM public.jobs) <> 6 THEN RAISE EXCEPTION 'Ops jobs count <> 6'; END IF;
  IF (SELECT count(*) FROM public.public_profiles) <> 8 THEN RAISE EXCEPTION 'Ops public_profiles count <> 8'; END IF;
  IF (SELECT count(*) FROM public.device_tokens) <> 0 THEN RAISE EXCEPTION 'Ops should have 0 access to device_tokens'; END IF;

  -- Ops CAN update commission_bps on societies
  UPDATE public.societies SET commission_bps = 300 WHERE id = soc_a;

  -- Ops still CANNOT access webhook_events via giggs_app
  BEGIN
    PERFORM 1 FROM public.webhook_events;
    RAISE EXCEPTION 'Ops giggs_app accessed webhook_events directly!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;

ROLLBACK;
