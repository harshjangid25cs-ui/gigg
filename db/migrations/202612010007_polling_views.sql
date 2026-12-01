-- migrate:up

-- ==================== T06: SECURITY-BARRIER POLLING VIEWS & TICK BATCH SUPPORT ====================
-- Creates:
--   1. public.worker_open_offers      : Redacted active 'sent' offers joined to services.name
--                                       without exposing open jobs rows or customer PII.
--   2. public.assigned_worker_profiles: Assigned worker's full_name + avg_rating + rating_count
--                                       strictly for the owning customer (and super_admin).
-- Also extends public.advance_wave(NULL, config) for the system tick scheduler (withSystem())
-- so the scheduler can advance all eligible open jobs without exposing jobs rows to unset roles.

CREATE OR REPLACE VIEW public.worker_open_offers
WITH (security_barrier = true) AS
SELECT
  jo.id                 AS offer_id,
  jo.job_id             AS job_id,
  s.name                AS service,
  jo.approx_distance_km AS approx_distance_km,
  jo.offered_price      AS offered_price,
  jo.wave_number        AS wave_number,
  jo.offered_at         AS offered_at,
  jo.expires_at         AS expires_at
FROM public.job_offers jo
JOIN public.jobs j ON j.id = jo.job_id
JOIN public.services s ON s.id = j.service_id
WHERE (select public.app_role()) = 'worker'
  AND (select public.app_user_id()) IS NOT NULL
  AND jo.worker_id = (select public.app_user_id())
  AND jo.status = 'sent'::public.offer_status
  AND jo.expires_at > now()
  AND j.status = 'open'::public.job_status
  AND (j.expires_at IS NULL OR j.expires_at > now());

ALTER VIEW public.worker_open_offers OWNER TO giggs_owner;
REVOKE ALL ON public.worker_open_offers FROM PUBLIC;
GRANT SELECT ON public.worker_open_offers TO giggs_app;


CREATE OR REPLACE VIEW public.assigned_worker_profiles
WITH (security_barrier = true) AS
SELECT
  j.id            AS job_id,
  wp.user_id      AS worker_id,
  u.full_name     AS full_name,
  wp.avg_rating   AS avg_rating,
  wp.rating_count AS rating_count
FROM public.jobs j
JOIN public.worker_profiles wp ON wp.user_id = j.worker_id
JOIN public.users u ON u.id = wp.user_id
WHERE (select public.app_user_id()) IS NOT NULL
  AND j.worker_id IS NOT NULL
  AND (
    (select public.app_role()) = 'super_admin'
    OR (
      (select public.app_role()) = 'customer'
      AND j.customer_id = (select public.app_user_id())
    )
  );

ALTER VIEW public.assigned_worker_profiles OWNER TO giggs_owner;
REVOKE ALL ON public.assigned_worker_profiles FROM PUBLIC;
GRANT SELECT ON public.assigned_worker_profiles TO giggs_app;


-- Extend advance_wave() so passing p_job_id := NULL under system context (both app.user_id
-- and app.role unset) idempotently advances all eligible open jobs in one atomic call.
CREATE OR REPLACE FUNCTION public.advance_wave(
  p_job_id uuid,
  p_config jsonb DEFAULT NULL
)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_batch_job_id     uuid;
  v_total_created    int := 0;
  v_job_id           uuid;
  v_customer_id      uuid;
  v_status           public.job_status;
  v_location         geography(Point, 4326);
  v_base_price       numeric(10,2);
  v_expires_at       timestamptz;
  v_skill_id         uuid;
  v_required_level   public.skill_level;
  v_curr_wave        int;
  v_curr_expires_at  timestamptz;
  v_next_wave        int;
  v_freshness_secs   int;
  v_radius_m         double precision;
  v_min_rating       numeric(3,2);
  v_ttl_secs         int;
  v_offer_expires_at timestamptz;
  v_inserted_count   int := 0;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  -- Batch mode for internal scheduler tick: p_job_id IS NULL requires system context
  IF p_job_id IS NULL THEN
    IF v_role IS NOT NULL OR v_actor_id IS NOT NULL THEN
      RAISE EXCEPTION 'forbidden: system context required for batch advance_wave'
        USING ERRCODE = '42501';
    END IF;

    FOR v_batch_job_id IN
      SELECT j.id
      FROM public.jobs j
      WHERE j.status = 'open'::public.job_status
        AND (j.expires_at IS NULL OR j.expires_at > now())
      ORDER BY j.created_at ASC
    LOOP
      v_total_created := v_total_created + public.advance_wave(v_batch_job_id, p_config);
    END LOOP;

    RETURN v_total_created;
  END IF;

  -- Lock the job row first to serialize concurrent wave advances
  SELECT
    j.id,
    j.customer_id,
    j.status,
    j.location,
    j.base_price,
    j.expires_at,
    s.skill_id,
    s.required_level
  INTO
    v_job_id,
    v_customer_id,
    v_status,
    v_location,
    v_base_price,
    v_expires_at,
    v_skill_id,
    v_required_level
  FROM public.jobs j
  JOIN public.services s ON s.id = j.service_id
  WHERE j.id = p_job_id
  FOR UPDATE OF j;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  -- Authorization: customer owner, super_admin, or internal system (both unset)
  IF NOT (
    (v_role IS NULL AND v_actor_id IS NULL)
    OR (v_role = 'super_admin' AND v_actor_id IS NOT NULL)
    OR (v_role = 'customer' AND v_actor_id IS NOT NULL AND v_customer_id = v_actor_id)
  ) THEN
    RAISE EXCEPTION 'forbidden: caller cannot advance wave for this job'
      USING ERRCODE = '42501';
  END IF;

  -- Only open, unexpired jobs can dispatch offers (idempotent no-op otherwise)
  IF v_status <> 'open'::public.job_status THEN
    RETURN 0;
  END IF;
  IF v_expires_at IS NOT NULL AND v_expires_at <= now() THEN
    RETURN 0;
  END IF;

  -- Check current highest wave and whether it is still active
  SELECT
    COALESCE(MAX(wave_number), 0),
    MAX(expires_at)
  INTO v_curr_wave, v_curr_expires_at
  FROM public.job_offers
  WHERE job_id = p_job_id;

  IF v_curr_wave > 0 AND v_curr_expires_at > now() THEN
    RETURN 0;
  END IF;

  v_next_wave := v_curr_wave + 1;

  -- Resolve dispatch tunables from p_config JSONB or provisional defaults (P-10 / D-07)
  v_freshness_secs := COALESCE(
    NULLIF(p_config ->> 'freshnessWindowSeconds', '')::int,
    900
  );

  IF v_next_wave = 1 THEN
    v_radius_m   := COALESCE((p_config -> 'wave1' ->> 'radiusMeters')::double precision, 3000);
    v_min_rating := COALESCE((p_config -> 'wave1' ->> 'minRating')::numeric(3,2), 4.00);
    v_ttl_secs   := COALESCE((p_config -> 'wave1' ->> 'ttlSeconds')::int, 30);
  ELSIF v_next_wave = 2 THEN
    v_radius_m   := COALESCE((p_config -> 'wave2' ->> 'radiusMeters')::double precision, 6000);
    v_min_rating := COALESCE((p_config -> 'wave2' ->> 'minRating')::numeric(3,2), 3.50);
    v_ttl_secs   := COALESCE((p_config -> 'wave2' ->> 'ttlSeconds')::int, 60);
  ELSE
    v_radius_m   := COALESCE((p_config -> 'wave3Plus' ->> 'radiusMeters')::double precision, 10000);
    v_min_rating := COALESCE((p_config -> 'wave3Plus' ->> 'minRating')::numeric(3,2), 0.00);
    v_ttl_secs   := COALESCE((p_config -> 'wave3Plus' ->> 'ttlSeconds')::int, 60);
  END IF;

  v_offer_expires_at := now() + make_interval(secs => v_ttl_secs);
  IF v_expires_at IS NOT NULL THEN
    v_offer_expires_at := LEAST(v_offer_expires_at, v_expires_at);
  END IF;

  -- Insert redacted offers for eligible workers using GiST-indexed ST_DWithin on geography
  INSERT INTO public.job_offers (
    job_id,
    worker_id,
    wave_number,
    approx_distance_km,
    offered_price,
    status,
    expires_at
  )
  SELECT
    v_job_id,
    wp.user_id,
    v_next_wave,
    ROUND((public.ST_Distance(wp.location, v_location) / 1000.0)::numeric, 1),
    v_base_price,
    'sent'::public.offer_status,
    v_offer_expires_at
  FROM public.worker_profiles wp
  JOIN public.worker_skills ws ON ws.worker_id = wp.user_id
  WHERE wp.kyc_status = 'verified'::public.kyc_status
    AND wp.is_available = true
    AND wp.location IS NOT NULL
    AND wp.last_seen_at IS NOT NULL
    AND wp.last_seen_at >= now() - make_interval(secs => v_freshness_secs)
    AND ws.skill_id = v_skill_id
    AND ws.skill_level >= v_required_level
    AND (
      (wp.rating_count > 0 AND wp.avg_rating >= v_min_rating)
      OR (v_next_wave > 1 AND wp.rating_count = 0)
    )
    AND public.ST_DWithin(wp.location, v_location, v_radius_m)
    AND wp.user_id <> v_customer_id
    AND NOT EXISTS (
      SELECT 1
      FROM public.job_offers existing
      WHERE existing.job_id = v_job_id
        AND existing.worker_id = wp.user_id
    )
  ON CONFLICT (job_id, worker_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted_count = ROW_COUNT;
  RETURN v_inserted_count;
END;
$$;

ALTER FUNCTION public.advance_wave(uuid, jsonb) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.advance_wave(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.advance_wave(uuid, jsonb) TO giggs_app;


-- migrate:down

REVOKE ALL ON public.assigned_worker_profiles FROM giggs_app;
DROP VIEW IF EXISTS public.assigned_worker_profiles;
REVOKE ALL ON public.worker_open_offers FROM giggs_app;
DROP VIEW IF EXISTS public.worker_open_offers;
