-- migrate:up

-- ==================== T21: DIRECT UPI QR & UTR GATEWAY + ADMIN PRICING ====================
-- 1. Extend public.platform_settings with live Direct UPI merchant config & QR price adjustment:
--      merchant_upi_vpa, merchant_payee_name, active_payment_gateway, upi_auto_confirm, upi_adjustment_bps
-- 2. Extend public.payments with Direct UPI tracking & partial unique active UTR index:
--      payment_method, upi_adjustment_amount, utr_number, payer_vpa,
--      upi_verification_status, upi_verified_by, upi_verified_at, upi_rejection_reason
-- 3. Update get_public_platform_settings(), get_system_runtime_settings(), admin_update_platform_settings()
-- 4. Update transition_job() to permit super_admin UTR rejection reversal (paid_initial / work_completed -> payment_failed)
-- 5. Add compute_upi_adjusted_amount(), admin_set_job_price(), submit_direct_upi_payment(), admin_verify_upi_payment()
--
-- Security:
--   - All SECURITY DEFINER functions use SET search_path = public, pg_temp, owned by giggs_owner.
--   - Customer UTR submission checks app.role = 'customer' and job ownership.
--   - Admin job pricing & UTR verification check app.role = 'super_admin'.
--   - Lock ordering strictly locks public.jobs FOR UPDATE before public.payments / warranty_holds / payouts.

-- -------------------- 1. Extend public.platform_settings --------------------
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS merchant_upi_vpa varchar(120) NOT NULL DEFAULT 'giggs@okaxis',
  ADD COLUMN IF NOT EXISTS merchant_payee_name varchar(120) NOT NULL DEFAULT 'Giggs Home Services',
  ADD COLUMN IF NOT EXISTS active_payment_gateway varchar(24) NOT NULL DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS upi_auto_confirm boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS upi_adjustment_bps int NOT NULL DEFAULT 0;

ALTER TABLE public.platform_settings
  DROP CONSTRAINT IF EXISTS chk_platform_settings_merchant_upi_vpa,
  DROP CONSTRAINT IF EXISTS chk_platform_settings_merchant_payee_name,
  DROP CONSTRAINT IF EXISTS chk_platform_settings_active_payment_gateway,
  DROP CONSTRAINT IF EXISTS chk_platform_settings_upi_adjustment_bps;

ALTER TABLE public.platform_settings
  ADD CONSTRAINT chk_platform_settings_merchant_upi_vpa
    CHECK (pg_catalog.btrim(merchant_upi_vpa) ~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,40}$'),
  ADD CONSTRAINT chk_platform_settings_merchant_payee_name
    CHECK (pg_catalog.char_length(pg_catalog.btrim(merchant_payee_name)) BETWEEN 1 AND 120),
  ADD CONSTRAINT chk_platform_settings_active_payment_gateway
    CHECK (active_payment_gateway IN ('auto', 'direct_upi_utr', 'razorpay')),
  ADD CONSTRAINT chk_platform_settings_upi_adjustment_bps
    CHECK (upi_adjustment_bps BETWEEN -5000 AND 5000);

-- -------------------- 2. Extend public.payments --------------------
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS payment_method varchar(24) NOT NULL DEFAULT 'razorpay',
  ADD COLUMN IF NOT EXISTS upi_adjustment_amount numeric(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS utr_number varchar(12),
  ADD COLUMN IF NOT EXISTS payer_vpa varchar(120),
  ADD COLUMN IF NOT EXISTS upi_verification_status varchar(24),
  ADD COLUMN IF NOT EXISTS upi_verified_by uuid REFERENCES public.users(id),
  ADD COLUMN IF NOT EXISTS upi_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS upi_rejection_reason text;

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS chk_payments_payment_method,
  DROP CONSTRAINT IF EXISTS chk_payments_utr_number,
  DROP CONSTRAINT IF EXISTS chk_payments_upi_verification_status;

ALTER TABLE public.payments
  ADD CONSTRAINT chk_payments_payment_method
    CHECK (payment_method IN ('razorpay', 'direct_upi_utr')),
  ADD CONSTRAINT chk_payments_utr_number
    CHECK (utr_number IS NULL OR utr_number ~ '^[0-9]{12}$'),
  ADD CONSTRAINT chk_payments_upi_verification_status
    CHECK (
      upi_verification_status IS NULL
      OR upi_verification_status IN ('pending_verification', 'verified', 'rejected')
    );

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_unique_active_utr
  ON public.payments (utr_number)
  WHERE utr_number IS NOT NULL
    AND upi_verification_status IS DISTINCT FROM 'rejected';

-- -------------------- 3. Settings read/update RPCs --------------------
DROP FUNCTION IF EXISTS public.get_public_platform_settings();
CREATE FUNCTION public.get_public_platform_settings()
RETURNS TABLE (
  app_name               varchar,
  tagline                varchar,
  city_name              varchar,
  hero_badge_text        varchar,
  hero_title             varchar,
  hero_subtitle          text,
  announcement_banner    text,
  maintenance_mode       boolean,
  bookings_enabled       boolean,
  drives_enabled         boolean,
  poll_interval_ms       int,
  active_payment_gateway varchar,
  upi_auto_confirm       boolean,
  upi_adjustment_bps     int,
  merchant_upi_vpa       varchar,
  merchant_payee_name    varchar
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
    ps.poll_interval_ms,
    ps.active_payment_gateway,
    ps.upi_auto_confirm,
    ps.upi_adjustment_bps,
    ps.merchant_upi_vpa,
    ps.merchant_payee_name
  FROM public.platform_settings ps
  WHERE ps.id = 1;
$$;

ALTER FUNCTION public.get_public_platform_settings() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.get_public_platform_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_platform_settings() TO giggs_app;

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
  wa_otp_template                text,
  merchant_upi_vpa               varchar,
  merchant_payee_name            varchar,
  active_payment_gateway         varchar,
  upi_auto_confirm               boolean,
  upi_adjustment_bps             int
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  v_role := public.app_role();
  IF v_role IS NOT NULL AND v_role <> 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: system or super_admin role required' USING ERRCODE = '42501';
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
    ps.wa_otp_template,
    ps.merchant_upi_vpa,
    ps.merchant_payee_name,
    ps.active_payment_gateway,
    ps.upi_auto_confirm,
    ps.upi_adjustment_bps
  FROM public.platform_settings ps
  WHERE ps.id = 1;
END;
$$;

ALTER FUNCTION public.get_system_runtime_settings() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.get_system_runtime_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_system_runtime_settings() TO giggs_app;

CREATE OR REPLACE FUNCTION public.admin_update_platform_settings(
  p_patch jsonb
)
RETURNS public.platform_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_curr           public.platform_settings%ROWTYPE;
  v_updated        public.platform_settings%ROWTYPE;
  v_banner         text;
  v_wa_tpl         text;
  v_merchant_vpa   varchar(120);
  v_payee_name     varchar(120);
  v_gateway        varchar(24);
  v_upi_adj_bps    int;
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

  IF p_patch ? 'merchant_upi_vpa' THEN
    v_merchant_vpa := NULLIF(pg_catalog.btrim(COALESCE(p_patch ->> 'merchant_upi_vpa', '')), '')::varchar(120);
    IF v_merchant_vpa IS NULL OR v_merchant_vpa !~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,40}$' THEN
      RAISE EXCEPTION 'validation_failed: merchant_upi_vpa must be a valid UPI ID (e.g. name@bank)'
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_merchant_vpa := v_curr.merchant_upi_vpa;
  END IF;

  IF p_patch ? 'merchant_payee_name' THEN
    v_payee_name := NULLIF(pg_catalog.btrim(COALESCE(p_patch ->> 'merchant_payee_name', '')), '')::varchar(120);
    IF v_payee_name IS NULL THEN
      RAISE EXCEPTION 'validation_failed: merchant_payee_name must not be empty'
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_payee_name := v_curr.merchant_payee_name;
  END IF;

  IF p_patch ? 'active_payment_gateway' THEN
    v_gateway := pg_catalog.btrim(COALESCE(p_patch ->> 'active_payment_gateway', ''))::varchar(24);
    IF v_gateway NOT IN ('auto', 'direct_upi_utr', 'razorpay') THEN
      RAISE EXCEPTION 'validation_failed: active_payment_gateway must be auto, direct_upi_utr, or razorpay'
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_gateway := v_curr.active_payment_gateway;
  END IF;

  IF p_patch ? 'upi_adjustment_bps' THEN
    v_upi_adj_bps := (p_patch ->> 'upi_adjustment_bps')::int;
    IF v_upi_adj_bps < -5000 OR v_upi_adj_bps > 5000 THEN
      RAISE EXCEPTION 'validation_failed: upi_adjustment_bps must be between -5000 and 5000'
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_upi_adj_bps := v_curr.upi_adjustment_bps;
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
         merchant_upi_vpa               = v_merchant_vpa,
         merchant_payee_name            = v_payee_name,
         active_payment_gateway         = v_gateway,
         upi_auto_confirm               = COALESCE((p_patch ->> 'upi_auto_confirm')::boolean, v_curr.upi_auto_confirm),
         upi_adjustment_bps             = v_upi_adj_bps,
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

-- -------------------- 4. Integer-paise UPI adjustment helper --------------------
CREATE OR REPLACE FUNCTION public.compute_upi_adjusted_amount(
  p_base_amount        numeric,
  p_upi_adjustment_bps int DEFAULT 0
)
RETURNS TABLE (
  base_amount           numeric(10,2),
  upi_adjustment_amount numeric(10,2),
  adjusted_total        numeric(10,2)
)
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = public, pg_temp
AS $$
DECLARE
  v_base_paise bigint;
  v_abs_adj    bigint;
  v_adj_paise  bigint;
  v_total      bigint;
BEGIN
  IF p_base_amount <= 0 THEN
    RAISE EXCEPTION 'validation_failed: base amount must be positive' USING ERRCODE = 'P0001';
  END IF;
  IF p_upi_adjustment_bps < -5000 OR p_upi_adjustment_bps > 5000 THEN
    RAISE EXCEPTION 'validation_failed: upi_adjustment_bps must be between -5000 and 5000'
      USING ERRCODE = 'P0001';
  END IF;

  v_base_paise := ROUND(p_base_amount * 100)::bigint;
  v_abs_adj    := FLOOR(((v_base_paise * ABS(p_upi_adjustment_bps)) + 5000)::numeric / 10000.0)::bigint;
  v_adj_paise  := CASE
    WHEN p_upi_adjustment_bps < 0 THEN -v_abs_adj
    ELSE v_abs_adj
  END;
  v_total := v_base_paise + v_adj_paise;

  IF v_total <= 0 THEN
    RAISE EXCEPTION 'validation_failed: adjusted amount must remain positive' USING ERRCODE = 'P0001';
  END IF;

  base_amount           := ROUND(v_base_paise / 100.0, 2);
  upi_adjustment_amount := ROUND(v_adj_paise / 100.0, 2);
  adjusted_total        := ROUND(v_total / 100.0, 2);
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.compute_upi_adjusted_amount(numeric, int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.compute_upi_adjusted_amount(numeric, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_upi_adjusted_amount(numeric, int) TO giggs_app;

-- -------------------- 5. Update transition_job() with UTR rejection transitions --------------------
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
  v_actor_id                uuid;
  v_role                    text;
  v_job                     public.jobs%ROWTYPE;
  v_updated                 public.jobs%ROWTYPE;
  v_new_worker_id           uuid;
  v_new_claimed_at          timestamptz;
  v_new_cancelled_at        timestamptz;
  v_new_completed_at        timestamptz;
  v_new_warranty_expires_at timestamptz;
  v_new_channel_closed_at   timestamptz;
  v_new_final_price         numeric(10,2);
  v_new_after_photo_path    text;
  v_new_otp_attempts        int;
  v_new_otp_locked_until    timestamptz;
  v_meta_after_photo        text;
  v_pending_amount          numeric(10,2);
  v_visit_fee               numeric(10,2);
  v_warranty_hours          int;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  v_new_worker_id           := v_job.worker_id;
  v_new_claimed_at          := v_job.claimed_at;
  v_new_cancelled_at        := v_job.cancelled_at;
  v_new_completed_at        := v_job.completed_at;
  v_new_warranty_expires_at := v_job.warranty_expires_at;
  v_new_channel_closed_at   := v_job.channel_closed_at;
  v_new_final_price         := v_job.final_price;
  v_new_after_photo_path    := v_job.after_photo_path;
  v_new_otp_attempts        := v_job.arrival_otp_attempts;
  v_new_otp_locked_until    := v_job.arrival_otp_locked_until;

  CASE

    WHEN v_job.status = 'queued_for_drive' AND p_to = 'assigned' THEN
      RAISE EXCEPTION 'invalid_job_transition: use claim_drive() for queued_for_drive -> assigned'
        USING ERRCODE = 'P0001';

    WHEN v_job.status = 'queued_for_drive' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    WHEN v_job.status = 'queued_for_drive' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at      := now();
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    WHEN v_job.status = 'open' AND p_to = 'assigned' THEN
      RAISE EXCEPTION 'invalid_job_transition: use claim_job() for open -> assigned'
        USING ERRCODE = 'P0001';

    WHEN v_job.status = 'open' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    WHEN v_job.status = 'open' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at      := now();
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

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
      v_new_cancelled_at      := now();
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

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
      v_new_cancelled_at      := now();
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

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
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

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

    -- Transition 22: work_completed → paid_initial  (system only)
    WHEN v_job.status = 'work_completed' AND p_to = 'paid_initial' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;
      v_warranty_hours := CASE
        WHEN p_meta IS NOT NULL
         AND NULLIF(p_meta->>'warranty_hours', '') ~ '^[0-9]+$'
         AND (p_meta->>'warranty_hours')::int > 0
        THEN (p_meta->>'warranty_hours')::int
        ELSE 48
      END;
      v_new_warranty_expires_at :=
        COALESCE(v_job.completed_at, now()) + pg_catalog.make_interval(hours => v_warranty_hours);

    -- Transition 23: work_completed → payment_failed  (system, or super_admin rejecting manual UPI UTR)
    WHEN v_job.status = 'work_completed' AND p_to = 'payment_failed' THEN
      IF v_role IS NOT NULL
         AND NOT (v_role = 'super_admin' AND COALESCE(p_meta->>'reason', '') = 'upi_utr_rejected') THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 33: paid_initial → payment_failed  (super_admin rejecting invalid Direct UPI UTR before payout/claim)
    WHEN v_job.status = 'paid_initial' AND p_to = 'payment_failed' THEN
      IF (v_role IS DISTINCT FROM 'super_admin' AND v_role IS NOT NULL)
         OR COALESCE(p_meta->>'reason', '') <> 'upi_utr_rejected' THEN
        RAISE EXCEPTION 'forbidden: super_admin UTR rejection required' USING ERRCODE = '42501';
      END IF;
      v_new_warranty_expires_at := NULL;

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
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'rework_in_progress' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    WHEN v_job.status = 'rework_in_progress' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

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
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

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
         warranty_expires_at      = v_new_warranty_expires_at,
         channel_closed_at        = v_new_channel_closed_at,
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

-- -------------------- 6. public.admin_set_job_price() --------------------
CREATE OR REPLACE FUNCTION public.admin_set_job_price(
  p_job_id      uuid,
  p_final_price numeric,
  p_reason      text DEFAULT NULL
)
RETURNS public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_job      public.jobs%ROWTYPE;
  v_updated  public.jobs%ROWTYPE;
  v_price    numeric(10,2);
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_job_id IS NULL OR p_final_price IS NULL OR p_final_price <= 0 THEN
    RAISE EXCEPTION 'validation_failed: job_id and positive final_price are required'
      USING ERRCODE = 'P0001';
  END IF;

  v_price := ROUND(p_final_price, 2);

  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status NOT IN (
    'open'::public.job_status,
    'assigned'::public.job_status,
    'arrived_on_site'::public.job_status,
    'in_progress'::public.job_status,
    'price_revision_pending'::public.job_status,
    'work_completed'::public.job_status,
    'payment_failed'::public.job_status
  ) THEN
    RAISE EXCEPTION 'conflict: cannot modify job price in status %', v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments p
    WHERE p.job_id = p_job_id AND p.status = 'paid'::public.payment_status
  ) THEN
    RAISE EXCEPTION 'conflict: job % already has a paid payment', p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments p
    WHERE p.job_id = p_job_id
      AND p.payment_method = 'direct_upi_utr'
      AND p.upi_verification_status = 'pending_verification'
      AND p.utr_number IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'conflict: verify or reject the submitted UPI UTR before overriding job price'
      USING ERRCODE = 'P0001';
  END IF;

  -- Invalidate stale unsubmitted pending attempts so the next checkout computes with the new price
  UPDATE public.payments
     SET status = 'failed'::public.payment_status
   WHERE job_id = p_job_id
     AND status = 'pending'::public.payment_status
     AND utr_number IS NULL;

  UPDATE public.jobs
     SET final_price = v_price
   WHERE id = p_job_id
   RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.admin_set_job_price(uuid, numeric, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_set_job_price(uuid, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_job_price(uuid, numeric, text) TO giggs_app;

-- -------------------- 7. public.submit_direct_upi_payment() --------------------
CREATE OR REPLACE FUNCTION public.submit_direct_upi_payment(
  p_job_id     uuid,
  p_utr_number text,
  p_payer_vpa  text DEFAULT NULL
)
RETURNS TABLE (
  payment_id              uuid,
  job_id                  uuid,
  status                  public.payment_status,
  job_status              public.job_status,
  utr_number              varchar,
  upi_verification_status varchar,
  total_amount            numeric,
  upi_adjustment_amount   numeric,
  auto_confirmed          boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id               uuid;
  v_role                   text;
  v_utr                    text;
  v_payer_vpa              text;
  v_ps                     public.platform_settings%ROWTYPE;
  v_job                    public.jobs%ROWTYPE;
  v_existing_utr_payment   public.payments%ROWTYPE;
  v_existing_pending       public.payments%ROWTYPE;
  v_payment                public.payments%ROWTYPE;
  v_base_total             numeric(10,2);
  v_adj                    record;
  v_society_commission_bps int := 0;
  v_split                  record;
  v_next_attempt           int;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  v_utr := pg_catalog.btrim(COALESCE(p_utr_number, ''));
  IF v_utr !~ '^[0-9]{12}$' THEN
    RAISE EXCEPTION 'validation_failed: utr_number must be exactly 12 numeric digits'
      USING ERRCODE = 'P0001';
  END IF;

  v_payer_vpa := NULLIF(pg_catalog.btrim(COALESCE(p_payer_vpa, '')), '');
  IF v_payer_vpa IS NOT NULL THEN
    IF pg_catalog.char_length(v_payer_vpa) > 120
       OR v_payer_vpa !~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,40}$' THEN
      RAISE EXCEPTION 'validation_failed: payer_vpa must be a valid UPI ID'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT * INTO v_ps FROM public.platform_settings WHERE id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rule_violation: platform settings not initialized' USING ERRCODE = 'P0001';
  END IF;

  IF v_ps.active_payment_gateway NOT IN ('auto', 'direct_upi_utr') THEN
    RAISE EXCEPTION 'rule_violation: Direct UPI payment gateway is disabled by admin'
      USING ERRCODE = 'P0001';
  END IF;

  -- Lock job BEFORE payments (Guardrail 2)
  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.customer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

  -- Check existing active UTR usage first (idempotency vs duplicate replay)
  SELECT *
    INTO v_existing_utr_payment
    FROM public.payments p
   WHERE p.utr_number = v_utr
     AND p.upi_verification_status IS DISTINCT FROM 'rejected'
   LIMIT 1;

  IF FOUND THEN
    IF v_existing_utr_payment.job_id = p_job_id THEN
      payment_id              := v_existing_utr_payment.id;
      job_id                  := v_job.id;
      status                  := v_existing_utr_payment.status;
      job_status              := v_job.status;
      utr_number              := v_existing_utr_payment.utr_number;
      upi_verification_status := v_existing_utr_payment.upi_verification_status;
      total_amount            := v_existing_utr_payment.total_amount;
      upi_adjustment_amount   := v_existing_utr_payment.upi_adjustment_amount;
      auto_confirmed          := (v_existing_utr_payment.status = 'paid'::public.payment_status);
      RETURN NEXT;
      RETURN;
    END IF;
    RAISE EXCEPTION 'conflict: this 12-digit UTR number has already been submitted on another payment'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments p
    WHERE p.job_id = p_job_id AND p.status = 'paid'::public.payment_status
  ) THEN
    RAISE EXCEPTION 'conflict: job % is already paid', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments p
    WHERE p.job_id = p_job_id
      AND p.payment_method = 'direct_upi_utr'
      AND p.status = 'pending'::public.payment_status
      AND p.utr_number IS NOT NULL
      AND p.upi_verification_status = 'pending_verification'
  ) THEN
    RAISE EXCEPTION 'conflict: a Direct UPI UTR is already awaiting admin verification for this job'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status = 'payment_failed'::public.job_status THEN
    SELECT * INTO v_job
      FROM public.transition_job(
        p_job_id,
        'work_completed'::public.job_status,
        jsonb_build_object('reason', 'direct_upi_retry')
      );
  ELSIF v_job.status IS DISTINCT FROM 'work_completed'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: expected work_completed or payment_failed, got %',
      v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  v_base_total := COALESCE(v_job.final_price, v_job.base_price);
  IF v_base_total IS NULL OR v_base_total <= 0 THEN
    RAISE EXCEPTION 'validation_failed: agreed job total must be positive' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_adj
    FROM public.compute_upi_adjusted_amount(v_base_total, v_ps.upi_adjustment_bps);

  IF v_job.drive_id IS NOT NULL THEN
    SELECT LEAST(s.commission_bps, v_ps.platform_fee_bps)
      INTO v_society_commission_bps
      FROM public.drives d
      JOIN public.societies s ON s.id = d.society_id
     WHERE d.id = v_job.drive_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'validation_failed: drive society not found for job %', p_job_id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT * INTO v_split
    FROM public.compute_payment_split(
      v_adj.adjusted_total,
      v_ps.worker_share_bps,
      v_ps.warranty_hold_bps,
      v_ps.platform_fee_bps,
      v_society_commission_bps
    );

  SELECT *
    INTO v_existing_pending
    FROM public.payments p
   WHERE p.job_id = p_job_id
     AND p.status = 'pending'::public.payment_status
     AND p.utr_number IS NULL
   ORDER BY p.attempt_number DESC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    UPDATE public.payments
       SET total_amount             = v_split.total_amount,
           worker_share_bps         = v_ps.worker_share_bps,
           warranty_hold_bps        = v_ps.warranty_hold_bps,
           platform_fee_bps         = v_ps.platform_fee_bps,
           worker_initial_payout    = v_split.worker_initial_payout,
           warranty_hold_amount     = v_split.warranty_hold_amount,
           platform_gross_fee       = v_split.platform_gross_fee,
           society_admin_commission = v_split.society_admin_commission,
           gateway_order_id         = NULL,
           payment_method           = 'direct_upi_utr',
           upi_adjustment_amount    = v_adj.upi_adjustment_amount,
           utr_number               = v_utr,
           payer_vpa                = v_payer_vpa,
           upi_verification_status  = 'pending_verification',
           upi_rejection_reason     = NULL
     WHERE id = v_existing_pending.id
     RETURNING * INTO v_payment;
  ELSE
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
      payment_method,
      upi_adjustment_amount,
      utr_number,
      payer_vpa,
      upi_verification_status,
      status
    ) VALUES (
      p_job_id,
      v_next_attempt,
      v_split.total_amount,
      v_ps.worker_share_bps,
      v_ps.warranty_hold_bps,
      v_ps.platform_fee_bps,
      v_split.worker_initial_payout,
      v_split.warranty_hold_amount,
      v_split.platform_gross_fee,
      0,
      0,
      v_split.society_admin_commission,
      'direct_upi_utr',
      v_adj.upi_adjustment_amount,
      v_utr,
      v_payer_vpa,
      'pending_verification',
      'pending'::public.payment_status
    )
    RETURNING * INTO v_payment;
  END IF;

  IF v_ps.upi_auto_confirm THEN
    -- Execute system settlement atomically in the same transaction, then restore actor identity.
    PERFORM pg_catalog.set_config('app.user_id', '', true);
    PERFORM pg_catalog.set_config('app.role', '', true);

    PERFORM *
      FROM public.apply_payment_success(
        v_payment.id,
        'UPI_UTR_' || v_utr,
        v_ps.warranty_hours,
        NULL
      );

    PERFORM pg_catalog.set_config('app.user_id', v_actor_id::text, true);
    PERFORM pg_catalog.set_config('app.role', v_role, true);

    SELECT * INTO v_payment FROM public.payments WHERE id = v_payment.id;
    SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id;
  END IF;

  payment_id              := v_payment.id;
  job_id                  := v_job.id;
  status                  := v_payment.status;
  job_status              := v_job.status;
  utr_number              := v_payment.utr_number;
  upi_verification_status := v_payment.upi_verification_status;
  total_amount            := v_payment.total_amount;
  upi_adjustment_amount   := v_payment.upi_adjustment_amount;
  auto_confirmed          := v_ps.upi_auto_confirm;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.submit_direct_upi_payment(uuid, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.submit_direct_upi_payment(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_direct_upi_payment(uuid, text, text) TO giggs_app;

-- -------------------- 8. public.admin_verify_upi_payment() --------------------
CREATE OR REPLACE FUNCTION public.admin_verify_upi_payment(
  p_payment_id uuid,
  p_decision   text,
  p_notes      text DEFAULT NULL
)
RETURNS TABLE (
  ok                      boolean,
  payment_id              uuid,
  upi_verification_status varchar,
  payment_status          public.payment_status,
  job_id                  uuid,
  job_status              public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id        uuid;
  v_role            text;
  v_clean_decision  text;
  v_clean_notes     text;
  v_job_id          uuid;
  v_job             public.jobs%ROWTYPE;
  v_payment         public.payments%ROWTYPE;
  v_warranty_hours  int := 48;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  v_clean_decision := pg_catalog.btrim(COALESCE(p_decision, ''));
  IF v_clean_decision NOT IN ('verified', 'rejected') THEN
    RAISE EXCEPTION 'validation_failed: decision must be verified or rejected'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');

  -- Step 1 (Guardrail 2): Locate job_id without locking payments first.
  SELECT p.job_id INTO v_job_id
    FROM public.payments p
   WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found: %', p_payment_id USING ERRCODE = 'P0001';
  END IF;

  -- Step 2: Lock jobs BEFORE payments / holds / payouts.
  SELECT * INTO v_job FROM public.jobs j WHERE j.id = v_job_id FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments p WHERE p.id = p_payment_id FOR UPDATE;

  IF v_payment.payment_method IS DISTINCT FROM 'direct_upi_utr' OR v_payment.utr_number IS NULL THEN
    RAISE EXCEPTION 'rule_violation: payment % is not a Direct UPI UTR submission', p_payment_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_clean_decision = 'verified' THEN
    IF v_payment.upi_verification_status = 'rejected' THEN
      RAISE EXCEPTION 'conflict: payment % was already rejected', p_payment_id
        USING ERRCODE = 'P0001';
    END IF;

    IF v_payment.upi_verification_status = 'verified'
       AND v_payment.status = 'paid'::public.payment_status THEN
      ok                      := true;
      payment_id              := v_payment.id;
      upi_verification_status := v_payment.upi_verification_status;
      payment_status          := v_payment.status;
      job_id                  := v_job.id;
      job_status              := v_job.status;
      RETURN NEXT;
      RETURN;
    END IF;

    UPDATE public.payments p
       SET upi_verification_status = 'verified',
           upi_verified_by         = v_actor_id,
           upi_verified_at         = now(),
           upi_rejection_reason    = NULL
     WHERE p.id = v_payment.id;

    IF v_payment.status = 'pending'::public.payment_status THEN
      SELECT ps.warranty_hours INTO v_warranty_hours
        FROM public.platform_settings ps WHERE ps.id = 1;
      v_warranty_hours := COALESCE(v_warranty_hours, 48);

      PERFORM pg_catalog.set_config('app.user_id', '', true);
      PERFORM pg_catalog.set_config('app.role', '', true);

      PERFORM *
        FROM public.apply_payment_success(
          v_payment.id,
          'UPI_UTR_' || v_payment.utr_number,
          v_warranty_hours,
          NULL
        );

      PERFORM pg_catalog.set_config('app.user_id', v_actor_id::text, true);
      PERFORM pg_catalog.set_config('app.role', v_role, true);
    END IF;
  ELSE
    -- v_clean_decision = 'rejected'
    IF v_payment.upi_verification_status = 'rejected' THEN
      ok                      := true;
      payment_id              := v_payment.id;
      upi_verification_status := v_payment.upi_verification_status;
      payment_status          := v_payment.status;
      job_id                  := v_job.id;
      job_status              := v_job.status;
      RETURN NEXT;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.payouts po
      WHERE po.payment_id = v_payment.id
        AND po.status IS DISTINCT FROM 'queued'::public.payout_status
    ) THEN
      RAISE EXCEPTION 'conflict: payouts for payment % have already started processing; resolve via dispute',
        p_payment_id
        USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.warranty_claims wc WHERE wc.job_id = v_job.id
    ) OR EXISTS (
      SELECT 1 FROM public.warranty_holds wh
      WHERE wh.job_id = v_job.id
        AND wh.status IS DISTINCT FROM 'held'::public.hold_status
    ) THEN
      RAISE EXCEPTION 'conflict: warranty hold or claim already progressed for job %; resolve via dispute',
        v_job.id
        USING ERRCODE = 'P0001';
    END IF;

    DELETE FROM public.payouts po
     WHERE po.payment_id = v_payment.id
       AND po.status = 'queued'::public.payout_status;

    DELETE FROM public.warranty_holds wh
     WHERE wh.payment_id = v_payment.id
       AND wh.status = 'held'::public.hold_status;

    UPDATE public.payments p
       SET status                  = 'failed'::public.payment_status,
           upi_verification_status = 'rejected',
           upi_verified_by         = v_actor_id,
           upi_verified_at         = now(),
           upi_rejection_reason    = COALESCE(v_clean_notes, 'Invalid or unverified UTR reference')
     WHERE p.id = v_payment.id;

    IF v_job.status IN ('work_completed'::public.job_status, 'paid_initial'::public.job_status) THEN
      PERFORM public.transition_job(
        v_job.id,
        'payment_failed'::public.job_status,
        jsonb_build_object(
          'reason', 'upi_utr_rejected',
          'payment_id', v_payment.id,
          'utr_number', v_payment.utr_number,
          'notes', v_clean_notes
        )
      );
    END IF;
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id;
  SELECT * INTO v_job FROM public.jobs WHERE id = v_job_id;

  ok                      := true;
  payment_id              := v_payment.id;
  upi_verification_status := v_payment.upi_verification_status;
  payment_status          := v_payment.status;
  job_id                  := v_job.id;
  job_status              := v_job.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.admin_verify_upi_payment(uuid, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_verify_upi_payment(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_verify_upi_payment(uuid, text, text) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.admin_verify_upi_payment(uuid, text, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.admin_verify_upi_payment(uuid, text, text);

REVOKE ALL ON FUNCTION public.submit_direct_upi_payment(uuid, text, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.submit_direct_upi_payment(uuid, text, text);

REVOKE ALL ON FUNCTION public.admin_set_job_price(uuid, numeric, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.admin_set_job_price(uuid, numeric, text);

REVOKE ALL ON FUNCTION public.compute_upi_adjusted_amount(numeric, int) FROM giggs_app;
DROP FUNCTION IF EXISTS public.compute_upi_adjusted_amount(numeric, int);

DROP INDEX IF EXISTS public.idx_payments_unique_active_utr;

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS chk_payments_payment_method,
  DROP CONSTRAINT IF EXISTS chk_payments_utr_number,
  DROP CONSTRAINT IF EXISTS chk_payments_upi_verification_status,
  DROP COLUMN IF EXISTS upi_rejection_reason,
  DROP COLUMN IF EXISTS upi_verified_at,
  DROP COLUMN IF EXISTS upi_verified_by,
  DROP COLUMN IF EXISTS upi_verification_status,
  DROP COLUMN IF EXISTS payer_vpa,
  DROP COLUMN IF EXISTS utr_number,
  DROP COLUMN IF EXISTS upi_adjustment_amount,
  DROP COLUMN IF EXISTS payment_method;

ALTER TABLE public.platform_settings
  DROP CONSTRAINT IF EXISTS chk_platform_settings_merchant_upi_vpa,
  DROP CONSTRAINT IF EXISTS chk_platform_settings_merchant_payee_name,
  DROP CONSTRAINT IF EXISTS chk_platform_settings_active_payment_gateway,
  DROP CONSTRAINT IF EXISTS chk_platform_settings_upi_adjustment_bps,
  DROP COLUMN IF EXISTS upi_adjustment_bps,
  DROP COLUMN IF EXISTS upi_auto_confirm,
  DROP COLUMN IF EXISTS active_payment_gateway,
  DROP COLUMN IF EXISTS merchant_payee_name,
  DROP COLUMN IF EXISTS merchant_upi_vpa;
