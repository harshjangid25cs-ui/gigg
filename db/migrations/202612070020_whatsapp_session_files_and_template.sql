-- migrate:up

-- ==================== WHATSAPP SENDER SESSION FILES & OTP TEMPLATE ====================
-- 1. public.wa_session_files (server/worker-only via giggs_owner; RLS enabled, zero giggs_app access).
-- 2. Extend public.platform_settings with wa_otp_template text (nullable custom OTP message template).
-- 3. Update public.admin_update_platform_settings(jsonb) and public.get_system_runtime_settings()
--    to handle app_name + wa_otp_template cleanly.

CREATE TABLE public.wa_session_files (
  filename   text PRIMARY KEY CHECK (char_length(btrim(filename)) > 0),
  content    text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.wa_session_files OWNER TO giggs_owner;
ALTER TABLE public.wa_session_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wa_session_files FROM PUBLIC, giggs_app;

ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS wa_otp_template text;

-- Drop and recreate get_system_runtime_settings() with app_name + wa_otp_template columns
DROP FUNCTION IF EXISTS public.get_system_runtime_settings();

CREATE FUNCTION public.get_system_runtime_settings()
RETURNS TABLE (
  app_name                       varchar,
  maintenance_mode               boolean,
  bookings_enabled               boolean,
  drives_enabled                 boolean,
  poll_interval_ms               int,
  dispatch_config                jsonb,
  worker_share_bps               int,
  warranty_hold_bps              int,
  platform_fee_bps               int,
  default_society_commission_bps int,
  warranty_hours                 int,
  wa_otp_template                text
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
    ps.app_name,
    ps.maintenance_mode,
    ps.bookings_enabled,
    ps.drives_enabled,
    ps.poll_interval_ms,
    ps.dispatch_config,
    ps.worker_share_bps,
    ps.warranty_hold_bps,
    ps.platform_fee_bps,
    ps.default_society_commission_bps,
    ps.warranty_hours,
    ps.wa_otp_template
  FROM public.platform_settings ps
  WHERE ps.id = 1;
END;
$$;

ALTER FUNCTION public.get_system_runtime_settings() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.get_system_runtime_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_system_runtime_settings() TO giggs_app;

-- Extend admin_update_platform_settings(jsonb) to persist wa_otp_template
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
  v_wa_tpl   text;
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

  IF p_patch ? 'wa_otp_template' THEN
    IF p_patch -> 'wa_otp_template' = 'null'::jsonb THEN
      v_wa_tpl := NULL;
    ELSE
      v_wa_tpl := NULLIF(pg_catalog.btrim(p_patch ->> 'wa_otp_template'), '');
    END IF;
  ELSE
    v_wa_tpl := v_curr.wa_otp_template;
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
         wa_otp_template                = v_wa_tpl,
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


-- migrate:down

ALTER TABLE public.platform_settings DROP COLUMN IF EXISTS wa_otp_template;
DROP TABLE IF EXISTS public.wa_session_files;
