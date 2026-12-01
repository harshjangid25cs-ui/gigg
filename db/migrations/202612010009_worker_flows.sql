-- migrate:up

-- ==================== T09: WORKER FLOWS (AVAILABILITY, OTP LOCKOUT & COMPLETION) ====================
-- 1. Add claim_seq, arrival_otp_attempts, arrival_otp_locked_until to public.jobs.
-- 2. Add public.set_worker_availability(is_available, lng, lat).
-- 3. Update public.claim_job(job_id, arrival_otp_hash) to increment claim_seq & reset OTP counters.
-- 4. Add public.set_job_arrival_otp_hash(job_id, claim_seq, arrival_otp_hash).
-- 5. Add public.record_arrival_otp_failure(job_id, max_attempts, lockout_seconds).
-- 6. Update public.transition_job(job_id, to_status, meta) for Transition 9 lockout guard,
--    Transition 11/14 OTP counter reset, and Transition 20 canonical after_photo_path persistence.

ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS claim_seq int NOT NULL DEFAULT 0 CHECK (claim_seq >= 0),
  ADD COLUMN IF NOT EXISTS arrival_otp_attempts int NOT NULL DEFAULT 0 CHECK (arrival_otp_attempts >= 0),
  ADD COLUMN IF NOT EXISTS arrival_otp_locked_until timestamptz;


-- -------------------- public.set_worker_availability --------------------
CREATE OR REPLACE FUNCTION public.set_worker_availability(
  p_is_available boolean,
  p_lng          double precision DEFAULT NULL,
  p_lat          double precision DEFAULT NULL
)
RETURNS TABLE (
  user_id      uuid,
  kyc_status   public.kyc_status,
  is_available boolean,
  lat          double precision,
  lng          double precision,
  last_seen_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_wp       public.worker_profiles%ROWTYPE;
  v_new_loc  geography(Point, 4326);
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  IF p_is_available IS NULL THEN
    RAISE EXCEPTION 'validation_failed: is_available is required' USING ERRCODE = 'P0001';
  END IF;

  IF (p_lng IS NULL) <> (p_lat IS NULL) THEN
    RAISE EXCEPTION 'validation_failed: both lng and lat must be provided together'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_lng IS NOT NULL AND p_lat IS NOT NULL THEN
    IF p_lat <> p_lat OR p_lng <> p_lng
       OR p_lat < -90.0 OR p_lat > 90.0
       OR p_lng < -180.0 OR p_lng > 180.0 THEN
      RAISE EXCEPTION 'invalid_location: coordinates out of bounds' USING ERRCODE = 'P0001';
    END IF;
    v_new_loc := public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::geography;
  END IF;

  SELECT *
  INTO v_wp
  FROM public.worker_profiles wp
  WHERE wp.user_id = v_actor_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'forbidden: worker profile not found' USING ERRCODE = '42501';
  END IF;

  IF p_is_available IS TRUE AND v_wp.kyc_status IS DISTINCT FROM 'verified'::public.kyc_status THEN
    RAISE EXCEPTION 'kyc_not_verified: worker KYC must be verified before going available'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.worker_profiles wp
  SET is_available = p_is_available,
      last_seen_at = now(),
      location     = COALESCE(v_new_loc, wp.location)
  WHERE wp.user_id = v_actor_id
  RETURNING
    wp.user_id,
    wp.kyc_status,
    wp.is_available,
    public.ST_Y(wp.location::geometry),
    public.ST_X(wp.location::geometry),
    wp.last_seen_at
  INTO
    user_id,
    kyc_status,
    is_available,
    lat,
    lng,
    last_seen_at;

  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.set_worker_availability(boolean, double precision, double precision)
  OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.set_worker_availability(boolean, double precision, double precision)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_worker_availability(boolean, double precision, double precision)
  TO giggs_app;


-- -------------------- public.claim_job (updated for claim_seq & OTP reset) --------------------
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

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_offer
  FROM public.job_offers
  WHERE job_id = p_job_id
    AND worker_id = v_actor_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'forbidden: no offer for this job' USING ERRCODE = '42501';
  END IF;

  IF v_offer.status = 'accepted'::public.offer_status THEN
    SELECT * INTO v_existing_job FROM public.jobs WHERE id = p_job_id;
    IF FOUND
       AND v_existing_job.status = 'assigned'::public.job_status
       AND v_existing_job.worker_id = v_actor_id THEN
      RETURN v_existing_job;
    END IF;
    RAISE EXCEPTION 'already_taken: job is no longer assigned to caller' USING ERRCODE = 'P0001';
  END IF;

  IF v_offer.status = 'already_taken'::public.offer_status THEN
    RAISE EXCEPTION 'already_taken: job has already been claimed' USING ERRCODE = 'P0001';
  END IF;

  IF v_offer.status <> 'sent'::public.offer_status OR v_offer.expires_at <= now() THEN
    RAISE EXCEPTION 'offer_expired: offer is no longer active' USING ERRCODE = 'P0001';
  END IF;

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

  IF p_arrival_otp_hash IS NOT NULL AND length(btrim(p_arrival_otp_hash)) > 0 THEN
    v_otp_hash := lower(btrim(p_arrival_otp_hash));
  ELSE
    v_rand_bytes := public.gen_random_bytes(2);
    v_raw_otp := lpad(
      ((pg_catalog.get_byte(v_rand_bytes, 0) * 256 + pg_catalog.get_byte(v_rand_bytes, 1)) % 10000)::text,
      4,
      '0'
    );
    v_otp_hash := encode(public.digest(v_raw_otp, 'sha256'), 'hex');
  END IF;

  PERFORM pg_catalog.set_config(
    'job.transition_meta',
    jsonb_build_object(
      'via', 'claim_job',
      'offer_id', v_offer.id,
      'wave_number', v_offer.wave_number
    )::text,
    true
  );

  UPDATE public.jobs
  SET status                   = 'assigned'::public.job_status,
      worker_id                = v_actor_id,
      claimed_at               = now(),
      arrival_otp_hash         = v_otp_hash,
      claim_seq                = claim_seq + 1,
      arrival_otp_attempts     = 0,
      arrival_otp_locked_until = NULL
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


-- -------------------- public.set_job_arrival_otp_hash --------------------
CREATE OR REPLACE FUNCTION public.set_job_arrival_otp_hash(
  p_job_id           uuid,
  p_claim_seq        int,
  p_arrival_otp_hash text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_job      public.jobs%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  IF p_arrival_otp_hash IS NULL OR p_arrival_otp_hash !~ '^[0-9a-fA-F]{64}$' THEN
    RAISE EXCEPTION 'validation_failed: invalid SHA-256 arrival OTP hash' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.worker_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
  END IF;

  IF v_job.status IS DISTINCT FROM 'assigned'::public.job_status
     OR v_job.claim_seq IS DISTINCT FROM p_claim_seq THEN
    RAISE EXCEPTION 'conflict: claim sequence mismatch for OTP hash assignment'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.jobs
  SET arrival_otp_hash         = lower(p_arrival_otp_hash),
      arrival_otp_attempts     = 0,
      arrival_otp_locked_until = NULL
  WHERE id = p_job_id;
END;
$$;

ALTER FUNCTION public.set_job_arrival_otp_hash(uuid, int, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.set_job_arrival_otp_hash(uuid, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_job_arrival_otp_hash(uuid, int, text) TO giggs_app;


-- -------------------- public.record_arrival_otp_failure --------------------
CREATE OR REPLACE FUNCTION public.record_arrival_otp_failure(
  p_job_id          uuid,
  p_max_attempts    int DEFAULT 5,
  p_lockout_seconds int DEFAULT 900
)
RETURNS TABLE (
  outcome      text,
  attempts     int,
  locked_until timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id      uuid;
  v_role          text;
  v_job           public.jobs%ROWTYPE;
  v_next_attempts int;
  v_locked_until  timestamptz := NULL;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.worker_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
  END IF;

  IF v_job.status IS DISTINCT FROM 'assigned'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: job is not awaiting arrival OTP'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.arrival_otp_locked_until IS NOT NULL AND v_job.arrival_otp_locked_until > now() THEN
    outcome      := 'locked';
    attempts     := v_job.arrival_otp_attempts;
    locked_until := v_job.arrival_otp_locked_until;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.arrival_otp_locked_until IS NOT NULL AND v_job.arrival_otp_locked_until <= now() THEN
    v_next_attempts := 1;
  ELSE
    v_next_attempts := v_job.arrival_otp_attempts + 1;
  END IF;

  IF v_next_attempts >= p_max_attempts THEN
    v_locked_until := now() + pg_catalog.make_interval(secs => p_lockout_seconds);
  END IF;

  UPDATE public.jobs
  SET arrival_otp_attempts     = v_next_attempts,
      arrival_otp_locked_until = v_locked_until
  WHERE id = p_job_id;

  outcome      := CASE WHEN v_locked_until IS NOT NULL THEN 'locked_on_attempt' ELSE 'invalid_otp' END;
  attempts     := v_next_attempts;
  locked_until := v_locked_until;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.record_arrival_otp_failure(uuid, int, int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.record_arrival_otp_failure(uuid, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_arrival_otp_failure(uuid, int, int) TO giggs_app;


-- -------------------- public.transition_job (T09 extensions) --------------------
CREATE OR REPLACE FUNCTION public.transition_job(
  p_job_id  uuid,
  p_to      public.job_status,
  p_meta    jsonb DEFAULT NULL
)
RETURNS public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id             uuid;
  v_role                 text;
  v_job                  public.jobs%ROWTYPE;
  v_updated              public.jobs%ROWTYPE;
  v_new_worker_id        uuid;
  v_new_claimed_at       timestamptz;
  v_new_cancelled_at     timestamptz;
  v_new_completed_at     timestamptz;
  v_new_final_price      numeric(10,2);
  v_new_after_photo_path text;
  v_new_otp_attempts     int;
  v_new_otp_locked_until timestamptz;
  v_meta_after_photo     text;
  v_pending_amount       numeric(10,2);
  v_visit_fee            numeric(10,2);
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  v_new_worker_id        := v_job.worker_id;
  v_new_claimed_at       := v_job.claimed_at;
  v_new_cancelled_at     := v_job.cancelled_at;
  v_new_completed_at     := v_job.completed_at;
  v_new_final_price      := v_job.final_price;
  v_new_after_photo_path := v_job.after_photo_path;
  v_new_otp_attempts     := v_job.arrival_otp_attempts;
  v_new_otp_locked_until := v_job.arrival_otp_locked_until;

  CASE

    WHEN v_job.status = 'queued_for_drive' AND p_to = 'assigned' THEN
      RAISE EXCEPTION 'invalid_job_transition: use claim_drive() for queued_for_drive -> assigned'
        USING ERRCODE = 'P0001';

    WHEN v_job.status = 'queued_for_drive' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'queued_for_drive' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at := now();

    WHEN v_job.status = 'open' AND p_to = 'assigned' THEN
      RAISE EXCEPTION 'invalid_job_transition: use claim_job() for open -> assigned'
        USING ERRCODE = 'P0001';

    WHEN v_job.status = 'open' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'open' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at := now();

    -- Transition 9: assigned → arrived_on_site  (worker who holds the job; OTP verified & unlocked)
    WHEN v_job.status = 'assigned' AND p_to = 'arrived_on_site' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      IF v_job.arrival_otp_locked_until IS NOT NULL
         AND v_job.arrival_otp_locked_until > now() THEN
        RAISE EXCEPTION 'otp_locked: arrival OTP verification is temporarily locked'
          USING ERRCODE = 'P0001';
      END IF;
      v_new_otp_attempts     := 0;
      v_new_otp_locked_until := NULL;

    WHEN v_job.status = 'assigned' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at := now();

    WHEN v_job.status = 'assigned' AND p_to = 'open' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      IF v_job.drive_id IS NOT NULL THEN
        RAISE EXCEPTION 'drive job cannot revert to open; use cancelled_by_worker instead'
          USING ERRCODE = 'P0001';
      END IF;
      IF v_job.expires_at IS NULL OR v_job.expires_at <= now() THEN
        RAISE EXCEPTION 'job has expired; use cancelled_by_worker instead'
          USING ERRCODE = 'P0001';
      END IF;
      v_new_worker_id        := NULL;
      v_new_claimed_at       := NULL;
      v_new_cancelled_at     := now();
      v_new_otp_attempts     := 0;
      v_new_otp_locked_until := NULL;

    WHEN v_job.status = 'assigned' AND p_to = 'cancelled_by_worker' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      IF v_job.drive_id IS NULL
         AND v_job.expires_at IS NOT NULL
         AND v_job.expires_at > now() THEN
        RAISE EXCEPTION 'on-demand job before expiry must revert to open, not cancelled_by_worker'
          USING ERRCODE = 'P0001';
      END IF;
      v_new_cancelled_at := now();

    WHEN v_job.status = 'assigned' AND p_to = 'worker_no_show' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'worker_no_show' AND p_to = 'open' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;
      v_new_worker_id        := NULL;
      v_new_claimed_at       := NULL;
      v_new_otp_attempts     := 0;
      v_new_otp_locked_until := NULL;

    WHEN v_job.status = 'worker_no_show' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'arrived_on_site' AND p_to = 'in_progress' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'in_progress' AND p_to = 'price_revision_pending' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.price_revisions
        WHERE job_id = p_job_id AND status = 'pending'
      ) THEN
        RAISE EXCEPTION 'no pending price revision found for this job'
          USING ERRCODE = 'P0001';
      END IF;

    WHEN v_job.status = 'price_revision_pending' AND p_to = 'in_progress' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      SELECT proposed_amount INTO v_pending_amount
        FROM public.price_revisions
        WHERE job_id = p_job_id AND status = 'pending';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'no pending price revision found for this job'
          USING ERRCODE = 'P0001';
      END IF;
      UPDATE public.price_revisions
        SET status       = 'approved',
            responded_by = v_actor_id,
            responded_at = now()
        WHERE job_id = p_job_id AND status = 'pending';
      v_new_final_price := v_pending_amount;

    WHEN v_job.status = 'price_revision_pending' AND p_to = 'work_completed' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.price_revisions
        WHERE job_id = p_job_id AND status = 'pending'
      ) THEN
        RAISE EXCEPTION 'no pending price revision found for this job'
          USING ERRCODE = 'P0001';
      END IF;
      SELECT s.visit_fee INTO v_visit_fee
        FROM public.services s WHERE s.id = v_job.service_id;
      UPDATE public.price_revisions
        SET status       = 'rejected',
            responded_by = v_actor_id,
            responded_at = now()
        WHERE job_id = p_job_id AND status = 'pending';
      v_new_final_price  := v_visit_fee;
      v_new_completed_at := now();

    -- Transition 20: in_progress → work_completed  (worker; canonical after_photo_path persisted)
    WHEN v_job.status = 'in_progress' AND p_to = 'work_completed' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      v_meta_after_photo := NULLIF(pg_catalog.btrim(COALESCE(p_meta->>'after_photo_path', '')), '');
      IF v_new_after_photo_path IS NULL AND v_meta_after_photo IS NOT NULL THEN
        IF v_meta_after_photo !~ ('^jobs/' || p_job_id::text || '/after_photo/[0-9a-f-]{36}\.(jpg|png|webp)$') THEN
          RAISE EXCEPTION 'validation_failed: invalid after_photo_path format'
            USING ERRCODE = 'P0001';
        END IF;
        v_new_after_photo_path := v_meta_after_photo;
      END IF;
      IF v_new_after_photo_path IS NULL THEN
        RAISE EXCEPTION 'after_photo_path is required to complete the job'
          USING ERRCODE = 'P0001';
      END IF;
      v_new_completed_at := now();

    WHEN v_job.status = 'in_progress' AND p_to = 'disputed' THEN
      IF v_role IS NULL OR (v_role <> 'customer' AND v_role <> 'worker') THEN
        RAISE EXCEPTION 'forbidden: customer or worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_role = 'customer' AND v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      IF v_role = 'worker'
         AND (v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id) THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.disputes WHERE job_id = p_job_id AND status = 'open'
      ) THEN
        RAISE EXCEPTION 'no open dispute found for this job'
          USING ERRCODE = 'P0001';
      END IF;

    WHEN v_job.status = 'work_completed' AND p_to = 'paid_initial' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'work_completed' AND p_to = 'payment_failed' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'payment_failed' AND p_to = 'work_completed' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'payment_failed' AND p_to = 'disputed' THEN
      IF v_role IS NULL OR (v_role <> 'customer' AND v_role <> 'super_admin') THEN
        RAISE EXCEPTION 'forbidden: customer or super_admin role required'
          USING ERRCODE = '42501';
      END IF;
      IF v_role = 'customer' AND v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.disputes WHERE job_id = p_job_id AND status = 'open'
      ) THEN
        RAISE EXCEPTION 'no open dispute found for this job'
          USING ERRCODE = 'P0001';
      END IF;

    WHEN v_job.status = 'paid_initial' AND p_to = 'warranty_claim_under_review' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'paid_initial' AND p_to = 'closed' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'rework_in_progress' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'rework_in_progress' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'rework_in_progress' AND p_to = 'disputed' THEN
      IF v_role IS NULL THEN
        RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '42501';
      END IF;
      IF v_role NOT IN ('customer', 'worker', 'super_admin') THEN
        RAISE EXCEPTION 'forbidden: customer, worker, or super_admin role required'
          USING ERRCODE = '42501';
      END IF;
      IF v_role = 'customer' AND v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      IF v_role = 'worker' THEN
        IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
          IF NOT EXISTS (
            SELECT 1 FROM public.warranty_claims
            WHERE job_id = p_job_id AND rework_worker_id = v_actor_id
          ) THEN
            RAISE EXCEPTION 'forbidden: actor is not a party to this job'
              USING ERRCODE = '42501';
          END IF;
        END IF;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.disputes WHERE job_id = p_job_id AND status = 'open'
      ) THEN
        RAISE EXCEPTION 'no open dispute found for this job'
          USING ERRCODE = 'P0001';
      END IF;

    WHEN v_job.status = 'disputed' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    ELSE
      RAISE EXCEPTION 'invalid_job_transition: cannot transition job from % to %',
        v_job.status, p_to
        USING ERRCODE = 'P0001';

  END CASE;

  PERFORM pg_catalog.set_config('job.transition_meta', COALESCE(p_meta::text, ''), true);

  UPDATE public.jobs
     SET status                   = p_to,
         worker_id                = v_new_worker_id,
         claimed_at               = v_new_claimed_at,
         cancelled_at             = v_new_cancelled_at,
         completed_at             = v_new_completed_at,
         final_price              = v_new_final_price,
         after_photo_path         = v_new_after_photo_path,
         arrival_otp_attempts     = v_new_otp_attempts,
         arrival_otp_locked_until = v_new_otp_locked_until
   WHERE id = p_job_id
   RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.transition_job(uuid, public.job_status, jsonb) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.record_arrival_otp_failure(uuid, int, int) FROM giggs_app;
DROP FUNCTION IF EXISTS public.record_arrival_otp_failure(uuid, int, int);

REVOKE ALL ON FUNCTION public.set_job_arrival_otp_hash(uuid, int, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.set_job_arrival_otp_hash(uuid, int, text);

REVOKE ALL ON FUNCTION public.set_worker_availability(boolean, double precision, double precision) FROM giggs_app;
DROP FUNCTION IF EXISTS public.set_worker_availability(boolean, double precision, double precision);

ALTER TABLE public.jobs
  DROP COLUMN IF EXISTS arrival_otp_locked_until,
  DROP COLUMN IF EXISTS arrival_otp_attempts,
  DROP COLUMN IF EXISTS claim_seq;
