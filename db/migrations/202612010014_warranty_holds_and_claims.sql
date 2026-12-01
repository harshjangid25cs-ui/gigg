-- migrate:up

-- ==================== T14: WARRANTY HOLDS & CLAIMS ====================
-- 1. Extend public.transition_job() so transitions into 'closed' set channel_closed_at.
-- 2. Add public.file_warranty_claim(job_id, reason, claim_photo_path) for customers within release_at.
-- 3. Add public.release_warranty_hold(job_id DEFAULT NULL) for single-job or tick batch hold release.
-- Security & Concurrency:
--   - SECURITY DEFINER, SET search_path = public, pg_temp, owned by giggs_owner.
--   - REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO giggs_app.
--   - Deadlock-free lock order: always lock public.jobs FOR UPDATE (or FOR UPDATE SKIP LOCKED
--     in batch sweep) BEFORE locking/reading/updating public.warranty_holds, warranty_claims, or payouts.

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

    -- Transition 9: assigned → arrived_on_site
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

    -- Transition 22: work_completed → paid_initial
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

    -- Transition 27: paid_initial → closed  (system only; closes job channel)
    WHEN v_job.status = 'paid_initial' AND p_to = 'closed' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'rework_in_progress' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    -- Transition 29: warranty_claim_under_review → closed  (ops only; closes job channel)
    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;
      v_new_channel_closed_at := COALESCE(v_job.channel_closed_at, now());

    -- Transition 30: rework_in_progress → closed  (ops only; closes job channel)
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

    -- Transition 32: disputed → closed  (ops only; closes job channel)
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


-- -------------------- public.file_warranty_claim --------------------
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

  -- Guardrail 1: Lock public.jobs FIRST before locking warranty_holds / inserting warranty_claims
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


-- -------------------- public.release_warranty_hold --------------------
CREATE OR REPLACE FUNCTION public.release_warranty_hold(
  p_job_id uuid DEFAULT NULL
)
RETURNS TABLE (
  released_count   int,
  released_job_ids uuid[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_candidate_ids  uuid[] := ARRAY[]::uuid[];
  v_released_ids   uuid[] := ARRAY[]::uuid[];
  v_target_job_id  uuid;
  v_job            public.jobs%ROWTYPE;
  v_hold           public.warranty_holds%ROWTYPE;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  IF p_job_id IS NOT NULL THEN
    v_candidate_ids := ARRAY[p_job_id];
  ELSE
    SELECT COALESCE(array_agg(cand.job_id), ARRAY[]::uuid[])
      INTO v_candidate_ids
      FROM (
        SELECT wh.job_id
          FROM public.warranty_holds wh
          JOIN public.jobs j ON j.id = wh.job_id
         WHERE wh.status = 'held'::public.hold_status
           AND wh.release_at <= now()
           AND j.status = 'paid_initial'::public.job_status
           AND NOT EXISTS (
             SELECT 1 FROM public.warranty_claims wc WHERE wc.job_id = wh.job_id
           )
         ORDER BY wh.release_at ASC, wh.job_id ASC
         LIMIT 100
      ) cand;
  END IF;

  FOREACH v_target_job_id IN ARRAY v_candidate_ids LOOP
    -- Guardrail 1: Lock public.jobs FIRST; use SKIP LOCKED in batch sweep, blocking FOR UPDATE for explicit single job.
    IF p_job_id IS NOT NULL THEN
      SELECT * INTO v_job
        FROM public.jobs j
       WHERE j.id = v_target_job_id
       FOR UPDATE;
    ELSE
      SELECT * INTO v_job
        FROM public.jobs j
       WHERE j.id = v_target_job_id
       FOR UPDATE OF j SKIP LOCKED;
    END IF;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    SELECT * INTO v_hold
      FROM public.warranty_holds wh
     WHERE wh.job_id = v_job.id
     FOR UPDATE;

    -- 4-part eligibility check under lock
    IF v_job.status = 'paid_initial'::public.job_status
       AND v_job.worker_id IS NOT NULL
       AND FOUND
       AND v_hold.status = 'held'::public.hold_status
       AND v_hold.release_at <= now()
       AND NOT EXISTS (
         SELECT 1 FROM public.warranty_claims wc WHERE wc.job_id = v_job.id
       ) THEN

      UPDATE public.warranty_holds
         SET status     = 'released_to_worker'::public.hold_status,
             settled_at = now()
       WHERE job_id = v_job.id;

      IF v_hold.amount > 0 THEN
        PERFORM *
          FROM public.enqueue_payout(
            v_job.id,
            'warranty_hold_release'::public.payout_type,
            v_job.worker_id,
            v_hold.amount,
            v_hold.payment_id,
            NULL::uuid
          );
      END IF;

      PERFORM *
        FROM public.transition_job(
          v_job.id,
          'closed'::public.job_status,
          jsonb_build_object(
            'reason', 'warranty_window_elapsed',
            'payment_id', v_hold.payment_id
          )
        );

      v_released_ids := array_append(v_released_ids, v_job.id);
    END IF;
  END LOOP;

  released_count   := COALESCE(array_length(v_released_ids, 1), 0);
  released_job_ids := v_released_ids;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.release_warranty_hold(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.release_warranty_hold(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_warranty_hold(uuid) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.release_warranty_hold(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.release_warranty_hold(uuid);

REVOKE ALL ON FUNCTION public.file_warranty_claim(uuid, text, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.file_warranty_claim(uuid, text, text);
