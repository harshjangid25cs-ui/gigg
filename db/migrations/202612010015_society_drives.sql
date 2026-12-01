-- migrate:up

-- ==================== T15: SOCIETY MEMBERSHIP, DRIVES & ATOMIC CLAIM_DRIVE ====================
-- 1. public.enforce_job_drive_skill() trigger function + trg_jobs_enforce_drive_skill:
--    guarantees drive jobs strictly match drives.skill_id = services.skill_id.
-- 2. public.enforce_drives_state_transition() trigger function + trg_drives_guard_claim:
--    blocks direct 'open -> assigned' updates outside public.claim_drive().
-- 3. public.worker_open_drives security-barrier view:
--    redacted nearby open drives filtered to eligible verified/available workers via GiST ST_DWithin.
-- 4. SECURITY DEFINER functions (SET search_path = public, pg_temp, owned by giggs_owner,
--    REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO giggs_app):
--      - public.request_society_membership(p_society_id, p_flat_id)
--      - public.decide_society_membership(p_member_id, p_decision)
--      - public.create_society_drive(p_skill_id, p_scheduled_date, p_expires_at, p_society_id)
--      - public.open_society_drive(p_drive_id)
--      - public.claim_drive(p_drive_id)

-- -------------------- 1. Drive-job skill consistency trigger --------------------
CREATE OR REPLACE FUNCTION public.enforce_job_drive_skill()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_drive_skill_id   uuid;
  v_service_skill_id uuid;
BEGIN
  IF NEW.drive_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT d.skill_id INTO v_drive_skill_id
    FROM public.drives d
   WHERE d.id = NEW.drive_id;

  SELECT s.skill_id INTO v_service_skill_id
    FROM public.services s
   WHERE s.id = NEW.service_id;

  IF v_drive_skill_id IS NULL OR v_service_skill_id IS NULL OR v_drive_skill_id <> v_service_skill_id THEN
    RAISE EXCEPTION 'drive_skill_mismatch: job service skill does not match drive skill'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_job_drive_skill() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.enforce_job_drive_skill() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_jobs_enforce_drive_skill ON public.jobs;
CREATE TRIGGER trg_jobs_enforce_drive_skill
  BEFORE INSERT OR UPDATE OF drive_id, service_id ON public.jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_job_drive_skill();


-- -------------------- 2. Guard direct open -> assigned on public.drives --------------------
CREATE OR REPLACE FUNCTION public.enforce_drives_state_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status = 'open'::public.drive_status
     AND NEW.status = 'assigned'::public.drive_status
     AND COALESCE(pg_catalog.current_setting('drive.claiming', true), '') <> '1' THEN
    RAISE EXCEPTION 'invalid_drive_transition: use claim_drive() for open -> assigned'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_drives_state_transition() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.enforce_drives_state_transition() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_drives_guard_claim ON public.drives;
CREATE TRIGGER trg_drives_guard_claim
  BEFORE UPDATE OF status, claimed_by_worker_id ON public.drives
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_drives_state_transition();


-- -------------------- 3. Security-barrier view: public.worker_open_drives --------------------
CREATE OR REPLACE VIEW public.worker_open_drives
WITH (security_barrier = true) AS
SELECT
  d.id                                                                            AS drive_id,
  d.skill_id                                                                      AS skill_id,
  sk.name                                                                         AS skill_name,
  d.scheduled_date                                                                AS scheduled_date,
  d.expires_at                                                                    AS expires_at,
  agg.queued_jobs_count                                                           AS queued_jobs_count,
  agg.total_offered_price                                                         AS total_offered_price,
  agg.max_required_level                                                          AS max_required_level,
  ROUND((public.ST_Distance(soc.location, wp.location) / 1000.0)::numeric, 1)     AS approx_distance_km
FROM public.drives d
JOIN public.societies soc ON soc.id = d.society_id
JOIN public.skills sk ON sk.id = d.skill_id
JOIN public.worker_profiles wp ON wp.user_id = (select public.app_user_id())
JOIN public.worker_skills ws ON ws.worker_id = wp.user_id AND ws.skill_id = d.skill_id
JOIN LATERAL (
  SELECT
    COUNT(*)::int              AS queued_jobs_count,
    SUM(j.base_price)          AS total_offered_price,
    MAX(sv.required_level)     AS max_required_level,
    BOOL_OR(j.customer_id = wp.user_id) AS includes_self_job
  FROM public.jobs j
  JOIN public.services sv ON sv.id = j.service_id
  WHERE j.drive_id = d.id
    AND j.status = 'queued_for_drive'::public.job_status
) agg ON true
WHERE (select public.app_role()) = 'worker'
  AND (select public.app_user_id()) IS NOT NULL
  AND d.status = 'open'::public.drive_status
  AND d.expires_at > now()
  AND wp.kyc_status = 'verified'::public.kyc_status
  AND wp.is_available = true
  AND wp.location IS NOT NULL
  AND public.ST_DWithin(soc.location, wp.location, 10000.0)
  AND agg.queued_jobs_count >= 1
  AND agg.includes_self_job IS NOT TRUE
  AND ws.skill_level >= agg.max_required_level;

ALTER VIEW public.worker_open_drives OWNER TO giggs_owner;
REVOKE ALL ON public.worker_open_drives FROM PUBLIC;
GRANT SELECT ON public.worker_open_drives TO giggs_app;


-- -------------------- 4. public.request_society_membership --------------------
CREATE OR REPLACE FUNCTION public.request_society_membership(
  p_society_id uuid,
  p_flat_id    uuid
)
RETURNS TABLE (
  member_id uuid,
  status    public.membership_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id     uuid;
  v_role         text;
  v_flat         public.flats%ROWTYPE;
  v_existing     public.society_members%ROWTYPE;
  v_inserted     public.society_members%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  IF p_society_id IS NULL OR p_flat_id IS NULL THEN
    RAISE EXCEPTION 'validation_failed: society_id and flat_id are required'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.societies s WHERE s.id = p_society_id) THEN
    RAISE EXCEPTION 'society not found: %', p_society_id USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_flat FROM public.flats f WHERE f.id = p_flat_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'flat not found: %', p_flat_id USING ERRCODE = 'P0001';
  END IF;

  IF v_flat.society_id IS DISTINCT FROM p_society_id THEN
    RAISE EXCEPTION 'validation_failed: flat does not belong to requested society'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_existing
    FROM public.society_members sm
   WHERE sm.user_id = v_actor_id
     AND sm.flat_id = p_flat_id
   FOR UPDATE;

  IF FOUND THEN
    RAISE EXCEPTION 'already_requested: membership request already exists for this flat (status: %)',
      v_existing.status
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.society_members (
    user_id,
    flat_id,
    status
  ) VALUES (
    v_actor_id,
    p_flat_id,
    'pending'::public.membership_status
  )
  RETURNING * INTO v_inserted;

  member_id := v_inserted.id;
  status    := v_inserted.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.request_society_membership(uuid, uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.request_society_membership(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_society_membership(uuid, uuid) TO giggs_app;


-- -------------------- 5. public.decide_society_membership --------------------
CREATE OR REPLACE FUNCTION public.decide_society_membership(
  p_member_id uuid,
  p_decision  text
)
RETURNS TABLE (
  member_id uuid,
  status    public.membership_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_member         public.society_members%ROWTYPE;
  v_admin_user_id  uuid;
  v_target_status  public.membership_status;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role NOT IN ('society_admin', 'super_admin') THEN
    RAISE EXCEPTION 'forbidden: society_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_member_id IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'validation_failed: decision must be approve or reject'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT sm.*, s.admin_user_id
    INTO v_member.id, v_member.user_id, v_member.flat_id, v_member.status,
         v_member.approved_by, v_member.approved_at, v_member.created_at,
         v_admin_user_id
    FROM public.society_members sm
    JOIN public.flats f ON f.id = sm.flat_id
    JOIN public.societies s ON s.id = f.society_id
   WHERE sm.id = p_member_id
   FOR UPDATE OF sm;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'member not found: %', p_member_id USING ERRCODE = 'P0001';
  END IF;

  IF v_role = 'society_admin' AND v_admin_user_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: caller is not this society admin' USING ERRCODE = '42501';
  END IF;

  IF v_member.status IS DISTINCT FROM 'pending'::public.membership_status THEN
    RAISE EXCEPTION 'already_decided: membership request already %', v_member.status
      USING ERRCODE = 'P0001';
  END IF;

  v_target_status := CASE
    WHEN p_decision = 'approve' THEN 'approved'::public.membership_status
    ELSE 'rejected'::public.membership_status
  END;

  UPDATE public.society_members
     SET status      = v_target_status,
         approved_by = v_actor_id,
         approved_at = now()
   WHERE id = p_member_id;

  member_id := p_member_id;
  status    := v_target_status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.decide_society_membership(uuid, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.decide_society_membership(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.decide_society_membership(uuid, text) TO giggs_app;


-- -------------------- 6. public.create_society_drive --------------------
CREATE OR REPLACE FUNCTION public.create_society_drive(
  p_skill_id       uuid,
  p_scheduled_date date,
  p_expires_at     timestamptz,
  p_society_id     uuid DEFAULT NULL
)
RETURNS TABLE (
  drive_id         uuid,
  society_id       uuid,
  share_link_token varchar,
  status           public.drive_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_target_soc_id    uuid;
  v_soc_admin_id     uuid;
  v_admin_soc_ids    uuid[];
  v_token            varchar;
  v_attempt          int := 0;
  v_inserted         public.drives%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role NOT IN ('society_admin', 'super_admin') THEN
    RAISE EXCEPTION 'forbidden: society_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_society_id IS NOT NULL THEN
    SELECT s.id, s.admin_user_id
      INTO v_target_soc_id, v_soc_admin_id
      FROM public.societies s
     WHERE s.id = p_society_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'society not found: %', p_society_id USING ERRCODE = 'P0001';
    END IF;
    IF v_role = 'society_admin' AND v_soc_admin_id IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'forbidden: caller is not this society admin' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF v_role = 'super_admin' THEN
      RAISE EXCEPTION 'validation_failed: society_id is required for super_admin'
        USING ERRCODE = 'P0001';
    END IF;
    SELECT COALESCE(array_agg(s.id ORDER BY s.created_at ASC), ARRAY[]::uuid[])
      INTO v_admin_soc_ids
      FROM public.societies s
     WHERE s.admin_user_id = v_actor_id;

    IF array_length(v_admin_soc_ids, 1) IS NULL THEN
      RAISE EXCEPTION 'forbidden: caller does not administer any society'
        USING ERRCODE = '42501';
    ELSIF array_length(v_admin_soc_ids, 1) > 1 THEN
      RAISE EXCEPTION 'multiple_societies_found: society_id is required when managing multiple societies'
        USING ERRCODE = 'P0001';
    END IF;
    v_target_soc_id := v_admin_soc_ids[1];
  END IF;

  IF p_skill_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.skills sk WHERE sk.id = p_skill_id) THEN
    RAISE EXCEPTION 'skill not found: %', p_skill_id USING ERRCODE = 'P0001';
  END IF;

  IF p_scheduled_date IS NULL
     OR p_expires_at IS NULL
     OR p_expires_at <= now()
     OR p_scheduled_date < LEAST(CURRENT_DATE, (now() AT TIME ZONE 'Asia/Kolkata')::date) THEN
    RAISE EXCEPTION 'invalid_dates: scheduled_date cannot be past and expires_at must be in the future'
      USING ERRCODE = 'P0001';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    v_token   := ('drv_' || encode(public.gen_random_bytes(12), 'hex'))::varchar;
    BEGIN
      INSERT INTO public.drives (
        society_id,
        skill_id,
        scheduled_date,
        share_link_token,
        status,
        expires_at
      ) VALUES (
        v_target_soc_id,
        p_skill_id,
        p_scheduled_date,
        v_token,
        'collecting'::public.drive_status,
        p_expires_at
      )
      RETURNING * INTO v_inserted;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF v_attempt >= 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;

  drive_id         := v_inserted.id;
  society_id       := v_inserted.society_id;
  share_link_token := v_inserted.share_link_token;
  status           := v_inserted.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.create_society_drive(uuid, date, timestamptz, uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.create_society_drive(uuid, date, timestamptz, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_society_drive(uuid, date, timestamptz, uuid) TO giggs_app;


-- -------------------- 7. public.open_society_drive --------------------
CREATE OR REPLACE FUNCTION public.open_society_drive(
  p_drive_id uuid
)
RETURNS TABLE (
  drive_id          uuid,
  status            public.drive_status,
  queued_jobs_count int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id      uuid;
  v_role          text;
  v_drive         public.drives%ROWTYPE;
  v_admin_user_id uuid;
  v_queued_count  int;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF NOT (
    (v_actor_id IS NULL AND v_role IS NULL)
    OR (v_actor_id IS NOT NULL AND v_role IN ('society_admin', 'super_admin'))
  ) THEN
    RAISE EXCEPTION 'forbidden: society_admin or system role required' USING ERRCODE = '42501';
  END IF;

  -- Lock drives row first
  SELECT d.*, s.admin_user_id
    INTO v_drive.id, v_drive.society_id, v_drive.skill_id, v_drive.scheduled_date,
         v_drive.share_link_token, v_drive.status, v_drive.claimed_by_worker_id,
         v_drive.claimed_at, v_drive.expires_at, v_drive.created_at,
         v_admin_user_id
    FROM public.drives d
    JOIN public.societies s ON s.id = d.society_id
   WHERE d.id = p_drive_id
   FOR UPDATE OF d;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'drive not found: %', p_drive_id USING ERRCODE = 'P0001';
  END IF;

  IF v_role = 'society_admin' AND v_admin_user_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: caller is not this society admin' USING ERRCODE = '42501';
  END IF;

  IF v_drive.status IS DISTINCT FROM 'collecting'::public.drive_status THEN
    RAISE EXCEPTION 'invalid_drive_transition: drive % cannot be opened from status %',
      p_drive_id, v_drive.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_drive.expires_at <= now() THEN
    RAISE EXCEPTION 'invalid_drive_transition: drive % has expired', p_drive_id
      USING ERRCODE = 'P0001';
  END IF;

  SELECT COUNT(*)::int
    INTO v_queued_count
    FROM public.jobs j
   WHERE j.drive_id = p_drive_id
     AND j.status = 'queued_for_drive'::public.job_status;

  IF v_queued_count < 1 THEN
    RAISE EXCEPTION 'drive_empty: at least one queued job is required to open a drive'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.drives
     SET status = 'open'::public.drive_status
   WHERE id = p_drive_id;

  drive_id          := p_drive_id;
  status            := 'open'::public.drive_status;
  queued_jobs_count := v_queued_count;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.open_society_drive(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.open_society_drive(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.open_society_drive(uuid) TO giggs_app;


-- -------------------- 8. public.claim_drive (Atomic whole-drive claim) --------------------
CREATE OR REPLACE FUNCTION public.claim_drive(
  p_drive_id uuid
)
RETURNS public.drives
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_wp               public.worker_profiles%ROWTYPE;
  v_drive            public.drives%ROWTYPE;
  v_queued_count     int;
  v_max_level        public.skill_level;
  v_self_booked      boolean;
  v_worker_level     public.skill_level;
  v_job_id           uuid;
  v_rand_bytes       bytea;
  v_raw_otp          text;
  v_otp_hash         text;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_wp
    FROM public.worker_profiles wp
   WHERE wp.user_id = v_actor_id;

  IF NOT FOUND
     OR v_wp.kyc_status IS DISTINCT FROM 'verified'::public.kyc_status
     OR v_wp.is_available IS NOT TRUE THEN
    RAISE EXCEPTION 'forbidden: worker not eligible' USING ERRCODE = '42501';
  END IF;

  -- Guardrail 1: Lock drives row FIRST
  SELECT * INTO v_drive
    FROM public.drives d
   WHERE d.id = p_drive_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'drive not found: %', p_drive_id USING ERRCODE = 'P0001';
  END IF;

  -- Q4: Idempotent retry for the winning worker
  IF v_drive.status = 'assigned'::public.drive_status
     AND v_drive.claimed_by_worker_id = v_actor_id THEN
    RETURN v_drive;
  END IF;

  IF v_drive.status IS DISTINCT FROM 'open'::public.drive_status
     OR v_drive.expires_at <= now() THEN
    RAISE EXCEPTION 'already_taken: drive % is no longer available (status: %)',
      p_drive_id, v_drive.status
      USING ERRCODE = 'P0001';
  END IF;

  -- Guardrail 1: Lock all queued_for_drive jobs in deterministic id order BEFORE level check / assignment
  WITH locked_jobs AS (
    SELECT j.id, j.service_id, j.customer_id
      FROM public.jobs j
     WHERE j.drive_id = p_drive_id
       AND j.status = 'queued_for_drive'::public.job_status
     ORDER BY j.id ASC
       FOR UPDATE OF j
  )
  SELECT
    COUNT(*)::int,
    MAX(s.required_level),
    BOOL_OR(lj.customer_id = v_actor_id)
    INTO v_queued_count, v_max_level, v_self_booked
    FROM locked_jobs lj
    JOIN public.services s ON s.id = lj.service_id;

  IF v_queued_count IS NULL OR v_queued_count < 1 THEN
    RAISE EXCEPTION 'drive_empty: no queued jobs remain to claim on drive %', p_drive_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_self_booked IS TRUE THEN
    RAISE EXCEPTION 'forbidden: worker cannot claim drive containing own booking'
      USING ERRCODE = '42501';
  END IF;

  SELECT ws.skill_level INTO v_worker_level
    FROM public.worker_skills ws
   WHERE ws.worker_id = v_actor_id
     AND ws.skill_id = v_drive.skill_id;

  IF NOT FOUND OR v_worker_level < v_max_level THEN
    RAISE EXCEPTION 'forbidden: worker not eligible for drive skill level'
      USING ERRCODE = '42501';
  END IF;

  -- Atomically assign the drive under drive.claiming guard
  PERFORM pg_catalog.set_config('drive.claiming', '1', true);
  UPDATE public.drives
     SET status               = 'assigned'::public.drive_status,
         claimed_by_worker_id = v_actor_id,
         claimed_at           = now()
   WHERE id = p_drive_id
     AND status = 'open'::public.drive_status
     AND expires_at > now()
  RETURNING * INTO v_drive;
  PERFORM pg_catalog.set_config('drive.claiming', '', true);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'already_taken: drive % could not be claimed', p_drive_id
      USING ERRCODE = 'P0001';
  END IF;

  -- Assign every locked queued_for_drive job in deterministic id order so T04 trigger logs per-job metadata
  FOR v_job_id IN
    SELECT j.id
      FROM public.jobs j
     WHERE j.drive_id = p_drive_id
       AND j.status = 'queued_for_drive'::public.job_status
     ORDER BY j.id ASC
  LOOP
    v_rand_bytes := public.gen_random_bytes(2);
    v_raw_otp := lpad(
      ((pg_catalog.get_byte(v_rand_bytes, 0) * 256 + pg_catalog.get_byte(v_rand_bytes, 1)) % 10000)::text,
      4,
      '0'
    );
    v_otp_hash := encode(public.digest(v_raw_otp, 'sha256'), 'hex');

    PERFORM pg_catalog.set_config(
      'job.transition_meta',
      jsonb_build_object(
        'via', 'claim_drive',
        'drive_id', p_drive_id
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
     WHERE id = v_job_id
       AND status = 'queued_for_drive'::public.job_status;
  END LOOP;

  RETURN v_drive;
END;
$$;

ALTER FUNCTION public.claim_drive(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.claim_drive(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_drive(uuid) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.claim_drive(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.claim_drive(uuid);

REVOKE ALL ON FUNCTION public.open_society_drive(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.open_society_drive(uuid);

REVOKE ALL ON FUNCTION public.create_society_drive(uuid, date, timestamptz, uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.create_society_drive(uuid, date, timestamptz, uuid);

REVOKE ALL ON FUNCTION public.decide_society_membership(uuid, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.decide_society_membership(uuid, text);

REVOKE ALL ON FUNCTION public.request_society_membership(uuid, uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.request_society_membership(uuid, uuid);

REVOKE ALL ON VIEW public.worker_open_drives FROM giggs_app;
DROP VIEW IF EXISTS public.worker_open_drives;

DROP TRIGGER IF EXISTS trg_drives_guard_claim ON public.drives;
DROP FUNCTION IF EXISTS public.enforce_drives_state_transition();

DROP TRIGGER IF EXISTS trg_jobs_enforce_drive_skill ON public.jobs;
DROP FUNCTION IF EXISTS public.enforce_job_drive_skill();
