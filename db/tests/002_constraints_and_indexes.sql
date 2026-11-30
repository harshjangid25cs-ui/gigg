BEGIN;

DO $$
DECLARE
  cust_id uuid;
  worker_id uuid;
  admin_id uuid;
  soc_id uuid;
  flat_id uuid;
  skill_id uuid;
  svc_id uuid;
  job_id uuid;
  pay_id uuid;
  claim_id uuid;
BEGIN
  -- Seed base fixture rows
  INSERT INTO public.users (full_name, phone) VALUES ('Customer One', '+919900000010') RETURNING id INTO cust_id;
  INSERT INTO public.users (full_name, phone) VALUES ('Worker One', '+919900000011') RETURNING id INTO worker_id;
  INSERT INTO public.users (full_name, phone) VALUES ('Admin One', '+919900000012') RETURNING id INTO admin_id;
  INSERT INTO public.worker_profiles (user_id, kyc_status) VALUES (worker_id, 'verified');

  INSERT INTO public.skills (name) VALUES ('electrician') RETURNING id INTO skill_id;
  INSERT INTO public.services (skill_id, name, visit_fee, base_rate)
    VALUES (skill_id, 'Switch Repair', 99.00, 500.00) RETURNING id INTO svc_id;

  INSERT INTO public.societies (name, address, location, admin_user_id)
  VALUES (
    'Greenwoods',
    'HSR Sector 2',
    ST_SetSRID(ST_MakePoint(77.6400, 12.9121), 4326)::geography,
    admin_id
  ) RETURNING id INTO soc_id;

  INSERT INTO public.flats (society_id, block, flat_number)
  VALUES (soc_id, 'A', '101') RETURNING id INTO flat_id;

  -- 1. Unique (society_id, block, flat_number)
  BEGIN
    INSERT INTO public.flats (society_id, block, flat_number) VALUES (soc_id, 'A', '101');
    RAISE EXCEPTION 'Expected unique violation on duplicate (society_id, block, flat_number)';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- 2. Invalid device_tokens.platform
  BEGIN
    INSERT INTO public.device_tokens (user_id, token, platform) VALUES (cust_id, 'tok1', 'blackberry');
    RAISE EXCEPTION 'Expected check violation on invalid platform';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- 3. Invalid payout_accounts.account_type
  BEGIN
    INSERT INTO public.payout_accounts (user_id, account_type) VALUES (worker_id, 'crypto');
    RAISE EXCEPTION 'Expected check violation on invalid account_type';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- 4. Invalid societies.commission_bps
  BEGIN
    INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps)
    VALUES ('Bad BPS Low', 'Addr', ST_SetSRID(ST_MakePoint(77.64, 12.91), 4326)::geography, admin_id, -1);
    RAISE EXCEPTION 'Expected check violation on commission_bps < 0';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.societies (name, address, location, admin_user_id, commission_bps)
    VALUES ('Bad BPS High', 'Addr', ST_SetSRID(ST_MakePoint(77.64, 12.91), 4326)::geography, admin_id, 10001);
    RAISE EXCEPTION 'Expected check violation on commission_bps > 10000';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- 5. Jobs check: flat_id IS NOT NULL OR service_address IS NOT NULL
  BEGIN
    INSERT INTO public.jobs (box_code, customer_id, service_id, location, base_price)
    VALUES ('BOXBAD000001', cust_id, svc_id, ST_SetSRID(ST_MakePoint(77.64, 12.91), 4326)::geography, 500.00);
    RAISE EXCEPTION 'Expected check violation when both flat_id and service_address are NULL';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  INSERT INTO public.jobs (box_code, customer_id, flat_id, service_id, location, base_price)
  VALUES ('BOXGOOD00001', cust_id, flat_id, svc_id, ST_SetSRID(ST_MakePoint(77.64, 12.91), 4326)::geography, 500.00)
  RETURNING id INTO job_id;

  -- 6. Payments split sum mismatch
  BEGIN
    INSERT INTO public.payments (job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee)
    VALUES (job_id, 500.00, 400.00, 40.00, 50.00);
    RAISE EXCEPTION 'Expected check violation on payment split sum mismatch';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  INSERT INTO public.payments (job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee)
  VALUES (job_id, 500.00, 400.00, 40.00, 60.00)
  RETURNING id INTO pay_id;

  -- 7. Duplicate payouts for society_admin_commission (and worker_initial)
  INSERT INTO public.payouts (job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key)
  VALUES (job_id, pay_id, admin_id, 'society_admin_commission', 10.00, pay_id || ':society_admin_commission');

  BEGIN
    INSERT INTO public.payouts (job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key)
    VALUES (job_id, pay_id, admin_id, 'society_admin_commission', 10.00, pay_id || ':society_admin_commission:dup');
    RAISE EXCEPTION 'Expected unique violation on duplicate society_admin_commission payout';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- 8. Duplicate payouts for rework_worker on same claim_id
  INSERT INTO public.warranty_claims (job_id, rework_worker_id, reason)
  VALUES (job_id, worker_id, 'Pipe leaked again') RETURNING id INTO claim_id;

  INSERT INTO public.payouts (job_id, claim_id, recipient_user_id, payout_type, amount, idempotency_key)
  VALUES (job_id, claim_id, worker_id, 'rework_worker', 40.00, claim_id || ':rework_worker');

  BEGIN
    INSERT INTO public.payouts (job_id, claim_id, recipient_user_id, payout_type, amount, idempotency_key)
    VALUES (job_id, claim_id, worker_id, 'rework_worker', 40.00, claim_id || ':rework_worker:dup');
    RAISE EXCEPTION 'Expected unique violation on duplicate rework_worker payout for claim_id';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- 9. Remaining positive/range checks
  BEGIN
    INSERT INTO public.price_revisions (job_id, proposed_by, proposed_amount, reason)
    VALUES (job_id, worker_id, 0, 'Free');
    RAISE EXCEPTION 'Expected check violation on price_revisions.proposed_amount <= 0';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.warranty_holds (job_id, payment_id, amount, release_at)
    VALUES (job_id, pay_id, -1.00, now() + interval '48 hours');
    RAISE EXCEPTION 'Expected check violation on warranty_holds.amount < 0';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.payouts (job_id, payment_id, recipient_user_id, payout_type, amount, idempotency_key)
    VALUES (job_id, pay_id, worker_id, 'worker_initial', 0, 'zero_amt_key');
    RAISE EXCEPTION 'Expected check violation on payouts.amount <= 0';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.refunds (payment_id, job_id, amount, reason, idempotency_key)
    VALUES (pay_id, job_id, 0, 'No amount', 'zero_refund');
    RAISE EXCEPTION 'Expected check violation on refunds.amount <= 0';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.ratings (job_id, score) VALUES (job_id, 6);
    RAISE EXCEPTION 'Expected check violation on ratings.score > 5';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END
$$;

ROLLBACK;
