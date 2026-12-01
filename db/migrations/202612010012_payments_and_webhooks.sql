-- migrate:up

-- ==================== T12: PAYMENTS, WEBHOOKS & STATE LEDGER FUNCTIONS ====================
-- 1. Add nullable UNIQUE gateway_order_id on public.payments (O-01 / Razorpay D-08, Option B).
-- 2. Extend public.transition_job() Transition 22 (work_completed -> paid_initial) to set warranty_expires_at.
-- 3. Add public.create_payment_attempt(job_id) & public.set_payment_gateway_order_id(payment_id, gateway_order_id).
-- 4. Add system-only webhook & capture functions:
--      - public.record_webhook_event(provider, external_event_id, event_type, payload)
--      - public.mark_webhook_event_processed(event_id)
--      - public.apply_payment_success(payment_id, gateway_txn_id, warranty_hours, gateway_order_id)
--      - public.apply_payment_failure(payment_id, gateway_txn_id, gateway_order_id)
-- Security:
--   - SECURITY DEFINER, SET search_path = public, pg_temp, owned by giggs_owner.
--   - REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO giggs_app.
--   - System-only functions strictly verify app_user_id() IS NULL AND app_role() IS NULL (ERRCODE 42501).
--   - Guardrail 2: Every mutating function locks public.jobs FOR UPDATE BEFORE locking/updating
--     public.payments, public.warranty_holds, or public.payouts to prevent lock-order deadlocks.

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS gateway_order_id varchar UNIQUE;


-- -------------------- public.transition_job (T12 extension: warranty_expires_at) --------------------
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

    -- Transition 22: work_completed → paid_initial  (system only; sets warranty_expires_at)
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
         warranty_expires_at      = v_new_warranty_expires_at,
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


-- -------------------- public.create_payment_attempt --------------------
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

  -- Retry from payment_failed uses canonical Transition 24 (payment_failed -> work_completed)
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

  -- Reuse active pending attempt if customer double-taps while work_completed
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

  -- Server-authoritative agreed price per MONEY_FLOW.md
  v_total_amount := COALESCE(v_job.final_price, v_job.base_price);
  IF v_total_amount IS NULL OR v_total_amount <= 0 THEN
    RAISE EXCEPTION 'validation_failed: agreed job total must be positive'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.drive_id IS NOT NULL THEN
    SELECT s.commission_bps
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


-- -------------------- public.set_payment_gateway_order_id --------------------
CREATE OR REPLACE FUNCTION public.set_payment_gateway_order_id(
  p_payment_id       uuid,
  p_gateway_order_id text
)
RETURNS public.payments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_clean_order_id text;
  v_job_id         uuid;
  v_job            public.jobs%ROWTYPE;
  v_payment        public.payments%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  v_clean_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_order_id, '')), '');
  IF v_clean_order_id IS NULL OR pg_catalog.char_length(v_clean_order_id) > 128 THEN
    RAISE EXCEPTION 'validation_failed: gateway_order_id must be 1..128 chars'
      USING ERRCODE = 'P0001';
  END IF;

  -- Guardrail 2: Resolve job_id without locking payments first, then lock jobs BEFORE payments.
  SELECT p.job_id INTO v_job_id
    FROM public.payments p
   WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found: %', p_payment_id USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_job
    FROM public.jobs
   WHERE id = v_job_id
   FOR UPDATE;

  IF v_job.customer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_payment
    FROM public.payments
   WHERE id = p_payment_id
   FOR UPDATE;

  IF v_payment.status IS DISTINCT FROM 'pending'::public.payment_status THEN
    RAISE EXCEPTION 'conflict: cannot attach gateway_order_id to non-pending payment %',
      p_payment_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_payment.gateway_order_id IS NOT NULL THEN
    RETURN v_payment;
  END IF;

  UPDATE public.payments
     SET gateway_order_id = v_clean_order_id
   WHERE id = p_payment_id
   RETURNING * INTO v_payment;

  RETURN v_payment;
END;
$$;

ALTER FUNCTION public.set_payment_gateway_order_id(uuid, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.set_payment_gateway_order_id(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_payment_gateway_order_id(uuid, text) TO giggs_app;


-- -------------------- public.record_webhook_event --------------------
CREATE OR REPLACE FUNCTION public.record_webhook_event(
  p_provider          text,
  p_external_event_id text,
  p_event_type        text,
  p_payload           jsonb
)
RETURNS TABLE (
  event_row_id      uuid,
  is_new            boolean,
  already_processed boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_provider   text;
  v_clean_event_id   text;
  v_clean_event_type text;
  v_inserted_id      uuid;
  v_existing         public.webhook_events%ROWTYPE;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  v_clean_provider   := NULLIF(pg_catalog.btrim(COALESCE(p_provider, '')), '');
  v_clean_event_id   := NULLIF(pg_catalog.btrim(COALESCE(p_external_event_id, '')), '');
  v_clean_event_type := NULLIF(pg_catalog.btrim(COALESCE(p_event_type, '')), '');

  IF v_clean_provider IS NULL OR v_clean_event_id IS NULL OR v_clean_event_type IS NULL OR p_payload IS NULL THEN
    RAISE EXCEPTION 'validation_failed: provider, external_event_id, event_type, and payload are required'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.webhook_events (
    provider,
    external_event_id,
    event_type,
    payload
  ) VALUES (
    v_clean_provider,
    v_clean_event_id,
    v_clean_event_type,
    p_payload
  )
  ON CONFLICT (provider, external_event_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NOT NULL THEN
    event_row_id      := v_inserted_id;
    is_new            := true;
    already_processed := false;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT *
    INTO v_existing
    FROM public.webhook_events we
   WHERE we.provider = v_clean_provider
     AND we.external_event_id = v_clean_event_id;

  event_row_id      := v_existing.id;
  is_new            := false;
  already_processed := (v_existing.processed_at IS NOT NULL);
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.record_webhook_event(text, text, text, jsonb) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.record_webhook_event(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_webhook_event(text, text, text, jsonb) TO giggs_app;


-- -------------------- public.mark_webhook_event_processed --------------------
CREATE OR REPLACE FUNCTION public.mark_webhook_event_processed(
  p_event_id uuid
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_processed_at timestamptz;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  UPDATE public.webhook_events
     SET processed_at = COALESCE(processed_at, now())
   WHERE id = p_event_id
   RETURNING processed_at INTO v_processed_at;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook event not found: %', p_event_id USING ERRCODE = 'P0001';
  END IF;

  RETURN v_processed_at;
END;
$$;

ALTER FUNCTION public.mark_webhook_event_processed(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.mark_webhook_event_processed(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_webhook_event_processed(uuid) TO giggs_app;


-- -------------------- public.apply_payment_success --------------------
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
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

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

  -- Step 1 (Guardrail 2): Locate payment_id + job_id without locking payments first.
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

  -- Step 2 (Guardrail 2): Lock public.jobs BEFORE public.payments / holds / payouts.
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

  -- Q5 Idempotency: Duplicate capture across distinct webhook event IDs returns clean no-op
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

  -- Q4: Enqueue deterministic payouts using MONEY_FLOW.md idempotency keys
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
        'warranty_hours', p_warranty_hours
      )
    );

  outcome    := 'applied';
  payment_id := v_payment.id;
  job_id     := v_job.id;
  job_status := v_job.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.apply_payment_success(uuid, text, int, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.apply_payment_success(uuid, text, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_payment_success(uuid, text, int, text) TO giggs_app;


-- -------------------- public.apply_payment_failure --------------------
CREATE OR REPLACE FUNCTION public.apply_payment_failure(
  p_payment_id       uuid,
  p_gateway_txn_id   text DEFAULT NULL,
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
  v_clean_txn_id        text;
  v_clean_order_id      text;
  v_resolved_payment_id uuid;
  v_resolved_job_id     uuid;
  v_job                 public.jobs%ROWTYPE;
  v_payment             public.payments%ROWTYPE;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  v_clean_txn_id   := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_txn_id, '')), '');
  v_clean_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_gateway_order_id, '')), '');

  IF p_payment_id IS NULL AND v_clean_order_id IS NULL THEN
    RAISE EXCEPTION 'validation_failed: payment_id or gateway_order_id is required'
      USING ERRCODE = 'P0001';
  END IF;

  -- Step 1 (Guardrail 2): Locate payment_id + job_id without locking payments first.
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

  -- Step 2 (Guardrail 2): Lock public.jobs BEFORE public.payments.
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_resolved_job_id
   FOR UPDATE;

  SELECT * INTO v_payment
    FROM public.payments p
   WHERE p.id = v_resolved_payment_id
   FOR UPDATE;

  IF v_payment.status = 'paid'::public.payment_status
     OR v_job.status IN (
       'paid_initial'::public.job_status,
       'warranty_claim_under_review'::public.job_status,
       'rework_in_progress'::public.job_status,
       'closed'::public.job_status
     ) THEN
    outcome    := 'already_paid';
    payment_id := v_payment.id;
    job_id     := v_job.id;
    job_status := v_job.status;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payment.status = 'failed'::public.payment_status
     AND v_job.status = 'payment_failed'::public.job_status THEN
    outcome    := 'already_failed';
    payment_id := v_payment.id;
    job_id     := v_job.id;
    job_status := v_job.status;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payment.status IS DISTINCT FROM 'pending'::public.payment_status THEN
    RAISE EXCEPTION 'conflict: payment % is not pending (status: %)',
      v_payment.id, v_payment.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'work_completed'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: expected work_completed before failure, got %',
      v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payments
     SET status           = 'failed'::public.payment_status,
         gateway_txn_id   = COALESCE(gateway_txn_id, v_clean_txn_id),
         gateway_order_id = COALESCE(gateway_order_id, v_clean_order_id)
   WHERE id = v_payment.id;

  SELECT *
    INTO v_job
    FROM public.transition_job(
      v_job.id,
      'payment_failed'::public.job_status,
      jsonb_build_object(
        'payment_id', v_payment.id,
        'gateway_txn_id', v_clean_txn_id
      )
    );

  outcome    := 'failed';
  payment_id := v_payment.id;
  job_id     := v_job.id;
  job_status := v_job.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.apply_payment_failure(uuid, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.apply_payment_failure(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_payment_failure(uuid, text, text) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.apply_payment_failure(uuid, text, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.apply_payment_failure(uuid, text, text);

REVOKE ALL ON FUNCTION public.apply_payment_success(uuid, text, int, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.apply_payment_success(uuid, text, int, text);

REVOKE ALL ON FUNCTION public.mark_webhook_event_processed(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.mark_webhook_event_processed(uuid);

REVOKE ALL ON FUNCTION public.record_webhook_event(text, text, text, jsonb) FROM giggs_app;
DROP FUNCTION IF EXISTS public.record_webhook_event(text, text, text, jsonb);

REVOKE ALL ON FUNCTION public.set_payment_gateway_order_id(uuid, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.set_payment_gateway_order_id(uuid, text);

REVOKE ALL ON FUNCTION public.create_payment_attempt(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.create_payment_attempt(uuid);

ALTER TABLE public.payments
  DROP COLUMN IF EXISTS gateway_order_id;
