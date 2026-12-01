-- migrate:up

-- ==================== T05: GEO-FILTERED WAVE DISPATCH & ATOMIC CLAIM ====================
-- Implements:
--   1. public.advance_wave(p_job_id uuid, p_config jsonb DEFAULT NULL) -> int
--   2. public.claim_job(p_job_id uuid, p_arrival_otp_hash text DEFAULT NULL) -> public.jobs
--
-- Security:
--   - Both run as SECURITY DEFINER, owned by giggs_owner, SET search_path = public, pg_temp
--     (needed for PostGIS geography operators inside ST_DWithin and pgcrypto functions).
--   - All table references are explicitly schema-qualified (public.*).
--   - Actors are read strictly from public.app_user_id() / public.app_role().
--   - REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO giggs_app.

-- Restore SELECT on PostGIS spatial_ref_sys for giggs_owner and giggs_app
-- (202611300002's REVOKE ALL ON ALL TABLES IN SCHEMA public stripped it, causing
-- ST_Distance/ST_DWithin lookups on cold Postgres backends to fail with permission denied).
GRANT SELECT ON public.spatial_ref_sys TO giggs_owner, giggs_app;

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


CREATE OR REPLACE FUNCTION public.claim_job(
  p_job_id           uuid,
  p_arrival_otp_hash text DEFAULT NULL
)
RETURNS public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_offer          public.job_offers%ROWTYPE;
  v_customer_id    uuid;
  v_kyc_status     public.kyc_status;
  v_is_available   boolean;
  v_worker_level   public.skill_level;
  v_required_level public.skill_level;
  v_rand_bytes     bytea;
  v_raw_otp        text;
  v_otp_hash       text;
  v_claimed_job    public.jobs%ROWTYPE;
  v_existing_job   public.jobs%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  -- 1. Caller must be an authenticated worker
  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  -- 2. Verify worker's offer row
  SELECT *
  INTO v_offer
  FROM public.job_offers
  WHERE job_id = p_job_id
    AND worker_id = v_actor_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'forbidden: no offer for this job' USING ERRCODE = '42501';
  END IF;

  -- Same-winner idempotent retry check
  IF v_offer.status = 'accepted'::public.offer_status THEN
    SELECT * INTO v_existing_job FROM public.jobs WHERE id = p_job_id;
    IF FOUND
       AND v_existing_job.status = 'assigned'::public.job_status
       AND v_existing_job.worker_id = v_actor_id THEN
      RETURN v_existing_job;
    END IF;
    RAISE EXCEPTION 'already_taken: job is no longer assigned to caller' USING ERRCODE = 'P0001';
  END IF;

  -- Offer already marked taken by the winning transaction in a concurrent race
  IF v_offer.status = 'already_taken'::public.offer_status THEN
    RAISE EXCEPTION 'already_taken: job has already been claimed' USING ERRCODE = 'P0001';
  END IF;

  IF v_offer.status <> 'sent'::public.offer_status OR v_offer.expires_at <= now() THEN
    RAISE EXCEPTION 'offer_expired: offer is no longer active' USING ERRCODE = 'P0001';
  END IF;

  -- 3. Re-check live worker eligibility and skill level at claim time
  SELECT
    j.customer_id,
    wp.kyc_status,
    wp.is_available,
    ws.skill_level,
    s.required_level
  INTO
    v_customer_id,
    v_kyc_status,
    v_is_available,
    v_worker_level,
    v_required_level
  FROM public.jobs j
  JOIN public.services s ON s.id = j.service_id
  JOIN public.worker_profiles wp ON wp.user_id = v_actor_id
  LEFT JOIN public.worker_skills ws
    ON ws.worker_id = v_actor_id
   AND ws.skill_id = s.skill_id
  WHERE j.id = p_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_customer_id = v_actor_id
     OR v_kyc_status IS DISTINCT FROM 'verified'::public.kyc_status
     OR v_is_available IS NOT TRUE
     OR v_worker_level IS NULL
     OR v_worker_level < v_required_level THEN
    RAISE EXCEPTION 'forbidden: worker not eligible' USING ERRCODE = '42501';
  END IF;

  -- 4. Compute arrival OTP hash (use caller-supplied hash if given; otherwise generate 4-digit OTP via pgcrypto)
  IF p_arrival_otp_hash IS NOT NULL AND length(btrim(p_arrival_otp_hash)) > 0 THEN
    v_otp_hash := btrim(p_arrival_otp_hash);
  ELSE
    v_rand_bytes := public.gen_random_bytes(2);
    v_raw_otp := lpad(
      ((pg_catalog.get_byte(v_rand_bytes, 0) * 256 + pg_catalog.get_byte(v_rand_bytes, 1)) % 10000)::text,
      4,
      '0'
    );
    v_otp_hash := encode(public.digest(v_raw_otp, 'sha256'), 'hex');
  END IF;

  -- Forward audit metadata to T04's trg_jobs_log_status_update trigger
  PERFORM pg_catalog.set_config(
    'job.transition_meta',
    jsonb_build_object(
      'via', 'claim_job',
      'offer_id', v_offer.id,
      'wave_number', v_offer.wave_number
    )::text,
    true
  );

  -- 5. Atomic first-claim-wins update: concurrent callers serialize on the row lock
  UPDATE public.jobs
  SET status           = 'assigned'::public.job_status,
      worker_id        = v_actor_id,
      claimed_at       = now(),
      arrival_otp_hash = v_otp_hash
  WHERE id = p_job_id
    AND status = 'open'::public.job_status
    AND (expires_at IS NULL OR expires_at > now())
  RETURNING * INTO v_claimed_job;

  IF NOT FOUND THEN
    PERFORM pg_catalog.set_config('job.transition_meta', '', true);

    SELECT * INTO v_existing_job FROM public.jobs WHERE id = p_job_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
    END IF;
    IF v_existing_job.status = 'open'::public.job_status
       AND v_existing_job.expires_at IS NOT NULL
       AND v_existing_job.expires_at <= now() THEN
      RAISE EXCEPTION 'job_expired: job has expired' USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'already_taken: job has already been claimed' USING ERRCODE = 'P0001';
  END IF;

  -- 6. Mark winning offer accepted and all other pending offers for this job already_taken
  UPDATE public.job_offers
  SET status       = 'accepted'::public.offer_status,
      responded_at = now()
  WHERE id = v_offer.id;

  UPDATE public.job_offers
  SET status       = 'already_taken'::public.offer_status,
      responded_at = now()
  WHERE job_id = p_job_id
    AND id <> v_offer.id
    AND status = 'sent'::public.offer_status;

  RETURN v_claimed_job;
END;
$$;

ALTER FUNCTION public.claim_job(uuid, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.claim_job(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_job(uuid, text) TO giggs_app;


-- migrate:down

REVOKE SELECT ON public.spatial_ref_sys FROM giggs_app, giggs_owner;
REVOKE ALL ON FUNCTION public.claim_job(uuid, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.claim_job(uuid, text);
REVOKE ALL ON FUNCTION public.advance_wave(uuid, jsonb) FROM giggs_app;
DROP FUNCTION IF EXISTS public.advance_wave(uuid, jsonb);
