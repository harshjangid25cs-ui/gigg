BEGIN;

DO $$
DECLARE
  r RECORD;
  missing_rls int;
BEGIN
  -- 1. Verify giggs_app role flags
  SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin
  INTO r
  FROM pg_roles
  WHERE rolname = 'giggs_app';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Role giggs_app does not exist';
  END IF;

  IF r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolcanlogin THEN
    RAISE EXCEPTION 'Unsafe role attributes on giggs_app: super=%, createrole=%, createdb=%, bypassrls=%, canlogin=%',
      r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, r.rolcanlogin;
  END IF;

  -- 2. Verify RLS is enabled on all 25 tables
  SELECT count(*) INTO missing_rls
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname NOT IN ('spatial_ref_sys', 'schema_migrations')
    AND c.relrowsecurity = false;

  IF missing_rls > 0 THEN
    RAISE EXCEPTION 'Found % tables in public without RLS enabled', missing_rls;
  END IF;
END
$$;

SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cnt int;
BEGIN
  -- a) Direct writes on "via function" / server-only tables must fail with insufficient_privilege (42501)
  BEGIN
    INSERT INTO public.jobs (box_code, customer_id, service_id, service_address, location, base_price)
    VALUES ('UNAUTH1', gen_random_uuid(), gen_random_uuid(), 'Addr', ST_SetSRID(ST_MakePoint(77.6, 12.9), 4326)::geography, 100.00);
    RAISE EXCEPTION 'giggs_app was allowed to INSERT into jobs';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    UPDATE public.jobs SET status = 'closed';
    RAISE EXCEPTION 'giggs_app was allowed to UPDATE jobs';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.payments (job_id, total_amount, worker_initial_payout, warranty_hold_amount, platform_gross_fee)
    VALUES (gen_random_uuid(), 100.00, 80.00, 8.00, 12.00);
    RAISE EXCEPTION 'giggs_app was allowed to INSERT into payments';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.payouts (job_id, recipient_user_id, payout_type, amount, idempotency_key)
    VALUES (gen_random_uuid(), gen_random_uuid(), 'worker_initial', 100.00, 'hack');
    RAISE EXCEPTION 'giggs_app was allowed to INSERT into payouts';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    INSERT INTO public.warranty_holds (job_id, payment_id, amount, release_at)
    VALUES (gen_random_uuid(), gen_random_uuid(), 40.00, now());
    RAISE EXCEPTION 'giggs_app was allowed to INSERT into warranty_holds';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    UPDATE public.warranty_holds SET status = 'released_to_worker';
    RAISE EXCEPTION 'giggs_app was allowed to UPDATE warranty_holds';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    UPDATE public.job_messages SET body = 'tampered';
    RAISE EXCEPTION 'giggs_app was allowed to UPDATE job_messages';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    DELETE FROM public.job_messages;
    RAISE EXCEPTION 'giggs_app was allowed to DELETE job_messages';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- webhook_events: completely inaccessible to giggs_app
  BEGIN
    PERFORM 1 FROM public.webhook_events;
    RAISE EXCEPTION 'giggs_app was allowed to SELECT from webhook_events';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- b) Secret columns excluded from giggs_app SELECT grant
  BEGIN
    PERFORM provider_fund_account_id FROM public.payout_accounts;
    RAISE EXCEPTION 'giggs_app was allowed to SELECT payout_accounts.provider_fund_account_id';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    PERFORM kyc_provider_ref FROM public.worker_profiles;
    RAISE EXCEPTION 'giggs_app was allowed to SELECT worker_profiles.kyc_provider_ref';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- Safe columns are selectable (returns 0 rows due to RLS default-deny with no policies yet)
  SELECT count(*) INTO cnt FROM (
    SELECT id, user_id, account_type, account_last4 FROM public.payout_accounts
  ) safe_pa;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Expected 0 rows under default-deny RLS for payout_accounts, got %', cnt;
  END IF;

  SELECT count(*) INTO cnt FROM (
    SELECT user_id, kyc_status, aadhaar_last4, avg_rating FROM public.worker_profiles
  ) safe_wp;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Expected 0 rows under default-deny RLS for worker_profiles, got %', cnt;
  END IF;
END
$$;

ROLLBACK;
