-- migrate:up

-- ==================== T08: ATOMIC CUSTOMER BOOKING FUNCTION ====================
-- public.create_job(...)
-- Security:
--   - SECURITY DEFINER, SET search_path = public, pg_temp, owned by giggs_owner.
--   - REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO giggs_app.
--   - Actor comes strictly from public.app_user_id() / public.app_role() ('customer' required).
--   - base_price comes strictly from public.services.base_rate (never from caller).
--   - For direct bookings (p_drive_id IS NULL), inserts status = 'open', expires_at = now() + 3h,
--     and dispatches Wave 1 offers via public.advance_wave() in the same transaction.
--   - For society drive bookings (p_drive_id IS NOT NULL), verifies collecting drive, matching skill_id,
--     and approved society_members residency on p_flat_id, then inserts status = 'queued_for_drive'.

CREATE OR REPLACE FUNCTION public.create_job(
  p_service_id      uuid,
  p_lng             double precision,
  p_lat             double precision,
  p_service_address text DEFAULT NULL,
  p_flat_id         uuid DEFAULT NULL,
  p_drive_id        uuid DEFAULT NULL,
  p_scheduled_for   timestamptz DEFAULT NULL,
  p_dispatch_config jsonb DEFAULT NULL
)
RETURNS public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_service        record;
  v_drive          record;
  v_flat_society   uuid;
  v_member_id      uuid;
  v_clean_address  text;
  v_location       geography(Point, 4326);
  v_expiry_hours   int;
  v_expires_at     timestamptz;
  v_box_code       varchar(15);
  v_attempt        int := 0;
  v_job            public.jobs%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  IF p_lng IS NULL OR p_lat IS NULL
     OR p_lng < -180 OR p_lng > 180
     OR p_lat < -90  OR p_lat > 90 THEN
    RAISE EXCEPTION 'invalid_location: coordinates out of valid bounds' USING ERRCODE = 'P0001';
  END IF;

  SELECT id, skill_id, base_rate, is_active
  INTO v_service
  FROM public.services
  WHERE id = p_service_id;

  IF NOT FOUND OR v_service.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'service_inactive: requested service is missing or inactive'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_address := NULLIF(btrim(p_service_address), '');
  v_location      := public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::geography;

  IF p_drive_id IS NULL THEN
    -- Direct on-demand booking
    IF p_flat_id IS NULL AND v_clean_address IS NULL THEN
      RAISE EXCEPTION 'validation_failed: service_address or flat_id is required'
        USING ERRCODE = 'P0001';
    END IF;

    IF p_flat_id IS NOT NULL THEN
      PERFORM 1 FROM public.flats WHERE id = p_flat_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'validation_failed: invalid flat_id' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_expiry_hours := COALESCE(
      NULLIF(p_dispatch_config ->> 'jobExpiryHours', '')::int,
      3
    );
    IF v_expiry_hours <= 0 THEN
      v_expiry_hours := 3;
    END IF;
    v_expires_at := now() + make_interval(hours => v_expiry_hours);

    LOOP
      v_attempt  := v_attempt + 1;
      v_box_code := upper(substr(encode(public.gen_random_bytes(8), 'hex'), 1, 12));
      BEGIN
        INSERT INTO public.jobs (
          box_code,
          customer_id,
          drive_id,
          flat_id,
          service_id,
          status,
          service_address,
          location,
          base_price,
          scheduled_for,
          expires_at
        ) VALUES (
          v_box_code,
          v_actor_id,
          NULL,
          p_flat_id,
          v_service.id,
          'open'::public.job_status,
          v_clean_address,
          v_location,
          v_service.base_rate,
          p_scheduled_for,
          v_expires_at
        )
        RETURNING * INTO v_job;
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        IF v_attempt >= 5 THEN
          RAISE;
        END IF;
      END;
    END LOOP;

    -- Dispatch Wave 1 offers inside the same atomic transaction
    PERFORM public.advance_wave(v_job.id, p_dispatch_config);
    RETURN v_job;
  END IF;

  -- Society drive booking
  IF p_flat_id IS NULL THEN
    RAISE EXCEPTION 'validation_failed: flat_id is required for a society drive job'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT id, society_id, skill_id, status, expires_at
  INTO v_drive
  FROM public.drives
  WHERE id = p_drive_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_drive.status <> 'collecting'::public.drive_status
     OR v_drive.expires_at <= now() THEN
    RAISE EXCEPTION 'drive_not_collecting: society drive is not accepting requests'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_drive.skill_id <> v_service.skill_id THEN
    RAISE EXCEPTION 'drive_skill_mismatch: service skill does not match drive skill'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT f.society_id INTO v_flat_society
  FROM public.flats f
  WHERE f.id = p_flat_id;

  IF NOT FOUND OR v_flat_society <> v_drive.society_id THEN
    RAISE EXCEPTION 'not_approved_member: flat does not belong to the drive society'
      USING ERRCODE = '42501';
  END IF;

  SELECT sm.id INTO v_member_id
  FROM public.society_members sm
  WHERE sm.user_id = v_actor_id
    AND sm.flat_id = p_flat_id
    AND sm.status = 'approved'::public.membership_status;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_approved_member: caller is not an approved member for this drive'
      USING ERRCODE = '42501';
  END IF;

  LOOP
    v_attempt  := v_attempt + 1;
    v_box_code := upper(substr(encode(public.gen_random_bytes(8), 'hex'), 1, 12));
    BEGIN
      INSERT INTO public.jobs (
        box_code,
        customer_id,
        drive_id,
        flat_id,
        service_id,
        status,
        service_address,
        location,
        base_price,
        scheduled_for,
        expires_at
      ) VALUES (
        v_box_code,
        v_actor_id,
        v_drive.id,
        p_flat_id,
        v_service.id,
        'queued_for_drive'::public.job_status,
        v_clean_address,
        v_location,
        v_service.base_rate,
        p_scheduled_for,
        NULL
      )
      RETURNING * INTO v_job;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF v_attempt >= 5 THEN
        RAISE;
      END IF;
    END;
  END LOOP;

  RETURN v_job;
END;
$$;

ALTER FUNCTION public.create_job(uuid, double precision, double precision, text, uuid, uuid, timestamptz, jsonb)
  OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.create_job(uuid, double precision, double precision, text, uuid, uuid, timestamptz, jsonb)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_job(uuid, double precision, double precision, text, uuid, uuid, timestamptz, jsonb)
  TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.create_job(uuid, double precision, double precision, text, uuid, uuid, timestamptz, jsonb)
  FROM giggs_app;
DROP FUNCTION IF EXISTS public.create_job(uuid, double precision, double precision, text, uuid, uuid, timestamptz, jsonb);
