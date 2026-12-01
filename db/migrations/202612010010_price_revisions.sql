-- migrate:up

-- ==================== T10: PRICE REVISIONS FLOW ====================
-- 1. Enforce at most one 'pending' price_revisions row per job at the DB index layer.
-- 2. Add public.propose_price_revision(job_id, proposed_amount, reason, photo_path).
-- 3. Add public.respond_to_price_revision(revision_id, decision).
-- Security:
--   - SECURITY DEFINER, SET search_path = public, pg_temp, owned by giggs_owner.
--   - REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO giggs_app.
--   - Guardrail 1: Both functions acquire FOR UPDATE on public.jobs BEFORE locking
--     or writing public.price_revisions to maintain strict deadlock-free lock order.

CREATE UNIQUE INDEX IF NOT EXISTS idx_price_revisions_one_pending_per_job
  ON public.price_revisions (job_id)
  WHERE status = 'pending'::public.revision_status;


-- -------------------- public.propose_price_revision --------------------
CREATE OR REPLACE FUNCTION public.propose_price_revision(
  p_job_id          uuid,
  p_proposed_amount numeric(10,2),
  p_reason          text,
  p_photo_path      text DEFAULT NULL
)
RETURNS TABLE (
  revision_id uuid,
  job_status  public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id     uuid;
  v_role         text;
  v_job          public.jobs%ROWTYPE;
  v_clean_reason text;
  v_clean_photo  text;
  v_new_rev_id   uuid;
  v_updated_job  public.jobs%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
  END IF;

  -- Validate amount & reason
  IF p_proposed_amount IS NULL
     OR p_proposed_amount <= 0
     OR p_proposed_amount > 99999999.99
     OR round(p_proposed_amount, 2) <> p_proposed_amount THEN
    RAISE EXCEPTION 'validation_failed: proposed_amount must be greater than 0 with at most 2 decimal places'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_reason := NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), '');
  IF v_clean_reason IS NULL OR pg_catalog.char_length(v_clean_reason) > 500 THEN
    RAISE EXCEPTION 'validation_failed: reason is required (1..500 chars)'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_photo := NULLIF(pg_catalog.btrim(COALESCE(p_photo_path, '')), '');
  IF v_clean_photo IS NOT NULL THEN
    IF v_clean_photo !~ ('^jobs/' || p_job_id::text || '/revision_photo/[0-9a-f-]{36}\.(jpg|png|webp)$') THEN
      RAISE EXCEPTION 'validation_failed: photo_path must match jobs/{job_id}/revision_photo/{uuid}.{ext}'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- Guardrail 1: Lock jobs row BEFORE reading/inserting price_revisions
  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF v_job.worker_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
  END IF;

  IF v_job.status IS DISTINCT FROM 'in_progress'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: price revisions can only be proposed while in_progress (current: %)',
      v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.price_revisions pr
    WHERE pr.job_id = p_job_id
      AND pr.status = 'pending'::public.revision_status
  ) THEN
    RAISE EXCEPTION 'conflict: a pending price revision already exists for this job'
      USING ERRCODE = 'P0001';
  END IF;

  -- Insert pending revision FIRST so T04 transition_job Transition 17 guard passes atomically
  INSERT INTO public.price_revisions (
    job_id,
    proposed_by,
    proposed_amount,
    reason,
    photo_path,
    status
  )
  VALUES (
    p_job_id,
    v_actor_id,
    p_proposed_amount,
    v_clean_reason,
    v_clean_photo,
    'pending'::public.revision_status
  )
  RETURNING id INTO v_new_rev_id;

  SELECT *
  INTO v_updated_job
  FROM public.transition_job(
    p_job_id,
    'price_revision_pending'::public.job_status,
    jsonb_build_object(
      'via', 'propose_price_revision',
      'revision_id', v_new_rev_id,
      'proposed_amount', p_proposed_amount
    )
  );

  revision_id := v_new_rev_id;
  job_status  := v_updated_job.status;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.propose_price_revision(uuid, numeric, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.propose_price_revision(uuid, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.propose_price_revision(uuid, numeric, text, text) TO giggs_app;


-- -------------------- public.respond_to_price_revision --------------------
CREATE OR REPLACE FUNCTION public.respond_to_price_revision(
  p_revision_id uuid,
  p_decision    text
)
RETURNS TABLE (
  revision_id     uuid,
  status          public.job_status,
  revision_status public.revision_status,
  final_price     numeric(10,2)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_clean_decision text;
  v_job_id         uuid;
  v_job            public.jobs%ROWTYPE;
  v_rev            public.price_revisions%ROWTYPE;
  v_target_status  public.job_status;
  v_updated_job    public.jobs%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'customer' THEN
    RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
  END IF;

  v_clean_decision := lower(pg_catalog.btrim(COALESCE(p_decision, '')));
  IF v_clean_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'validation_failed: decision must be approve or reject'
      USING ERRCODE = 'P0001';
  END IF;

  -- Resolve job_id without locking price_revisions first, then lock jobs BEFORE price_revisions (Guardrail 1)
  SELECT pr.job_id
  INTO v_job_id
  FROM public.price_revisions pr
  WHERE pr.id = p_revision_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found: revision not found' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_job FROM public.jobs WHERE id = v_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found: job not found' USING ERRCODE = 'P0001';
  END IF;

  IF v_job.customer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_rev FROM public.price_revisions WHERE id = p_revision_id FOR UPDATE;
  IF v_rev.status IS DISTINCT FROM 'pending'::public.revision_status THEN
    RAISE EXCEPTION 'already_responded: price revision has already been responded to'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'price_revision_pending'::public.job_status THEN
    RAISE EXCEPTION 'invalid_job_transition: job is not awaiting price revision response (current: %)',
      v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  v_target_status := CASE
    WHEN v_clean_decision = 'approve' THEN 'in_progress'::public.job_status
    ELSE 'work_completed'::public.job_status
  END;

  -- T04 transition_job sets jobs.final_price (proposed_amount on approve; service visit_fee on reject),
  -- completed_at on reject, updates price_revisions status/responded_by/responded_at, and logs job_events.
  SELECT *
  INTO v_updated_job
  FROM public.transition_job(
    v_job_id,
    v_target_status,
    jsonb_build_object(
      'via', 'respond_to_price_revision',
      'revision_id', p_revision_id,
      'decision', v_clean_decision
    )
  );

  revision_id     := p_revision_id;
  status          := v_updated_job.status;
  revision_status := CASE
    WHEN v_clean_decision = 'approve' THEN 'approved'::public.revision_status
    ELSE 'rejected'::public.revision_status
  END;
  final_price     := v_updated_job.final_price;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.respond_to_price_revision(uuid, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.respond_to_price_revision(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.respond_to_price_revision(uuid, text) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.respond_to_price_revision(uuid, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.respond_to_price_revision(uuid, text);

REVOKE ALL ON FUNCTION public.propose_price_revision(uuid, numeric, text, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.propose_price_revision(uuid, numeric, text, text);

DROP INDEX IF EXISTS public.idx_price_revisions_one_pending_per_job;
