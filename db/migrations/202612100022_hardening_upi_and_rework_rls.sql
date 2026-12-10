-- migrate:up

-- ==================== PASS A HARDENING: DIRECT UPI FAIL-CLOSED & REWORK RLS ====================
-- 1. Disable Direct UPI self-confirmation by default (upi_auto_confirm = false) and reject true overrides.
-- 2. Extract private _internal_apply_payment_success() owned by giggs_owner (no giggs_app execute grant)
--    so admin_verify_upi_payment() and apply_payment_success() settle without GUC set_config hacks.
-- 3. Make submit_direct_upi_payment() strictly pending-only (never settles or calls apply_payment_success).
-- 4. Guard transition_job(), claim_queued_payouts(), and file_warranty_claim() against unverified Direct UPI.
-- 5. Add cycle-breaking is_rework_worker_for_job() and extend jobs_select_worker RLS so assigned rework
--    workers can read their rework jobs on /api/me/jobs, /api/jobs/[id], and /worker/jobs/[id].

-- -------------------- 1. Lock down upi_auto_confirm --------------------
ALTER TABLE public.platform_settings
  ALTER COLUMN upi_auto_confirm SET DEFAULT false;

UPDATE public.platform_settings
   SET upi_auto_confirm = false,
       updated_at       = now()
 WHERE upi_auto_confirm IS DISTINCT FROM false;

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
  v_auto_confirm   boolean;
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

  IF p_patch ? 'upi_auto_confirm' THEN
    v_auto_confirm := COALESCE((p_patch ->> 'upi_auto_confirm')::boolean, false);
    IF v_auto_confirm THEN
      RAISE EXCEPTION 'rule_violation: Direct UPI self-confirmation is disabled; manual or bank verification is required'
        USING ERRCODE = 'P0001';
    END IF;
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
         upi_auto_confirm               = false,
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


-- -------------------- 2. Update transition_job() for verified Direct UPI settlement --------------------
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

    -- Transition 22: work_completed -> paid_initial (system OR super_admin after Direct UPI verified settlement)
    WHEN v_job.status = 'work_completed' AND p_to = 'paid_initial' THEN
      IF v_role IS NOT NULL
         AND NOT (
           v_role = 'super_admin'
           AND COALESCE(p_meta->>'reason', '') = 'upi_utr_verified'
           AND NULLIF(p_meta->>'payment_id', '') ~ '^[0-9a-fA-F-]{36}$'
           AND EXISTS (
             SELECT 1
             FROM public.payments p
             WHERE p.id = (p_meta->>'payment_id')::uuid
               AND p.job_id = p_job_id
               AND p.payment_method = 'direct_upi_utr'
               AND p.upi_verification_status = 'verified'
               AND p.status = 'paid'::public.payment_status
           )
         ) THEN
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

    -- Transition 23: work_completed -> payment_failed (system, or super_admin rejecting manual UPI UTR)
    WHEN v_job.status = 'work_completed' AND p_to = 'payment_failed' THEN
      IF v_role IS NOT NULL
         AND NOT (v_role = 'super_admin' AND COALESCE(p_meta->>'reason', '') = 'upi_utr_rejected') THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 33: paid_initial -> payment_failed (super_admin rejecting invalid Direct UPI UTR before payout/claim)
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


-- -------------------- 3. Private _internal_apply_payment_success() + public wrapper --------------------
CREATE OR REPLACE FUNCTION public._internal_apply_payment_success(
  p_payment_id       uuid,
  p_gateway_txn_id   text,
  p_warranty_hours   int DEFAULT 48,
  p_gateway_order_id text DEFAULT NULL
)
RETURNS TABLE (
  outcome    text,
  payment_id uuid,
  job_id     uuid,
  job_status public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_clean_txn_id         text;
  v_clean_order_id       text;
  v_resolved_payment_id  uuid;
  v_resolved_job_id      uuid;
  v_job                  public.jobs%ROWTYPE;
  v_payment              public.payments%ROWTYPE;
  v_release_at           timestamptz;
  v_worker_payout_acct   uuid;
  v_society_admin_id     uuid;
  v_admin_payout_acct    uuid;
BEGIN
  v_clean_txn_id   := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_txn_id, '')), '');
  v_clean_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_order_id, '')), '');

  IF v_clean_txn_id IS NULL THEN
    RAISE EXCEPTION 'validation_failed: gateway_txn_id is required' USING ERRCODE = 'P0001';
  END IF;

  IF p_warranty_hours IS NULL OR p_warranty_hours <= 0 THEN
    RAISE EXCEPTION 'validation_failed: warranty_hours must be positive' USING ERRCODE = 'P0001';
  END IF;

  IF p_payment_id IS NULL AND v_clean_order_id IS NULL THEN
    RAISE EXCEPTION 'validation_failed: payment_id or gateway_order_id is required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_payment_id IS NOT NULL THEN
    SELECT p.id, p.job_id
      INTO v_resolved_payment_id, v_resolved_job_id
      FROM public.payments p
     WHERE p.id = p_payment_id;
  ELSE
    SELECT p.id, p.job_id
      INTO v_resolved_payment_id, v_resolved_job_id
      FROM public.payments p
     WHERE p.gateway_order_id = v_clean_order_id;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found' USING ERRCODE = 'P0001';
  END IF;

  -- Lock public.jobs BEFORE public.payments / holds / payouts.
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_resolved_job_id
   FOR UPDATE;

  SELECT * INTO v_payment
    FROM public.payments p
   WHERE p.id = v_resolved_payment_id
   FOR UPDATE;

  IF v_clean_order_id IS NOT NULL
     AND v_payment.gateway_order_id IS NOT NULL
     AND v_payment.gateway_order_id <> v_clean_order_id THEN
    RAISE EXCEPTION 'conflict: gateway_order_id mismatch for payment %', v_payment.id
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.payments p
    WHERE p.gateway_txn_id = v_clean_txn_id
      AND p.id <> v_payment.id
  ) THEN
    RAISE EXCEPTION 'conflict: gateway_txn_id already credited on another payment'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_payment.status = 'paid'::public.payment_status
     OR v_job.status IN (
       'paid_initial'::public.job_status,
       'warranty_claim_under_review'::public.job_status,
       'rework_in_progress'::public.job_status,
       'closed'::public.job_status
     )
     OR EXISTS (
       SELECT 1
       FROM public.payments p
       WHERE p.job_id = v_job.id
         AND p.status = 'paid'::public.payment_status
     ) THEN
    outcome    := 'already_paid';
    payment_id := v_payment.id;
    job_id     := v_job.id;
    job_status := v_job.status;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payment.status IS DISTINCT FROM 'pending'::public.payment_status THEN
    RAISE EXCEPTION 'conflict: payment % is in non-pending status %',
      v_payment.id, v_payment.status
      USING ERRCODE = 'P0001';
  END IF;

  -- Fail-closed Direct UPI guard: unverified UTR submissions can never settle.
  IF v_payment.payment_method = 'direct_upi_utr'
     AND v_payment.upi_verification_status IS DISTINCT FROM 'verified' THEN
    RAISE EXCEPTION 'rule_violation: Direct UPI payment % must be verified before settlement',
      v_payment.id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'work_completed'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: expected work_completed before capture, got %',
      v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.worker_id IS NULL THEN
    RAISE EXCEPTION 'rule_violation: cannot settle job without assigned worker'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payments
     SET status           = 'paid'::public.payment_status,
         gateway_txn_id   = v_clean_txn_id,
         gateway_order_id = COALESCE(gateway_order_id, v_clean_order_id)
   WHERE id = v_payment.id;

  v_release_at := COALESCE(v_job.completed_at, now()) + pg_catalog.make_interval(hours => p_warranty_hours);

  INSERT INTO public.warranty_holds (
    job_id,
    payment_id,
    amount,
    status,
    release_at
  ) VALUES (
    v_job.id,
    v_payment.id,
    v_payment.warranty_hold_amount,
    'held'::public.hold_status,
    v_release_at
  )
  ON CONFLICT (job_id) DO NOTHING;

  SELECT pa.id
    INTO v_worker_payout_acct
    FROM public.payout_accounts pa
   WHERE pa.user_id = v_job.worker_id
     AND pa.is_verified = true
   ORDER BY pa.is_default DESC, pa.created_at ASC
   LIMIT 1;

  IF v_payment.worker_initial_payout > 0 THEN
    INSERT INTO public.payouts (
      job_id,
      payment_id,
      claim_id,
      recipient_user_id,
      payout_account_id,
      payout_type,
      amount,
      idempotency_key,
      status
    ) VALUES (
      v_job.id,
      v_payment.id,
      NULL,
      v_job.worker_id,
      v_worker_payout_acct,
      'worker_initial'::public.payout_type,
      v_payment.worker_initial_payout,
      v_payment.id::text || ':worker_initial',
      'queued'::public.payout_status
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  IF v_job.drive_id IS NOT NULL AND v_payment.society_admin_commission > 0 THEN
    SELECT s.admin_user_id
      INTO v_society_admin_id
      FROM public.drives d
      JOIN public.societies s ON s.id = d.society_id
     WHERE d.id = v_job.drive_id;

    IF v_society_admin_id IS NOT NULL THEN
      SELECT pa.id
        INTO v_admin_payout_acct
        FROM public.payout_accounts pa
       WHERE pa.user_id = v_society_admin_id
         AND pa.is_verified = true
       ORDER BY pa.is_default DESC, pa.created_at ASC
       LIMIT 1;

      INSERT INTO public.payouts (
        job_id,
        payment_id,
        claim_id,
        recipient_user_id,
        payout_account_id,
        payout_type,
        amount,
        idempotency_key,
        status
      ) VALUES (
        v_job.id,
        v_payment.id,
        NULL,
        v_society_admin_id,
        v_admin_payout_acct,
        'society_admin_commission'::public.payout_type,
        v_payment.society_admin_commission,
        v_payment.id::text || ':society_admin_commission',
        'queued'::public.payout_status
      )
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;
  END IF;

  SELECT *
    INTO v_job
    FROM public.transition_job(
      v_job.id,
      'paid_initial'::public.job_status,
      jsonb_build_object(
        'payment_id', v_payment.id,
        'gateway_txn_id', v_clean_txn_id,
        'warranty_hours', p_warranty_hours,
        'reason', CASE
          WHEN v_payment.payment_method = 'direct_upi_utr' THEN 'upi_utr_verified'
          ELSE 'gateway_webhook'
        END
      )
    );

  outcome    := 'applied';
  payment_id := v_payment.id;
  job_id     := v_job.id;
  job_status := v_job.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public._internal_apply_payment_success(uuid, text, int, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public._internal_apply_payment_success(uuid, text, int, text) FROM PUBLIC, giggs_app;

CREATE OR REPLACE FUNCTION public.apply_payment_success(
  p_payment_id       uuid,
  p_gateway_txn_id   text,
  p_warranty_hours   int DEFAULT 48,
  p_gateway_order_id text DEFAULT NULL
)
RETURNS TABLE (
  outcome    text,
  payment_id uuid,
  job_id     uuid,
  job_status public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT *
    FROM public._internal_apply_payment_success(
      p_payment_id,
      p_gateway_txn_id,
      p_warranty_hours,
      p_gateway_order_id
    );
END;
$$;

ALTER FUNCTION public.apply_payment_success(uuid, text, int, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.apply_payment_success(uuid, text, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_payment_success(uuid, text, int, text) TO giggs_app;


-- -------------------- 4. Fail-closed submit_direct_upi_payment() (pending-only) --------------------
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

  -- Lock job BEFORE payments.
  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.customer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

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
      auto_confirmed          := false;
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

  payment_id              := v_payment.id;
  job_id                  := v_job.id;
  status                  := v_payment.status;
  job_status              := v_job.status;
  utr_number              := v_payment.utr_number;
  upi_verification_status := v_payment.upi_verification_status;
  total_amount            := v_payment.total_amount;
  upi_adjustment_amount   := v_payment.upi_adjustment_amount;
  auto_confirmed          := false;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.submit_direct_upi_payment(uuid, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.submit_direct_upi_payment(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_direct_upi_payment(uuid, text, text) TO giggs_app;


-- -------------------- 5. admin_verify_upi_payment() using _internal_apply_payment_success() --------------------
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

  SELECT p.job_id INTO v_job_id
    FROM public.payments p
   WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found: %', p_payment_id USING ERRCODE = 'P0001';
  END IF;

  -- Lock jobs BEFORE payments / holds / payouts.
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

      PERFORM *
        FROM public._internal_apply_payment_success(
          v_payment.id,
          'UPI_UTR_' || v_payment.utr_number,
          v_warranty_hours,
          NULL
        );
    END IF;
  ELSE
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


-- -------------------- 6. Defense-in-depth guards on claim_queued_payouts() & file_warranty_claim() --------------------
CREATE OR REPLACE FUNCTION public.claim_queued_payouts(
  p_limit int DEFAULT 20
)
RETURNS TABLE (
  claimed            jsonb,
  skipped_unverified int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_limit   int;
  v_claimed jsonb := '[]'::jsonb;
  v_skipped int   := 0;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  IF p_limit IS NULL OR p_limit <= 0 OR p_limit > 100 THEN
    RAISE EXCEPTION 'validation_failed: p_limit must be between 1 and 100'
      USING ERRCODE = 'P0001';
  END IF;
  v_limit := p_limit;

  WITH unbound_rows AS (
    SELECT py.id AS payout_id,
           (
             SELECT pa.id
               FROM public.payout_accounts pa
              WHERE pa.user_id = py.recipient_user_id
                AND pa.is_verified = true
              ORDER BY pa.is_default DESC, pa.created_at ASC
              LIMIT 1
           ) AS verified_account_id
      FROM public.payouts py
     WHERE py.status = 'queued'::public.payout_status
       AND py.payout_account_id IS NULL
     ORDER BY py.created_at ASC, py.id ASC
       FOR UPDATE OF py SKIP LOCKED
  )
  UPDATE public.payouts py
     SET payout_account_id = ub.verified_account_id
    FROM unbound_rows ub
   WHERE py.id = ub.payout_id
     AND ub.verified_account_id IS NOT NULL;

  WITH eligible AS (
    SELECT py.id,
           pa.account_type,
           pa.provider_fund_account_id
      FROM public.payouts py
      JOIN public.payout_accounts pa ON pa.id = py.payout_account_id
     WHERE py.status = 'queued'::public.payout_status
       AND pa.is_verified = true
       AND (
         py.payment_id IS NULL
         OR NOT EXISTS (
           SELECT 1
           FROM public.payments src_p
           WHERE src_p.id = py.payment_id
             AND src_p.payment_method = 'direct_upi_utr'
             AND (
               src_p.status IS DISTINCT FROM 'paid'::public.payment_status
               OR src_p.upi_verification_status IS DISTINCT FROM 'verified'
             )
         )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.payments job_p
         WHERE job_p.job_id = py.job_id
           AND job_p.payment_method = 'direct_upi_utr'
           AND job_p.status = 'paid'::public.payment_status
           AND job_p.upi_verification_status IS DISTINCT FROM 'verified'
       )
     ORDER BY py.created_at ASC, py.id ASC
     LIMIT v_limit
     FOR UPDATE OF py SKIP LOCKED
  ),
  updated AS (
    UPDATE public.payouts py
       SET status = 'processing'::public.payout_status
      FROM eligible el
     WHERE py.id = el.id
     RETURNING
       py.id AS payout_id,
       py.job_id,
       py.payout_type,
       py.amount::text AS amount,
       py.idempotency_key,
       el.account_type,
       el.provider_fund_account_id
  )
  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'payout_id', u.payout_id,
               'job_id', u.job_id,
               'payout_type', u.payout_type,
               'amount', u.amount,
               'idempotency_key', u.idempotency_key,
               'account_type', u.account_type,
               'provider_fund_account_id', u.provider_fund_account_id
             )
           ),
           '[]'::jsonb
         )
    INTO v_claimed
    FROM updated u;

  SELECT COUNT(*)::int
    INTO v_skipped
    FROM public.payouts py
    LEFT JOIN public.payout_accounts pa ON pa.id = py.payout_account_id
   WHERE py.status = 'queued'::public.payout_status
     AND (py.payout_account_id IS NULL OR pa.is_verified IS DISTINCT FROM true);

  claimed            := v_claimed;
  skipped_unverified := v_skipped;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.claim_queued_payouts(int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.claim_queued_payouts(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_queued_payouts(int) TO giggs_app;


CREATE OR REPLACE FUNCTION public.file_warranty_claim(
  p_job_id           uuid,
  p_reason           text,
  p_claim_photo_path text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id     uuid;
  v_role         text;
  v_clean_reason text;
  v_clean_photo  text;
  v_job          public.jobs%ROWTYPE;
  v_hold         public.warranty_holds%ROWTYPE;
  v_claim_id     uuid;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  v_clean_reason := NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), '');
  IF v_clean_reason IS NULL OR pg_catalog.char_length(v_clean_reason) > 1000 THEN
    RAISE EXCEPTION 'validation_failed: reason is required (1..1000 chars)'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_photo := NULLIF(pg_catalog.btrim(COALESCE(p_claim_photo_path, '')), '');
  IF v_clean_photo IS NOT NULL THEN
    IF v_clean_photo !~ ('^jobs/' || p_job_id::text || '/claim_photo/[0-9a-f-]{36}\.(jpg|png|webp)$') THEN
      RAISE EXCEPTION 'validation_failed: claim_photo_path must match jobs/{job_id}/claim_photo/{uuid}.{ext}'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = p_job_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.customer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.warranty_claims wc WHERE wc.job_id = p_job_id
  ) THEN
    RAISE EXCEPTION 'claim_already_exists: a warranty claim already exists for job %', p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status = 'closed'::public.job_status THEN
    RAISE EXCEPTION 'hold_already_released: job % is already closed', p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_hold
    FROM public.warranty_holds wh
   WHERE wh.job_id = p_job_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'rule_violation: warranty hold not found (job status: %)', v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_hold.status IS DISTINCT FROM 'held'::public.hold_status THEN
    RAISE EXCEPTION 'hold_already_released: warranty hold status is %', v_hold.status
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.payments p
    WHERE p.id = v_hold.payment_id
      AND p.payment_method = 'direct_upi_utr'
      AND (
        p.status IS DISTINCT FROM 'paid'::public.payment_status
        OR p.upi_verification_status IS DISTINCT FROM 'verified'
      )
  ) THEN
    RAISE EXCEPTION 'rule_violation: cannot file warranty claim before Direct UPI payment is verified'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'paid_initial'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: warranty claim requires paid_initial (current: %)', v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF now() >= v_hold.release_at THEN
    RAISE EXCEPTION 'warranty_window_expired: warranty window closed at %', v_hold.release_at
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.warranty_claims (
    job_id,
    reason,
    claim_photo_path,
    status
  ) VALUES (
    p_job_id,
    v_clean_reason,
    v_clean_photo,
    'under_review'::public.claim_status
  )
  RETURNING id INTO v_claim_id;

  PERFORM *
    FROM public.transition_job(
      p_job_id,
      'warranty_claim_under_review'::public.job_status,
      jsonb_build_object('claim_id', v_claim_id)
    );

  RETURN v_claim_id;
END;
$$;

ALTER FUNCTION public.file_warranty_claim(uuid, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.file_warranty_claim(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.file_warranty_claim(uuid, text, text) TO giggs_app;


-- -------------------- 7. Cycle-breaking rework worker RLS on public.jobs --------------------
CREATE OR REPLACE FUNCTION public.is_rework_worker_for_job(p_job_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT (select public.app_user_id()) IS NOT NULL
    AND (select public.app_role()) = 'worker'
    AND EXISTS (
      SELECT 1
      FROM public.warranty_claims wc
      WHERE wc.job_id = p_job_id
        AND wc.rework_worker_id = (select public.app_user_id())
        AND wc.status IN ('approved'::public.claim_status, 'resolved'::public.claim_status)
    );
$$;

ALTER FUNCTION public.is_rework_worker_for_job(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.is_rework_worker_for_job(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_rework_worker_for_job(uuid) TO giggs_app;

DROP POLICY IF EXISTS jobs_select_worker ON public.jobs;
CREATE POLICY jobs_select_worker
  ON public.jobs FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND status <> 'open'::public.job_status
    AND (
      worker_id = (select public.app_user_id())
      OR public.is_rework_worker_for_job(id)
    )
  );


-- migrate:down

DROP POLICY IF EXISTS jobs_select_worker ON public.jobs;
CREATE POLICY jobs_select_worker
  ON public.jobs FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND worker_id = (select public.app_user_id())
    AND status <> 'open'::public.job_status
  );

REVOKE ALL ON FUNCTION public.is_rework_worker_for_job(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.is_rework_worker_for_job(uuid);

REVOKE ALL ON FUNCTION public._internal_apply_payment_success(uuid, text, int, text) FROM PUBLIC, giggs_app;
DROP FUNCTION IF EXISTS public._internal_apply_payment_success(uuid, text, int, text);

ALTER TABLE public.platform_settings
  ALTER COLUMN upi_auto_confirm SET DEFAULT true;
