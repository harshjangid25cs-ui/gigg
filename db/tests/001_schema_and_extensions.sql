BEGIN;

DO $$
DECLARE
  ext_count int;
  table_count int;
  enum_count int;
  gist_count int;
  net_rev numeric(10,2);
  u_id uuid;
  s_id uuid;
  svc_id uuid;
  j_id uuid;
  p_id uuid;
  near_count int;
BEGIN
  -- 1. Extensions
  SELECT count(*) INTO ext_count FROM pg_extension WHERE extname IN ('postgis', 'pgcrypto');
  IF ext_count <> 2 THEN
    RAISE EXCEPTION 'Expected postgis and pgcrypto extensions, found %', ext_count;
  END IF;

  -- 2. All 16 enums exist and skill_level ordering works
  SELECT count(*) INTO enum_count
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public'
    AND t.typtype = 'e'
    AND t.typname IN (
      'kyc_status', 'skill_level', 'membership_status', 'drive_status',
      'job_status', 'offer_status', 'revision_status', 'payment_status',
      'hold_status', 'payout_type', 'payout_status', 'refund_status',
      'claim_status', 'dispute_status', 'incident_type', 'incident_status'
    );
  IF enum_count <> 16 THEN
    RAISE EXCEPTION 'Expected 16 enums in public, found %', enum_count;
  END IF;

  IF NOT ('heavy'::public.skill_level >= 'standard'::public.skill_level) THEN
    RAISE EXCEPTION 'skill_level ordering check failed';
  END IF;

  -- 3. All 25 tables exist and are owned by giggs_owner
  SELECT count(*) INTO table_count
  FROM pg_tables
  WHERE schemaname = 'public'
    AND tableowner = 'giggs_owner'
    AND tablename IN (
      'users', 'device_tokens', 'payout_accounts', 'worker_profiles', 'skills',
      'worker_skills', 'services', 'societies', 'flats', 'society_members',
      'drives', 'jobs', 'job_offers', 'job_messages', 'price_revisions',
      'job_events', 'payments', 'warranty_holds', 'warranty_claims', 'payouts',
      'refunds', 'webhook_events', 'disputes', 'incidents', 'ratings'
    );
  IF table_count <> 25 THEN
    RAISE EXCEPTION 'Expected 25 giggs_owner tables, found %', table_count;
  END IF;

  -- 4. GIST indexes exist on PostGIS geography columns
  SELECT count(*) INTO gist_count
  FROM pg_indexes
  WHERE schemaname = 'public'
    AND indexname IN ('idx_workers_loc', 'idx_societies_loc', 'idx_jobs_loc', 'idx_incidents_loc')
    AND indexdef ILIKE '%USING gist%';
  IF gist_count <> 4 THEN
    RAISE EXCEPTION 'Expected 4 GIST indexes, found %', gist_count;
  END IF;

  -- 5. PostGIS ST_DWithin & generated column platform_net_revenue
  INSERT INTO public.users (full_name, phone) VALUES ('Test Customer', '+919900000001') RETURNING id INTO u_id;
  INSERT INTO public.skills (name) VALUES ('plumber') RETURNING id INTO s_id;
  INSERT INTO public.services (skill_id, name, visit_fee, base_rate)
    VALUES (s_id, 'Tap Fix', 99.00, 500.00) RETURNING id INTO svc_id;

  INSERT INTO public.jobs (box_code, customer_id, service_id, service_address, location, base_price)
  VALUES (
    'BOX123456789',
    u_id,
    svc_id,
    'Koramangala Block 4',
    ST_SetSRID(ST_MakePoint(77.6245, 12.9352), 4326)::geography,
    500.00
  ) RETURNING id INTO j_id;

  SELECT count(*) INTO near_count
  FROM public.jobs
  WHERE id = j_id
    AND ST_DWithin(location, ST_SetSRID(ST_MakePoint(77.6250, 12.9355), 4326)::geography, 1000);
  IF near_count <> 1 THEN
    RAISE EXCEPTION 'Expected ST_DWithin to match nearby job, matched %', near_count;
  END IF;

  INSERT INTO public.payments (
    job_id, total_amount, worker_initial_payout, warranty_hold_amount,
    platform_gross_fee, gateway_fee, gst_amount, society_admin_commission
  )
  VALUES (j_id, 500.00, 400.00, 40.00, 60.00, 10.00, 10.80, 10.00)
  RETURNING id, platform_net_revenue INTO p_id, net_rev;

  IF net_rev <> 29.20 THEN
    RAISE EXCEPTION 'Expected generated platform_net_revenue = 29.20, got %', net_rev;
  END IF;
END
$$;

ROLLBACK;
