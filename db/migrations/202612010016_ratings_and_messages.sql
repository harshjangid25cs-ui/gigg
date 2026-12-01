-- migrate:up

-- ==================== T16: RATINGS, RATING TRIGGERS & IN-JOB MESSAGING ====================
-- 1. Update public.transition_job() so ALL terminal transitions
--    ('closed', 'expired', 'cancelled_by_customer', 'cancelled_by_worker')
--    stamp jobs.channel_closed_at = COALESCE(v_job.channel_closed_at, now()).
-- 2. Add public.update_worker_rating_on_insert() + trg_ratings_update_worker_profile
--    so worker_profiles.avg_rating and rating_count update atomically in the same txn.
-- 3. Add public.submit_rating(p_job_id, p_score, p_comment) for customer 1-5 ratings.
-- 4. Add composite cursor index idx_job_messages_job_created_id on (job_id, created_at, id),
--    content/attachment CHECK constraints on public.job_messages, rework-worker RLS policies,
--    and public.post_job_message(p_job_id, p_body, p_attachment_path).
-- Security:
--   - All SECURITY DEFINER functions use SET search_path = public, pg_temp,
--     are owned by giggs_owner, REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO giggs_app (for RPCs).
--   - Lock ordering: public.jobs FOR UPDATE -> public.worker_profiles FOR UPDATE (ratings);
--     public.jobs FOR SHARE (post_job_message).

-- -------------------- 1. transition_job() terminal channel closure --------------------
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


-- -------------------- 2. Rating Trigger on public.ratings --------------------
CREATE OR REPLACE FUNCTION public.update_worker_rating_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_worker_id    uuid;
  v_rating_count int;
  v_avg_rating   numeric(3,2);
BEGIN
  SELECT j.worker_id
    INTO v_worker_id
    FROM public.jobs j
   WHERE j.id = NEW.job_id;

  IF v_worker_id IS NULL THEN
    RAISE EXCEPTION 'rating_job_missing_worker: job % has no assigned worker', NEW.job_id
      USING ERRCODE = 'P0001';
  END IF;

  -- Serialize updates to the worker profile so concurrent ratings on different jobs
  -- never lose an update or drift from incremental rounding.
  PERFORM 1
    FROM public.worker_profiles wp
   WHERE wp.user_id = v_worker_id
   FOR UPDATE;

  SELECT
    COUNT(*)::int,
    COALESCE(ROUND(AVG(r.score)::numeric, 2), 0.00)
    INTO v_rating_count, v_avg_rating
    FROM public.ratings r
    JOIN public.jobs j ON j.id = r.job_id
   WHERE j.worker_id = v_worker_id;

  UPDATE public.worker_profiles
     SET avg_rating   = v_avg_rating,
         rating_count = v_rating_count
   WHERE user_id = v_worker_id;

  RETURN NULL;
END;
$$;

ALTER FUNCTION public.update_worker_rating_on_insert() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.update_worker_rating_on_insert() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_ratings_update_worker_profile ON public.ratings;
CREATE TRIGGER trg_ratings_update_worker_profile
  AFTER INSERT ON public.ratings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_worker_rating_on_insert();


-- -------------------- 3. public.submit_rating() --------------------
CREATE OR REPLACE FUNCTION public.submit_rating(
  p_job_id  uuid,
  p_score   int,
  p_comment text DEFAULT NULL
)
RETURNS public.ratings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id      uuid;
  v_role          text;
  v_clean_comment text;
  v_job           public.jobs%ROWTYPE;
  v_rating        public.ratings%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  IF p_score IS NULL OR p_score < 1 OR p_score > 5 THEN
    RAISE EXCEPTION 'validation_failed: score must be an integer between 1 and 5'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_comment := NULLIF(pg_catalog.btrim(COALESCE(p_comment, '')), '');
  IF v_clean_comment IS NOT NULL AND pg_catalog.char_length(v_clean_comment) > 1000 THEN
    RAISE EXCEPTION 'validation_failed: comment must not exceed 1000 characters'
      USING ERRCODE = 'P0001';
  END IF;

  -- Guardrail 1: Lock jobs row BEFORE duplicate/eligibility checks and insert.
  SELECT * INTO v_job
    FROM public.jobs
   WHERE id = p_job_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.customer_id <> v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

  IF v_job.worker_id IS NULL
     OR v_job.status NOT IN ('paid_initial'::public.job_status, 'closed'::public.job_status)
     OR NOT EXISTS (
       SELECT 1
         FROM public.payments p
        WHERE p.job_id = p_job_id
          AND p.status = 'paid'::public.payment_status
     ) THEN
    RAISE EXCEPTION 'job_not_payable_complete: ratings require paid_initial or paid closed status'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.ratings r
     WHERE r.job_id = p_job_id
  ) THEN
    RAISE EXCEPTION 'already_rated: this job has already been rated'
      USING ERRCODE = 'P0001';
  END IF;

  -- Lock worker_profiles row BEFORE insert (jobs -> worker_profiles order).
  PERFORM 1
    FROM public.worker_profiles wp
   WHERE wp.user_id = v_job.worker_id
   FOR UPDATE;

  INSERT INTO public.ratings (job_id, score, comment)
  VALUES (p_job_id, p_score, v_clean_comment)
  RETURNING * INTO v_rating;

  RETURN v_rating;
END;
$$;

ALTER FUNCTION public.submit_rating(uuid, int, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.submit_rating(uuid, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_rating(uuid, int, text) TO giggs_app;


-- -------------------- 4. Messaging Index, Constraints, RLS & post_job_message() --------------------
CREATE INDEX IF NOT EXISTS idx_job_messages_job_created_id
  ON public.job_messages (job_id, created_at, id);

ALTER TABLE public.job_messages
  DROP CONSTRAINT IF EXISTS chk_job_messages_non_empty;
ALTER TABLE public.job_messages
  ADD CONSTRAINT chk_job_messages_non_empty
  CHECK (NULLIF(pg_catalog.btrim(body), '') IS NOT NULL OR attachment_path IS NOT NULL);

ALTER TABLE public.job_messages
  DROP CONSTRAINT IF EXISTS chk_job_messages_attachment_key;
ALTER TABLE public.job_messages
  ADD CONSTRAINT chk_job_messages_attachment_key
  CHECK (
    attachment_path IS NULL
    OR attachment_path ~ ('^jobs/' || job_id::text || '/message_attachment/[0-9a-f-]{36}\.(jpg|png|webp)$')
  );

-- Extend SELECT & INSERT RLS policies on job_messages so approved/assigned rework workers
-- participate cleanly without widening direct public.jobs table visibility.
DROP POLICY IF EXISTS job_messages_select_party ON public.job_messages;
CREATE POLICY job_messages_select_party
  ON public.job_messages FOR SELECT TO giggs_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = job_messages.job_id
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
    OR (
      (select public.app_role()) = 'worker'
      AND EXISTS (
        SELECT 1
        FROM public.warranty_claims wc
        WHERE wc.job_id = job_messages.job_id
          AND wc.rework_worker_id = (select public.app_user_id())
      )
    )
  );

DROP POLICY IF EXISTS job_messages_insert_party_open ON public.job_messages;
CREATE POLICY job_messages_insert_party_open
  ON public.job_messages FOR INSERT TO giggs_app
  WITH CHECK (
    sender_id = (select public.app_user_id())
    AND (
      EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE j.id = job_messages.job_id
          AND j.channel_closed_at IS NULL
          AND (
            ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
            OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
          )
      )
      OR (
        (select public.app_role()) = 'worker'
        AND EXISTS (
          SELECT 1
          FROM public.warranty_claims wc
          WHERE wc.job_id = job_messages.job_id
            AND wc.rework_worker_id = (select public.app_user_id())
            AND wc.status = 'approved'::public.claim_status
        )
      )
    )
  );

CREATE OR REPLACE FUNCTION public.post_job_message(
  p_job_id          uuid,
  p_body            text DEFAULT NULL,
  p_attachment_path text DEFAULT NULL
)
RETURNS public.job_messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_clean_body       text;
  v_clean_attachment text;
  v_job              public.jobs%ROWTYPE;
  v_is_rework_worker boolean := false;
  v_msg              public.job_messages%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role NOT IN ('customer', 'worker') THEN
    RAISE EXCEPTION 'forbidden: customer or worker role required' USING ERRCODE = '42501';
  END IF;

  -- Guardrail 2: Lock job FOR SHARE to serialize against concurrent channel closure.
  SELECT * INTO v_job
    FROM public.jobs
   WHERE id = p_job_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_role = 'worker' AND v_job.worker_id IS DISTINCT FROM v_actor_id THEN
    SELECT EXISTS (
      SELECT 1
        FROM public.warranty_claims wc
       WHERE wc.job_id = p_job_id
         AND wc.rework_worker_id = v_actor_id
    ) INTO v_is_rework_worker;
  END IF;

  IF (v_role = 'customer' AND v_job.customer_id <> v_actor_id)
     OR (v_role = 'worker' AND v_job.worker_id IS DISTINCT FROM v_actor_id AND NOT v_is_rework_worker) THEN
    RAISE EXCEPTION 'forbidden: caller is not a party to this job' USING ERRCODE = '42501';
  END IF;

  IF v_job.channel_closed_at IS NOT NULL
     OR v_job.status IN (
       'closed'::public.job_status,
       'expired'::public.job_status,
       'cancelled_by_customer'::public.job_status,
       'cancelled_by_worker'::public.job_status
     ) THEN
    RAISE EXCEPTION 'channel_closed: message channel is closed for this job'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.worker_id IS NULL THEN
    RAISE EXCEPTION 'channel_not_ready: cannot send messages until a worker is assigned'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_is_rework_worker AND NOT EXISTS (
    SELECT 1
      FROM public.warranty_claims wc
     WHERE wc.job_id = p_job_id
       AND wc.rework_worker_id = v_actor_id
       AND wc.status = 'approved'::public.claim_status
  ) THEN
    RAISE EXCEPTION 'channel_closed: rework assignment is not active'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_body := NULLIF(pg_catalog.btrim(COALESCE(p_body, '')), '');
  IF v_clean_body IS NOT NULL AND pg_catalog.char_length(v_clean_body) > 2000 THEN
    RAISE EXCEPTION 'validation_failed: message body must not exceed 2000 characters'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_attachment := NULLIF(pg_catalog.btrim(COALESCE(p_attachment_path, '')), '');
  IF v_clean_attachment IS NOT NULL THEN
    IF v_clean_attachment !~ ('^jobs/' || p_job_id::text || '/message_attachment/[0-9a-f-]{36}\.(jpg|png|webp)$') THEN
      RAISE EXCEPTION 'validation_failed: attachment_key must match jobs/{job_id}/message_attachment/{uuid}.{ext}'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF v_clean_body IS NULL AND v_clean_attachment IS NULL THEN
    RAISE EXCEPTION 'message_empty: message body or attachment_key is required'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.job_messages (job_id, sender_id, body, attachment_path)
  VALUES (p_job_id, v_actor_id, v_clean_body, v_clean_attachment)
  RETURNING * INTO v_msg;

  RETURN v_msg;
END;
$$;

ALTER FUNCTION public.post_job_message(uuid, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.post_job_message(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.post_job_message(uuid, text, text) TO giggs_app;


-- migrate:down

DROP FUNCTION IF EXISTS public.post_job_message(uuid, text, text);

DROP POLICY IF EXISTS job_messages_insert_party_open ON public.job_messages;
CREATE POLICY job_messages_insert_party_open
  ON public.job_messages FOR INSERT TO giggs_app
  WITH CHECK (
    sender_id = (select public.app_user_id())
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = job_messages.job_id
        AND j.channel_closed_at IS NULL
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
  );

DROP POLICY IF EXISTS job_messages_select_party ON public.job_messages;
CREATE POLICY job_messages_select_party
  ON public.job_messages FOR SELECT TO giggs_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = job_messages.job_id
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
  );

ALTER TABLE public.job_messages DROP CONSTRAINT IF EXISTS chk_job_messages_attachment_key;
ALTER TABLE public.job_messages DROP CONSTRAINT IF EXISTS chk_job_messages_non_empty;
DROP INDEX IF EXISTS public.idx_job_messages_job_created_id;

DROP FUNCTION IF EXISTS public.submit_rating(uuid, int, text);
DROP TRIGGER IF EXISTS trg_ratings_update_worker_profile ON public.ratings;
DROP FUNCTION IF EXISTS public.update_worker_rating_on_insert();
