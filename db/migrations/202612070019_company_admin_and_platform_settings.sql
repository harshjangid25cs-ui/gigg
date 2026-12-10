-- migrate:up

-- ==================== COMPANY ADMIN & LIVE PLATFORM SETTINGS ====================
-- 1. Singleton public.platform_settings table (id = 1) with strict CHECK constraints,
--    RLS enabled (authenticated SELECT; writes exclusively via SECURITY DEFINER function).
-- 2. SECURITY DEFINER functions (owned by giggs_owner, SET search_path = public, pg_temp):
--      - public.get_public_platform_settings()
--      - public.admin_update_platform_settings(...)
--      - public.admin_set_user_role(p_target_user_id, p_role)
--      - public.admin_review_worker_kyc(p_worker_id, p_kyc_status, p_aadhaar_last4)
-- 3. Extend public.create_payment_attempt(p_job_id) to read live fee-split BPS
--    from public.platform_settings (with canonical 8000/800/1200 fallback).

CREATE TABLE public.platform_settings (
  id                             int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  app_name                       varchar NOT NULL DEFAULT 'Giggs' CHECK (char_length(btrim(app_name)) > 0),
  tagline                        varchar NOT NULL DEFAULT 'Trusted Home Services' CHECK (char_length(btrim(tagline)) > 0),
  city_name                      varchar NOT NULL DEFAULT 'Jaipur' CHECK (char_length(btrim(city_name)) > 0),
  hero_badge_text                varchar NOT NULL DEFAULT 'On-Demand & Society Drives' CHECK (char_length(btrim(hero_badge_text)) > 0),
  hero_title                     varchar NOT NULL DEFAULT 'Trusted home repairs, verified at your door' CHECK (char_length(btrim(hero_title)) > 0),
  hero_subtitle                  text NOT NULL DEFAULT 'Book background-checked plumbers, electricians, and carpenters across Jaipur with live arrival OTP verification and a 48-hour warranty reserve.' CHECK (char_length(btrim(hero_subtitle)) > 0),
  announcement_banner            text,
  maintenance_mode               boolean NOT NULL DEFAULT false,
  bookings_enabled               boolean NOT NULL DEFAULT true,
  drives_enabled                 boolean NOT NULL DEFAULT true,
  poll_interval_ms               int NOT NULL DEFAULT 3000 CHECK (poll_interval_ms BETWEEN 1000 AND 60000),
  dispatch_config                jsonb NOT NULL DEFAULT '{"freshnessWindowSeconds":900,"jobExpiryHours":3,"wave1":{"radiusMeters":3000,"minRating":4,"ttlSeconds":30},"wave2":{"radiusMeters":6000,"minRating":3.5,"ttlSeconds":60},"wave3Plus":{"radiusMeters":10000,"minRating":0,"ttlSeconds":60}}'::jsonb,
  worker_share_bps               int NOT NULL DEFAULT 8000 CHECK (worker_share_bps BETWEEN 0 AND 10000),
  warranty_hold_bps              int NOT NULL DEFAULT 800 CHECK (warranty_hold_bps BETWEEN 0 AND 10000),
  platform_fee_bps               int NOT NULL DEFAULT 1200 CHECK (platform_fee_bps BETWEEN 0 AND 10000),
  default_society_commission_bps int NOT NULL DEFAULT 200 CHECK (default_society_commission_bps BETWEEN 0 AND 10000),
  warranty_hours                 int NOT NULL DEFAULT 48 CHECK (warranty_hours BETWEEN 1 AND 720),
  updated_by                     uuid,
  updated_at                     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_platform_settings_bps_sum
    CHECK (worker_share_bps + warranty_hold_bps + platform_fee_bps = 10000),
  CONSTRAINT chk_platform_settings_society_commission_cap
    CHECK (default_society_commission_bps <= platform_fee_bps)
);

CREATE INDEX idx_platform_settings_updated_by ON public.platform_settings(updated_by);

INSERT INTO public.platform_settings (id) VALUES (1)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.platform_settings OWNER TO giggs_owner;
ALTER TABLE public.platform_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.platform_settings FROM PUBLIC, giggs_app;
GRANT SELECT ON public.platform_settings TO giggs_app;

CREATE POLICY platform_settings_select_authenticated
  ON public.platform_settings FOR SELECT TO giggs_app
  USING (
    (select public.app_user_id()) IS NOT NULL
    AND (select public.app_role()) IN ('customer', 'worker', 'society_admin', 'super_admin')
  );


-- -------------------- public.get_public_platform_settings --------------------
CREATE OR REPLACE FUNCTION public.get_public_platform_settings()
RETURNS TABLE (
  app_name            varchar,
  tagline             varchar,
  city_name           varchar,
  hero_badge_text     varchar,
  hero_title          varchar,
  hero_subtitle       text,
  announcement_banner text,
  maintenance_mode    boolean,
  bookings_enabled    boolean,
  drives_enabled      boolean,
  poll_interval_ms    int
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    ps.app_name,
    ps.tagline,
    ps.city_name,
    ps.hero_badge_text,
    ps.hero_title,
    ps.hero_subtitle,
    ps.announcement_banner,
    ps.maintenance_mode,
    ps.bookings_enabled,
    ps.drives_enabled,
    ps.poll_interval_ms
  FROM public.platform_settings ps
  WHERE ps.id = 1;
$$;

ALTER FUNCTION public.get_public_platform_settings() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.get_public_platform_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_platform_settings() TO giggs_app;


-- -------------------- public.get_system_runtime_settings --------------------
CREATE OR REPLACE FUNCTION public.get_system_runtime_settings()
RETURNS TABLE (
  maintenance_mode               boolean,
  bookings_enabled               boolean,
  drives_enabled                 boolean,
  poll_interval_ms               int,
  dispatch_config                jsonb,
  worker_share_bps               int,
  warranty_hold_bps              int,
  platform_fee_bps               int,
  default_society_commission_bps int,
  warranty_hours                 int
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF NOT (
    (v_actor_id IS NULL AND v_role IS NULL)
    OR (v_actor_id IS NOT NULL AND v_role = 'super_admin')
  ) THEN
    RAISE EXCEPTION 'forbidden: system or super_admin context required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    ps.maintenance_mode,
    ps.bookings_enabled,
    ps.drives_enabled,
    ps.poll_interval_ms,
    ps.dispatch_config,
    ps.worker_share_bps,
    ps.warranty_hold_bps,
    ps.platform_fee_bps,
    ps.default_society_commission_bps,
    ps.warranty_hours
  FROM public.platform_settings ps
  WHERE ps.id = 1;
END;
$$;

ALTER FUNCTION public.get_system_runtime_settings() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.get_system_runtime_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_system_runtime_settings() TO giggs_app;


-- -------------------- public.admin_update_platform_settings --------------------
CREATE OR REPLACE FUNCTION public.admin_update_platform_settings(
  p_patch jsonb
)
RETURNS public.platform_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_curr     public.platform_settings%ROWTYPE;
  v_updated  public.platform_settings%ROWTYPE;
  v_banner   text;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_patch IS NULL OR pg_catalog.jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'validation_failed: settings patch must be a JSON object'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_curr FROM public.platform_settings WHERE id = 1 FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.platform_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT * INTO v_curr FROM public.platform_settings WHERE id = 1 FOR UPDATE;
  END IF;

  IF p_patch ? 'announcement_banner' THEN
    IF p_patch -> 'announcement_banner' = 'null'::jsonb THEN
      v_banner := NULL;
    ELSE
      v_banner := NULLIF(pg_catalog.btrim(p_patch ->> 'announcement_banner'), '');
    END IF;
  ELSE
    v_banner := v_curr.announcement_banner;
  END IF;

  UPDATE public.platform_settings
     SET app_name                       = COALESCE(NULLIF(pg_catalog.btrim(p_patch ->> 'app_name'), ''), v_curr.app_name),
         tagline                        = COALESCE(NULLIF(pg_catalog.btrim(p_patch ->> 'tagline'), ''), v_curr.tagline),
         city_name                      = COALESCE(NULLIF(pg_catalog.btrim(p_patch ->> 'city_name'), ''), v_curr.city_name),
         hero_badge_text                = COALESCE(NULLIF(pg_catalog.btrim(p_patch ->> 'hero_badge_text'), ''), v_curr.hero_badge_text),
         hero_title                     = COALESCE(NULLIF(pg_catalog.btrim(p_patch ->> 'hero_title'), ''), v_curr.hero_title),
         hero_subtitle                  = COALESCE(NULLIF(pg_catalog.btrim(p_patch ->> 'hero_subtitle'), ''), v_curr.hero_subtitle),
         announcement_banner            = v_banner,
         maintenance_mode               = COALESCE((p_patch ->> 'maintenance_mode')::boolean, v_curr.maintenance_mode),
         bookings_enabled               = COALESCE((p_patch ->> 'bookings_enabled')::boolean, v_curr.bookings_enabled),
         drives_enabled                 = COALESCE((p_patch ->> 'drives_enabled')::boolean, v_curr.drives_enabled),
         poll_interval_ms               = COALESCE((p_patch ->> 'poll_interval_ms')::int, v_curr.poll_interval_ms),
         dispatch_config                = COALESCE(p_patch -> 'dispatch_config', v_curr.dispatch_config),
         worker_share_bps               = COALESCE((p_patch ->> 'worker_share_bps')::int, v_curr.worker_share_bps),
         warranty_hold_bps              = COALESCE((p_patch ->> 'warranty_hold_bps')::int, v_curr.warranty_hold_bps),
         platform_fee_bps               = COALESCE((p_patch ->> 'platform_fee_bps')::int, v_curr.platform_fee_bps),
         default_society_commission_bps = COALESCE((p_patch ->> 'default_society_commission_bps')::int, v_curr.default_society_commission_bps),
         warranty_hours                 = COALESCE((p_patch ->> 'warranty_hours')::int, v_curr.warranty_hours),
         updated_by                     = v_actor_id,
         updated_at                     = now()
   WHERE id = 1
   RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.admin_update_platform_settings(jsonb) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_update_platform_settings(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_update_platform_settings(jsonb) TO giggs_app;


-- -------------------- public.admin_set_user_role --------------------
CREATE OR REPLACE FUNCTION public.admin_set_user_role(
  p_target_user_id uuid,
  p_role           public.app_role
)
RETURNS public.users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_target   public.users%ROWTYPE;
  v_updated  public.users%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id IS NULL OR p_role IS NULL THEN
    RAISE EXCEPTION 'validation_failed: target_user_id and role are required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_target_user_id = v_actor_id AND p_role <> 'super_admin'::public.app_role THEN
    RAISE EXCEPTION 'conflict: cannot demote your own active super_admin account'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_target
    FROM public.users
   WHERE id = p_target_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'user not found: %', p_target_user_id USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.users
     SET role         = p_role,
         onboarded_at = COALESCE(onboarded_at, now())
   WHERE id = p_target_user_id
   RETURNING * INTO v_updated;

  IF p_role = 'worker'::public.app_role THEN
    INSERT INTO public.worker_profiles (user_id)
    VALUES (p_target_user_id)
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.admin_set_user_role(uuid, public.app_role) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_set_user_role(uuid, public.app_role) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_user_role(uuid, public.app_role) TO giggs_app;


-- -------------------- public.admin_review_worker_kyc --------------------
CREATE OR REPLACE FUNCTION public.admin_review_worker_kyc(
  p_worker_id     uuid,
  p_kyc_status    public.kyc_status,
  p_aadhaar_last4 varchar DEFAULT NULL
)
RETURNS public.worker_profiles
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_clean4   varchar;
  v_user     public.users%ROWTYPE;
  v_updated  public.worker_profiles%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_worker_id IS NULL OR p_kyc_status IS NULL THEN
    RAISE EXCEPTION 'validation_failed: worker_id and kyc_status are required'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean4 := NULLIF(pg_catalog.btrim(COALESCE(p_aadhaar_last4, '')), '');
  IF v_clean4 IS NOT NULL AND v_clean4 !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'validation_failed: aadhaar_last4 must be exactly 4 digits'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_user
    FROM public.users
   WHERE id = p_worker_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'worker user not found: %', p_worker_id USING ERRCODE = 'P0001';
  END IF;

  IF v_user.role <> 'worker'::public.app_role THEN
    RAISE EXCEPTION 'validation_failed: user % is not a worker', p_worker_id
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.worker_profiles (user_id, kyc_status, aadhaar_last4)
  VALUES (p_worker_id, p_kyc_status, v_clean4)
  ON CONFLICT (user_id) DO UPDATE
    SET kyc_status    = EXCLUDED.kyc_status,
        aadhaar_last4 = COALESCE(EXCLUDED.aadhaar_last4, public.worker_profiles.aadhaar_last4)
  RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.admin_review_worker_kyc(uuid, public.kyc_status, varchar) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_review_worker_kyc(uuid, public.kyc_status, varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_review_worker_kyc(uuid, public.kyc_status, varchar) TO giggs_app;


-- -------------------- Update create_payment_attempt to read live BPS --------------------
CREATE OR REPLACE FUNCTION public.create_payment_attempt(
  p_job_id uuid
)
RETURNS public.payments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id               uuid;
  v_role                   text;
  v_job                    public.jobs%ROWTYPE;
  v_existing_pending       public.payments%ROWTYPE;
  v_inserted               public.payments%ROWTYPE;
  v_total_amount           numeric(10,2);
  v_worker_share_bps       int := 8000;
  v_warranty_hold_bps      int := 800;
  v_platform_fee_bps       int := 1200;
  v_society_commission_bps int := 0;
  v_next_attempt           int;
  v_split                  record;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  -- Guardrail 2: Lock jobs row FIRST
  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.customer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

  IF v_job.status IN (
    'paid_initial'::public.job_status,
    'warranty_claim_under_review'::public.job_status,
    'rework_in_progress'::public.job_status,
    'closed'::public.job_status
  )
  OR EXISTS (
    SELECT 1
    FROM public.payments p
    WHERE p.job_id = p_job_id
      AND p.status = 'paid'::public.payment_status
  ) THEN
    RAISE EXCEPTION 'already_paid: job % has already been paid', p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status = 'payment_failed'::public.job_status THEN
    v_job := public.transition_job(
      p_job_id,
      'work_completed'::public.job_status,
      jsonb_build_object('reason', 'payment_retry')
    );
  ELSIF v_job.status IS DISTINCT FROM 'work_completed'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: payment requires work_completed or payment_failed (current: %)',
      v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  SELECT *
    INTO v_existing_pending
    FROM public.payments p
   WHERE p.job_id = p_job_id
     AND p.status = 'pending'::public.payment_status
   ORDER BY p.attempt_number DESC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    RETURN v_existing_pending;
  END IF;

  v_total_amount := COALESCE(v_job.final_price, v_job.base_price);
  IF v_total_amount IS NULL OR v_total_amount <= 0 THEN
    RAISE EXCEPTION 'validation_failed: agreed job total must be positive'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT ps.worker_share_bps, ps.warranty_hold_bps, ps.platform_fee_bps
    INTO v_worker_share_bps, v_warranty_hold_bps, v_platform_fee_bps
    FROM public.platform_settings ps
   WHERE ps.id = 1;

  IF NOT FOUND THEN
    v_worker_share_bps  := 8000;
    v_warranty_hold_bps := 800;
    v_platform_fee_bps  := 1200;
  END IF;

  IF v_job.drive_id IS NOT NULL THEN
    SELECT LEAST(s.commission_bps, v_platform_fee_bps)
      INTO v_society_commission_bps
      FROM public.drives d
      JOIN public.societies s ON s.id = d.society_id
     WHERE d.id = v_job.drive_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'validation_failed: drive society not found for job %', p_job_id
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_society_commission_bps := 0;
  END IF;

  SELECT *
    INTO v_split
    FROM public.compute_payment_split(
      v_total_amount,
      v_worker_share_bps,
      v_warranty_hold_bps,
      v_platform_fee_bps,
      v_society_commission_bps
    );

  SELECT COALESCE(MAX(p.attempt_number), 0) + 1
    INTO v_next_attempt
    FROM public.payments p
   WHERE p.job_id = p_job_id;

  INSERT INTO public.payments (
    job_id,
    attempt_number,
    total_amount,
    worker_share_bps,
    warranty_hold_bps,
    platform_fee_bps,
    worker_initial_payout,
    warranty_hold_amount,
    platform_gross_fee,
    gateway_fee,
    gst_amount,
    society_admin_commission,
    status
  ) VALUES (
    p_job_id,
    v_next_attempt,
    v_split.total_amount,
    v_worker_share_bps,
    v_warranty_hold_bps,
    v_platform_fee_bps,
    v_split.worker_initial_payout,
    v_split.warranty_hold_amount,
    v_split.platform_gross_fee,
    0,
    0,
    v_split.society_admin_commission,
    'pending'::public.payment_status
  )
  RETURNING * INTO v_inserted;

  RETURN v_inserted;
END;
$$;

ALTER FUNCTION public.create_payment_attempt(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.create_payment_attempt(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_payment_attempt(uuid) TO giggs_app;


-- migrate:down

DROP FUNCTION IF EXISTS public.admin_review_worker_kyc(uuid, public.kyc_status, varchar);
DROP FUNCTION IF EXISTS public.admin_set_user_role(uuid, public.app_role);
DROP FUNCTION IF EXISTS public.admin_update_platform_settings(jsonb);
DROP FUNCTION IF EXISTS public.get_system_runtime_settings();
DROP FUNCTION IF EXISTS public.get_public_platform_settings();
DROP TABLE IF EXISTS public.platform_settings;
