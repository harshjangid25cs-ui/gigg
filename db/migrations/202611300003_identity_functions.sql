-- migrate:up

CREATE OR REPLACE FUNCTION public.app_user_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  raw_val text;
BEGIN
  raw_val := NULLIF(pg_catalog.current_setting('app.user_id', true), '');
  IF raw_val IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN raw_val::uuid;
EXCEPTION
  WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE NULLIF(pg_catalog.current_setting('app.role', true), '')
    WHEN 'customer' THEN 'customer'
    WHEN 'worker' THEN 'worker'
    WHEN 'society_admin' THEN 'society_admin'
    WHEN 'super_admin' THEN 'super_admin'
    ELSE NULL
  END;
$$;

ALTER FUNCTION public.app_user_id() OWNER TO giggs_owner;
ALTER FUNCTION public.app_role() OWNER TO giggs_owner;

REVOKE ALL ON FUNCTION public.app_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_role() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.app_user_id() TO giggs_app;
GRANT EXECUTE ON FUNCTION public.app_role() TO giggs_app;

-- migrate:down

REVOKE ALL ON FUNCTION public.app_role() FROM giggs_app;
REVOKE ALL ON FUNCTION public.app_user_id() FROM giggs_app;

DROP FUNCTION IF EXISTS public.app_role();
DROP FUNCTION IF EXISTS public.app_user_id();
