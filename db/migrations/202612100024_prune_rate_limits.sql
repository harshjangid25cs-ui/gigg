-- migrate:up

-- ==================== LAUNCH POLISH: EXPIRED RATE-LIMIT BUCKET PRUNING ====================
-- Adds a system-only SECURITY DEFINER RPC prune_expired_rate_limits() invoked by /api/internal/tick
-- so public.rate_limit_buckets never grows unbounded on Neon Free Tier storage.

CREATE OR REPLACE FUNCTION public.prune_expired_rate_limits(
  p_older_than_seconds integer DEFAULT 86400
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only prune_expired_rate_limits'
      USING ERRCODE = '42501';
  END IF;

  IF p_older_than_seconds IS NULL OR p_older_than_seconds < 60 OR p_older_than_seconds > 2592000 THEN
    RAISE EXCEPTION 'validation_failed: p_older_than_seconds must be between 60 and 2592000'
      USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.rate_limit_buckets
   WHERE window_started_at < pg_catalog.now() - pg_catalog.make_interval(secs => p_older_than_seconds);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

ALTER FUNCTION public.prune_expired_rate_limits(integer) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.prune_expired_rate_limits(integer) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.prune_expired_rate_limits(integer) TO giggs_app;

-- migrate:down

REVOKE ALL ON FUNCTION public.prune_expired_rate_limits(integer) FROM giggs_app;
DROP FUNCTION IF EXISTS public.prune_expired_rate_limits(integer);
