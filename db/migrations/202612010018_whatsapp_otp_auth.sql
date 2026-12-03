-- migrate:up

-- ==================== T18: WHATSAPP OTP AUTH (O-03 / D-10) & ONBOARDING ====================
-- 1. Add public.app_role enum + users.role & users.onboarded_at (backwards-compatible defaults).
-- 2. Create public.otp_challenges (RLS enabled, server-only keyed HMAC-SHA256 digests; zero plaintext OTPs).
-- 3. Add SECURITY DEFINER functions owned by giggs_owner, SET search_path = public, pg_temp:
--      - public.issue_otp_challenge(p_phone, p_code_hash, p_ttl_seconds, p_cooldown_seconds, p_max_per_hour)
--      - public.clear_otp_cooldown_on_send_failure(p_phone, p_code_hash)
--      - public.verify_otp_challenge(p_phone, p_code_hash, p_max_attempts)
--      - public.complete_user_onboarding(p_full_name, p_role)

CREATE TYPE public.app_role AS ENUM (
  'customer',
  'worker',
  'society_admin',
  'super_admin'
);

ALTER TYPE public.app_role OWNER TO giggs_owner;

ALTER TABLE public.users
  ADD COLUMN role public.app_role NOT NULL DEFAULT 'customer',
  ADD COLUMN onboarded_at timestamptz NULL;

CREATE TABLE public.otp_challenges (
  phone             varchar PRIMARY KEY CHECK (phone ~ '^\+91[6-9][0-9]{9}$'),
  code_hash         text NOT NULL,
  expires_at        timestamptz NOT NULL,
  attempts          int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_sent_at      timestamptz,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  hourly_send_count int NOT NULL DEFAULT 0 CHECK (hourly_send_count >= 0),
  created_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.otp_challenges OWNER TO giggs_owner;
ALTER TABLE public.otp_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.otp_challenges FROM PUBLIC, giggs_app;


-- -------------------- public.issue_otp_challenge --------------------
CREATE OR REPLACE FUNCTION public.issue_otp_challenge(
  p_phone            varchar,
  p_code_hash        text,
  p_ttl_seconds      int DEFAULT 300,
  p_cooldown_seconds int DEFAULT 30,
  p_max_per_hour     int DEFAULT 5
)
RETURNS TABLE (
  issued              boolean,
  retry_after_seconds int,
  reason              text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_clean_hash     text;
  v_row            public.otp_challenges%ROWTYPE;
  v_now            timestamptz := now();
  v_window_started timestamptz;
  v_hourly_count   int;
  v_retry_secs     int;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only auth function' USING ERRCODE = '42501';
  END IF;

  IF p_phone IS NULL OR p_phone !~ '^\+91[6-9][0-9]{9}$' THEN
    RAISE EXCEPTION 'validation_failed: valid Indian E.164 phone required'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_hash := NULLIF(pg_catalog.btrim(COALESCE(p_code_hash, '')), '');
  IF v_clean_hash IS NULL OR v_clean_hash = '__LOCKED__' THEN
    RAISE EXCEPTION 'validation_failed: valid code_hash required' USING ERRCODE = 'P0001';
  END IF;

  IF p_ttl_seconds IS NULL OR p_ttl_seconds <= 0 THEN
    RAISE EXCEPTION 'validation_failed: ttl_seconds must be positive' USING ERRCODE = 'P0001';
  END IF;

  IF p_cooldown_seconds IS NULL OR p_cooldown_seconds < 0 THEN
    RAISE EXCEPTION 'validation_failed: cooldown_seconds must be non-negative'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_max_per_hour IS NULL OR p_max_per_hour <= 0 THEN
    RAISE EXCEPTION 'validation_failed: max_per_hour must be positive' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.otp_challenges (
    phone, code_hash, expires_at, attempts, last_sent_at, window_started_at, hourly_send_count
  )
  VALUES (
    p_phone, '', v_now - interval '1 second', 0, NULL, v_now, 0
  )
  ON CONFLICT (phone) DO NOTHING;

  SELECT * INTO v_row
    FROM public.otp_challenges c
   WHERE c.phone = p_phone
   FOR UPDATE;

  IF v_row.window_started_at <= v_now - interval '1 hour' THEN
    v_window_started := v_now;
    v_hourly_count   := 0;
  ELSE
    v_window_started := v_row.window_started_at;
    v_hourly_count   := v_row.hourly_send_count;
  END IF;

  IF v_row.last_sent_at IS NOT NULL
     AND p_cooldown_seconds > 0
     AND v_row.last_sent_at > v_now - pg_catalog.make_interval(secs => p_cooldown_seconds) THEN
    v_retry_secs := GREATEST(
      1,
      pg_catalog.ceil(
        EXTRACT(EPOCH FROM (
          v_row.last_sent_at + pg_catalog.make_interval(secs => p_cooldown_seconds) - v_now
        ))
      )::int
    );
    RETURN QUERY SELECT false, v_retry_secs, 'cooldown'::text;
    RETURN;
  END IF;

  IF v_hourly_count >= p_max_per_hour THEN
    v_retry_secs := GREATEST(
      1,
      pg_catalog.ceil(
        EXTRACT(EPOCH FROM (v_window_started + interval '1 hour' - v_now))
      )::int
    );
    RETURN QUERY SELECT false, v_retry_secs, 'hourly_limit'::text;
    RETURN;
  END IF;

  UPDATE public.otp_challenges c
     SET code_hash         = v_clean_hash,
         expires_at        = v_now + pg_catalog.make_interval(secs => p_ttl_seconds),
         attempts          = 0,
         last_sent_at      = v_now,
         window_started_at = v_window_started,
         hourly_send_count = v_hourly_count + 1
   WHERE c.phone = p_phone;

  RETURN QUERY SELECT true, p_cooldown_seconds, 'ok'::text;
END;
$$;

ALTER FUNCTION public.issue_otp_challenge(varchar, text, int, int, int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.issue_otp_challenge(varchar, text, int, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.issue_otp_challenge(varchar, text, int, int, int) TO giggs_app;


-- -------------------- public.clear_otp_cooldown_on_send_failure --------------------
CREATE OR REPLACE FUNCTION public.clear_otp_cooldown_on_send_failure(
  p_phone     varchar,
  p_code_hash text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_hash text;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only auth function' USING ERRCODE = '42501';
  END IF;

  v_clean_hash := NULLIF(pg_catalog.btrim(COALESCE(p_code_hash, '')), '');
  IF v_clean_hash IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.otp_challenges c
     SET code_hash         = '',
         last_sent_at      = NULL,
         hourly_send_count = GREATEST(c.hourly_send_count - 1, 0)
   WHERE c.phone = p_phone
     AND c.code_hash = v_clean_hash;
END;
$$;

ALTER FUNCTION public.clear_otp_cooldown_on_send_failure(varchar, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.clear_otp_cooldown_on_send_failure(varchar, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.clear_otp_cooldown_on_send_failure(varchar, text) TO giggs_app;


-- -------------------- public.verify_otp_challenge --------------------
CREATE OR REPLACE FUNCTION public.verify_otp_challenge(
  p_phone        varchar,
  p_code_hash    text,
  p_max_attempts int DEFAULT 5
)
RETURNS TABLE (
  status           text,
  user_id          uuid,
  role             public.app_role,
  full_name        varchar,
  is_new_user      boolean,
  needs_onboarding boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_clean_hash  text;
  v_row         public.otp_challenges%ROWTYPE;
  v_user        public.users%ROWTYPE;
  v_now         timestamptz := now();
  v_next_tries  int;
  v_inserted_id uuid;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only auth function' USING ERRCODE = '42501';
  END IF;

  IF p_phone IS NULL OR p_phone !~ '^\+91[6-9][0-9]{9}$' THEN
    RAISE EXCEPTION 'validation_failed: valid Indian E.164 phone required'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_hash := NULLIF(pg_catalog.btrim(COALESCE(p_code_hash, '')), '');
  IF v_clean_hash IS NULL OR v_clean_hash = '__LOCKED__' THEN
    RAISE EXCEPTION 'validation_failed: valid code_hash required' USING ERRCODE = 'P0001';
  END IF;

  IF p_max_attempts IS NULL OR p_max_attempts <= 0 THEN
    RAISE EXCEPTION 'validation_failed: max_attempts must be positive' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_row
    FROM public.otp_challenges c
   WHERE c.phone = p_phone
   FOR UPDATE;

  IF NOT FOUND OR v_row.code_hash = '' THEN
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false;
    RETURN;
  END IF;

  IF v_row.attempts >= p_max_attempts OR v_row.code_hash = '__LOCKED__' THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false;
    RETURN;
  END IF;

  IF v_row.expires_at < v_now THEN
    UPDATE public.otp_challenges c
       SET code_hash = '',
           attempts  = 0
     WHERE c.phone = p_phone;
    RETURN QUERY SELECT 'expired'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false;
    RETURN;
  END IF;

  IF v_row.code_hash <> v_clean_hash THEN
    v_next_tries := v_row.attempts + 1;
    IF v_next_tries >= p_max_attempts THEN
      UPDATE public.otp_challenges c
         SET attempts  = v_next_tries,
             code_hash = '__LOCKED__'
       WHERE c.phone = p_phone;
      RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false;
      RETURN;
    END IF;

    UPDATE public.otp_challenges c
       SET attempts = v_next_tries
     WHERE c.phone = p_phone;
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false;
    RETURN;
  END IF;

  UPDATE public.otp_challenges c
     SET code_hash  = '',
         attempts   = 0,
         expires_at = v_now - interval '1 second'
   WHERE c.phone = p_phone;

  INSERT INTO public.users (full_name, phone, role, onboarded_at)
  VALUES ('Giggs User', p_phone, 'customer'::public.app_role, NULL)
  ON CONFLICT (phone) DO NOTHING
  RETURNING id INTO v_inserted_id;

  SELECT * INTO v_user
    FROM public.users u
   WHERE u.phone = p_phone
   FOR UPDATE;

  RETURN QUERY SELECT
    'ok'::text,
    v_user.id,
    v_user.role,
    v_user.full_name,
    (v_inserted_id IS NOT NULL),
    (v_user.onboarded_at IS NULL);
END;
$$;

ALTER FUNCTION public.verify_otp_challenge(varchar, text, int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.verify_otp_challenge(varchar, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.verify_otp_challenge(varchar, text, int) TO giggs_app;


-- -------------------- public.complete_user_onboarding --------------------
CREATE OR REPLACE FUNCTION public.complete_user_onboarding(
  p_full_name varchar,
  p_role      public.app_role
)
RETURNS TABLE (
  id           uuid,
  full_name    varchar,
  phone        varchar,
  role         public.app_role,
  onboarded_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id   uuid;
  v_actor_role text;
  v_clean_name varchar;
  v_user       public.users%ROWTYPE;
  v_updated    public.users%ROWTYPE;
BEGIN
  v_actor_id   := public.app_user_id();
  v_actor_role := public.app_role();

  IF v_actor_id IS NULL OR v_actor_role IS NULL THEN
    RAISE EXCEPTION 'forbidden: authenticated actor required' USING ERRCODE = '42501';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('customer'::public.app_role, 'worker'::public.app_role) THEN
    RAISE EXCEPTION 'forbidden: privileged roles cannot be self-assigned' USING ERRCODE = '42501';
  END IF;

  v_clean_name := pg_catalog.btrim(COALESCE(p_full_name, ''));
  IF pg_catalog.char_length(v_clean_name) < 2 OR pg_catalog.char_length(v_clean_name) > 80 THEN
    RAISE EXCEPTION 'validation_failed: full_name must be between 2 and 80 characters'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_user
    FROM public.users u
   WHERE u.id = v_actor_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'user not found: %', v_actor_id USING ERRCODE = 'P0001';
  END IF;

  IF v_user.role NOT IN ('customer'::public.app_role, 'worker'::public.app_role) THEN
    RAISE EXCEPTION 'forbidden: privileged account cannot onboard as customer or worker'
      USING ERRCODE = '42501';
  END IF;

  IF v_user.onboarded_at IS NOT NULL THEN
    RAISE EXCEPTION 'already_onboarded: onboarding is already completed'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.users u
     SET full_name    = v_clean_name,
         role         = p_role,
         onboarded_at = now()
   WHERE u.id = v_actor_id
   RETURNING * INTO v_updated;

  IF p_role = 'worker'::public.app_role THEN
    INSERT INTO public.worker_profiles (user_id, kyc_status)
    VALUES (v_actor_id, 'pending'::public.kyc_status)
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  RETURN QUERY SELECT
    v_updated.id,
    v_updated.full_name,
    v_updated.phone,
    v_updated.role,
    v_updated.onboarded_at;
END;
$$;

ALTER FUNCTION public.complete_user_onboarding(varchar, public.app_role) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.complete_user_onboarding(varchar, public.app_role) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.complete_user_onboarding(varchar, public.app_role) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.complete_user_onboarding(varchar, public.app_role) FROM giggs_app;
DROP FUNCTION IF EXISTS public.complete_user_onboarding(varchar, public.app_role);

REVOKE ALL ON FUNCTION public.verify_otp_challenge(varchar, text, int) FROM giggs_app;
DROP FUNCTION IF EXISTS public.verify_otp_challenge(varchar, text, int);

REVOKE ALL ON FUNCTION public.clear_otp_cooldown_on_send_failure(varchar, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.clear_otp_cooldown_on_send_failure(varchar, text);

REVOKE ALL ON FUNCTION public.issue_otp_challenge(varchar, text, int, int, int) FROM giggs_app;
DROP FUNCTION IF EXISTS public.issue_otp_challenge(varchar, text, int, int, int);

DROP TABLE IF EXISTS public.otp_challenges;

ALTER TABLE public.users
  DROP COLUMN IF EXISTS onboarded_at,
  DROP COLUMN IF EXISTS role;

DROP TYPE IF EXISTS public.app_role;
