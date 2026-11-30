-- Transaction 1: Test unset, empty, malformed, valid actors, then COMMIT
BEGIN;
SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  uid uuid;
  r text;
  role_name text;
  test_uuid constant uuid := '11111111-1111-4111-8111-111111111111'::uuid;
BEGIN
  -- 1. Unset -> NULL
  IF public.app_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'Expected app_user_id() to be NULL when unset';
  END IF;
  IF public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'Expected app_role() to be NULL when unset';
  END IF;

  -- 2. Empty string -> NULL
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'Expected NULL for empty app.user_id/app.role';
  END IF;

  -- 3. Malformed UUID -> NULL (must not throw)
  PERFORM pg_catalog.set_config('app.user_id', 'not-a-valid-uuid', true);
  IF public.app_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'Expected NULL for malformed app.user_id';
  END IF;

  -- 4. Disallowed / wrong-case role names -> NULL
  FOREACH role_name IN ARRAY ARRAY['admin', 'CUSTOMER', 'system', 'postgres', 'giggs_owner'] LOOP
    PERFORM pg_catalog.set_config('app.role', role_name, true);
    IF public.app_role() IS NOT NULL THEN
      RAISE EXCEPTION 'Expected NULL for invalid role %', role_name;
    END IF;
  END LOOP;

  -- 5. Valid UUID + all 4 canonical roles
  PERFORM pg_catalog.set_config('app.user_id', test_uuid::text, true);
  uid := public.app_user_id();
  IF uid <> test_uuid THEN
    RAISE EXCEPTION 'Expected app_user_id() = %, got %', test_uuid, uid;
  END IF;

  FOREACH role_name IN ARRAY ARRAY['customer', 'worker', 'society_admin', 'super_admin'] LOOP
    PERFORM pg_catalog.set_config('app.role', role_name, true);
    r := public.app_role();
    IF r <> role_name THEN
      RAISE EXCEPTION 'Expected app_role() = %, got %', role_name, r;
    END IF;
  END LOOP;
END
$$;
COMMIT;

-- Transaction 2 (same connection after COMMIT): verify settings reverted to NULL, then set & ROLLBACK
BEGIN;
SET LOCAL ROLE giggs_app;

DO $$
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'Actor leaked across COMMIT! user_id=%, role=%', public.app_user_id(), public.app_role();
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', '22222222-2222-4222-8222-222222222222', true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);
END
$$;
ROLLBACK;

-- Transaction 3 (same connection after ROLLBACK): verify zero leak and unset-actor denial
BEGIN;
SET LOCAL ROLE giggs_app;

DO $$
DECLARE
  cnt int;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'Actor leaked across ROLLBACK! user_id=%, role=%', public.app_user_id(), public.app_role();
  END IF;

  SELECT count(*) INTO cnt FROM public.users;
  IF cnt <> 0 THEN
    RAISE EXCEPTION 'Unset actor should read 0 rows from users, got %', cnt;
  END IF;

  BEGIN
    INSERT INTO public.jobs (box_code, customer_id, service_id, service_address, location, base_price)
    VALUES ('UNSET1', gen_random_uuid(), gen_random_uuid(), 'Addr', ST_SetSRID(ST_MakePoint(77.6, 12.9), 4326)::geography, 100.00);
    RAISE EXCEPTION 'Unset actor was allowed to INSERT into jobs';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$$;
ROLLBACK;
