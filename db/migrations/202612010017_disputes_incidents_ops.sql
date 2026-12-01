-- migrate:up

-- ==================== T17: DISPUTES, INCIDENTS (SOS/REPORT) & OPS CONSOLE ====================
-- 1. Extend disputes SELECT/INSERT RLS policies so approved rework workers participate cleanly.
-- 2. Add SECURITY DEFINER functions (SET search_path = public, pg_temp, owned by giggs_owner,
--    REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO giggs_app):
--      - public.decide_warranty_claim(p_claim_id, p_decision)
--      - public.assign_warranty_rework(p_claim_id, p_worker_id)
--      - public.complete_warranty_rework(p_claim_id, p_rework_cost DEFAULT NULL)   [D-09 / O-07 resolved]
--      - public.open_job_dispute(p_job_id, p_reason, p_evidence_paths DEFAULT NULL)
--      - public.resolve_dispute(p_dispute_id, p_resolution, p_refund_amount DEFAULT NULL, p_forfeit_hold DEFAULT false)
--      - public.file_incident(p_incident_type, p_job_id, p_description, p_lng, p_lat)
--      - public.update_incident_status(p_incident_id, p_status)
-- Lock Ordering Invariant:
--   Always acquire FOR UPDATE on public.jobs BEFORE locking warranty_claims, warranty_holds,
--   disputes, payments, payouts, or refunds.

-- -------------------- 1. Extend disputes RLS for rework workers --------------------
DROP POLICY IF EXISTS disputes_select_party ON public.disputes;
CREATE POLICY disputes_select_party
  ON public.disputes FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker')
    AND (
      opened_by = (select public.app_user_id())
      OR EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE j.id = disputes.job_id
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
          WHERE wc.job_id = disputes.job_id
            AND wc.rework_worker_id = (select public.app_user_id())
        )
      )
    )
  );

DROP POLICY IF EXISTS disputes_insert_party ON public.disputes;
CREATE POLICY disputes_insert_party
  ON public.disputes FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) IN ('customer', 'worker')
    AND opened_by = (select public.app_user_id())
    AND status = 'open'::public.dispute_status
    AND resolved_by IS NULL
    AND resolved_at IS NULL
    AND resolution IS NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE j.id = disputes.job_id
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
          WHERE wc.job_id = disputes.job_id
            AND wc.rework_worker_id = (select public.app_user_id())
            AND wc.status = 'approved'::public.claim_status
        )
      )
    )
  );


-- -------------------- 2. public.decide_warranty_claim() --------------------
CREATE OR REPLACE FUNCTION public.decide_warranty_claim(
  p_claim_id uuid,
  p_decision text
)
RETURNS TABLE (
  claim_id   uuid,
  status     public.claim_status,
  job_status public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id   uuid;
  v_role       text;
  v_job_id     uuid;
  v_job        public.jobs%ROWTYPE;
  v_claim      public.warranty_claims%ROWTYPE;
  v_hold       public.warranty_holds%ROWTYPE;
  v_new_claim  public.claim_status;
  v_new_job_st public.job_status;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'validation_failed: decision must be approve or reject'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT wc.job_id
    INTO v_job_id
    FROM public.warranty_claims wc
   WHERE wc.id = p_claim_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim not found: %', p_claim_id USING ERRCODE = 'P0001';
  END IF;

  -- Guardrail 1: Always lock jobs BEFORE warranty_claims / warranty_holds / payouts.
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_job_id
   FOR UPDATE;

  SELECT * INTO v_claim
    FROM public.warranty_claims wc
   WHERE wc.id = p_claim_id
   FOR UPDATE;

  IF v_claim.status IS DISTINCT FROM 'under_review'::public.claim_status THEN
    RAISE EXCEPTION 'already_decided: claim % has already been decided (%)',
      p_claim_id, v_claim.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'warranty_claim_under_review'::public.job_status THEN
    RAISE EXCEPTION 'conflict: job % is in status %, expected warranty_claim_under_review',
      v_job_id, v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_hold
    FROM public.warranty_holds wh
   WHERE wh.job_id = v_job_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'conflict: warranty hold missing for job %', v_job_id
      USING ERRCODE = 'P0001';
  END IF;

  IF p_decision = 'approve' THEN
    UPDATE public.warranty_claims wc
       SET status      = 'approved'::public.claim_status,
           reviewed_by = v_actor_id
     WHERE wc.id = p_claim_id;

    v_new_claim  := 'approved'::public.claim_status;
    v_new_job_st := v_job.status;
  ELSE
    IF v_hold.status IS DISTINCT FROM 'held'::public.hold_status THEN
      RAISE EXCEPTION 'conflict: warranty hold status is % (expected held)', v_hold.status
        USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.warranty_holds wh
       SET status     = 'released_to_worker'::public.hold_status,
           settled_at = now()
     WHERE wh.job_id = v_job_id;

    IF v_hold.amount > 0 AND v_job.worker_id IS NOT NULL THEN
      PERFORM *
        FROM public.enqueue_payout(
          v_job_id,
          'warranty_hold_release'::public.payout_type,
          v_job.worker_id,
          v_hold.amount,
          v_hold.payment_id,
          NULL::uuid
        );
    END IF;

    UPDATE public.warranty_claims wc
       SET status      = 'rejected'::public.claim_status,
           reviewed_by = v_actor_id,
           resolved_at = now()
     WHERE wc.id = p_claim_id;

    SELECT j.status
      INTO v_new_job_st
      FROM public.transition_job(
        v_job_id,
        'closed'::public.job_status,
        jsonb_build_object(
          'action', 'claim_rejected',
          'claim_id', p_claim_id,
          'reviewed_by', v_actor_id,
          'payment_id', v_hold.payment_id
        )
      ) j;

    v_new_claim := 'rejected'::public.claim_status;
  END IF;

  claim_id   := p_claim_id;
  status     := v_new_claim;
  job_status := v_new_job_st;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.decide_warranty_claim(uuid, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.decide_warranty_claim(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.decide_warranty_claim(uuid, text) TO giggs_app;


-- -------------------- 3. public.assign_warranty_rework() --------------------
CREATE OR REPLACE FUNCTION public.assign_warranty_rework(
  p_claim_id  uuid,
  p_worker_id uuid
)
RETURNS TABLE (
  claim_id         uuid,
  status           public.claim_status,
  rework_worker_id uuid,
  job_status       public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id   uuid;
  v_role       text;
  v_job_id     uuid;
  v_job        public.jobs%ROWTYPE;
  v_claim      public.warranty_claims%ROWTYPE;
  v_hold       public.warranty_holds%ROWTYPE;
  v_skill_id   uuid;
  v_req_level  public.skill_level;
  v_wp_kyc     public.kyc_status;
  v_ws_level   public.skill_level;
  v_new_job_st public.job_status;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT wc.job_id
    INTO v_job_id
    FROM public.warranty_claims wc
   WHERE wc.id = p_claim_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim not found: %', p_claim_id USING ERRCODE = 'P0001';
  END IF;

  -- Lock order: jobs -> warranty_claims -> warranty_holds
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_job_id
   FOR UPDATE;

  SELECT * INTO v_claim
    FROM public.warranty_claims wc
   WHERE wc.id = p_claim_id
   FOR UPDATE;

  IF v_claim.status IS DISTINCT FROM 'approved'::public.claim_status THEN
    RAISE EXCEPTION 'conflict: claim % must be approved before assigning rework (current: %)',
      p_claim_id, v_claim.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_claim.rework_worker_id IS NOT NULL THEN
    RAISE EXCEPTION 'already_decided: rework worker is already assigned to claim %',
      p_claim_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'warranty_claim_under_review'::public.job_status THEN
    RAISE EXCEPTION 'conflict: job % must be in warranty_claim_under_review (current: %)',
      v_job_id, v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_hold
    FROM public.warranty_holds wh
   WHERE wh.job_id = v_job_id
   FOR UPDATE;

  IF NOT FOUND OR v_hold.status IS DISTINCT FROM 'held'::public.hold_status THEN
    RAISE EXCEPTION 'conflict: warranty hold must be held before assigning rework'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT s.skill_id, s.required_level
    INTO v_skill_id, v_req_level
    FROM public.services s
   WHERE s.id = v_job.service_id;

  SELECT wp.kyc_status, ws.skill_level
    INTO v_wp_kyc, v_ws_level
    FROM public.worker_profiles wp
    LEFT JOIN public.worker_skills ws
      ON ws.worker_id = wp.user_id
     AND ws.skill_id = v_skill_id
   WHERE wp.user_id = p_worker_id;

  IF NOT FOUND
     OR v_wp_kyc IS DISTINCT FROM 'verified'::public.kyc_status
     OR v_ws_level IS NULL
     OR v_ws_level < v_req_level THEN
    RAISE EXCEPTION 'worker_not_eligible: worker % must be KYC verified with matching skill >= %',
      p_worker_id, v_req_level
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.warranty_holds wh
     SET status     = 'forfeited_for_rework'::public.hold_status,
         settled_at = now()
   WHERE wh.job_id = v_job_id;

  UPDATE public.warranty_claims wc
     SET rework_worker_id = p_worker_id
   WHERE wc.id = p_claim_id;

  SELECT j.status
    INTO v_new_job_st
    FROM public.transition_job(
      v_job_id,
      'rework_in_progress'::public.job_status,
      jsonb_build_object(
        'action', 'rework_assigned',
        'claim_id', p_claim_id,
        'rework_worker_id', p_worker_id,
        'assigned_by', v_actor_id
      )
    ) j;

  claim_id         := p_claim_id;
  status           := 'approved'::public.claim_status;
  rework_worker_id := p_worker_id;
  job_status       := v_new_job_st;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.assign_warranty_rework(uuid, uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.assign_warranty_rework(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.assign_warranty_rework(uuid, uuid) TO giggs_app;


-- -------------------- 4. public.complete_warranty_rework() --------------------
CREATE OR REPLACE FUNCTION public.complete_warranty_rework(
  p_claim_id    uuid,
  p_rework_cost numeric(10,2) DEFAULT NULL
)
RETURNS TABLE (
  claim_id       uuid,
  status         public.claim_status,
  rework_cost    numeric(10,2),
  platform_topup numeric(10,2),
  payout_id      uuid,
  payout_key     varchar,
  job_status     public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id       uuid;
  v_role           text;
  v_job_id         uuid;
  v_job            public.jobs%ROWTYPE;
  v_claim          public.warranty_claims%ROWTYPE;
  v_hold           public.warranty_holds%ROWTYPE;
  v_effective_cost numeric(10,2);
  v_topup          numeric(10,2);
  v_payout_id      uuid;
  v_payout_key     varchar;
  v_new_job_st     public.job_status;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT wc.job_id
    INTO v_job_id
    FROM public.warranty_claims wc
   WHERE wc.id = p_claim_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim not found: %', p_claim_id USING ERRCODE = 'P0001';
  END IF;

  -- Lock order: jobs -> warranty_claims -> warranty_holds
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_job_id
   FOR UPDATE;

  SELECT * INTO v_claim
    FROM public.warranty_claims wc
   WHERE wc.id = p_claim_id
   FOR UPDATE;

  IF v_claim.status IN ('resolved'::public.claim_status, 'rejected'::public.claim_status) THEN
    RAISE EXCEPTION 'already_resolved: claim % is already %', p_claim_id, v_claim.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_claim.status IS DISTINCT FROM 'approved'::public.claim_status
     OR v_claim.rework_worker_id IS NULL THEN
    RAISE EXCEPTION 'conflict: claim % does not have an assigned rework worker', p_claim_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'rework_in_progress'::public.job_status THEN
    RAISE EXCEPTION 'conflict: job % must be in rework_in_progress (current: %)',
      v_job_id, v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_hold
    FROM public.warranty_holds wh
   WHERE wh.job_id = v_job_id
   FOR UPDATE;

  IF NOT FOUND OR v_hold.status IS DISTINCT FROM 'forfeited_for_rework'::public.hold_status THEN
    RAISE EXCEPTION 'conflict: warranty hold must be forfeited_for_rework before completing rework'
      USING ERRCODE = 'P0001';
  END IF;

  v_effective_cost := COALESCE(p_rework_cost, v_hold.amount);
  IF v_effective_cost IS NULL
     OR v_effective_cost <= 0
     OR v_effective_cost > 99999999.99
     OR pg_catalog.round(v_effective_cost, 2) <> v_effective_cost THEN
    RAISE EXCEPTION 'invalid_rework_cost: rework_cost must be positive with at most 2 decimals'
      USING ERRCODE = 'P0001';
  END IF;

  -- D-09 (O-07 resolved): Any unused hold remainder when rework_cost < hold.amount stays retained
  -- on the platform (platform_topup = 0.00, no secondary worker payout).
  v_topup := GREATEST(v_effective_cost - v_hold.amount, 0.00);

  SELECT ep.payout_id, ep.idempotency_key
    INTO v_payout_id, v_payout_key
    FROM public.enqueue_payout(
      v_job_id,
      'rework_worker'::public.payout_type,
      v_claim.rework_worker_id,
      v_effective_cost,
      NULL::uuid,
      p_claim_id
    ) ep;

  UPDATE public.warranty_claims wc
     SET status         = 'resolved'::public.claim_status,
         rework_cost    = v_effective_cost,
         platform_topup = v_topup,
         resolved_at    = now()
   WHERE wc.id = p_claim_id;

  SELECT j.status
    INTO v_new_job_st
    FROM public.transition_job(
      v_job_id,
      'closed'::public.job_status,
      jsonb_build_object(
        'action', 'rework_completed',
        'claim_id', p_claim_id,
        'rework_worker_id', v_claim.rework_worker_id,
        'rework_cost', v_effective_cost,
        'hold_amount', v_hold.amount,
        'platform_topup', v_topup,
        'payout_id', v_payout_id,
        'resolved_by', v_actor_id
      )
    ) j;

  claim_id       := p_claim_id;
  status         := 'resolved'::public.claim_status;
  rework_cost    := v_effective_cost;
  platform_topup := v_topup;
  payout_id      := v_payout_id;
  payout_key     := v_payout_key;
  job_status     := v_new_job_st;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.complete_warranty_rework(uuid, numeric) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.complete_warranty_rework(uuid, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.complete_warranty_rework(uuid, numeric) TO giggs_app;


-- -------------------- 5. public.open_job_dispute() --------------------
CREATE OR REPLACE FUNCTION public.open_job_dispute(
  p_job_id         uuid,
  p_reason         text,
  p_evidence_paths jsonb DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_clean_reason     text;
  v_job              public.jobs%ROWTYPE;
  v_is_rework_worker boolean := false;
  v_elem             text;
  v_dispute_id       uuid;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role NOT IN ('customer', 'worker', 'super_admin') THEN
    RAISE EXCEPTION 'forbidden: customer, worker, or super_admin role required'
      USING ERRCODE = '42501';
  END IF;

  v_clean_reason := NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), '');
  IF v_clean_reason IS NULL OR pg_catalog.char_length(v_clean_reason) > 1000 THEN
    RAISE EXCEPTION 'validation_failed: reason is required (1..1000 chars)'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_evidence_paths IS NOT NULL THEN
    IF jsonb_typeof(p_evidence_paths) <> 'array'
       OR jsonb_array_length(p_evidence_paths) > 5 THEN
      RAISE EXCEPTION 'validation_failed: evidence_paths must be an array of at most 5 keys'
        USING ERRCODE = 'P0001';
    END IF;

    FOR v_elem IN
      SELECT value #>> '{}' FROM jsonb_array_elements(p_evidence_paths)
    LOOP
      IF v_elem IS NULL
         OR v_elem !~ ('^jobs/' || p_job_id::text || '/dispute_evidence/[0-9a-f-]{36}\.(jpg|png|webp)$') THEN
        RAISE EXCEPTION 'validation_failed: evidence key must match jobs/{job_id}/dispute_evidence/{uuid}.{ext}'
          USING ERRCODE = 'P0001';
      END IF;
    END LOOP;
  END IF;

  -- Lock job BEFORE validation / insert
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = p_job_id
   FOR UPDATE;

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

  IF (v_role = 'customer' AND v_job.customer_id IS DISTINCT FROM v_actor_id)
     OR (v_role = 'worker' AND v_job.worker_id IS DISTINCT FROM v_actor_id AND NOT v_is_rework_worker) THEN
    RAISE EXCEPTION 'forbidden: caller is not a party to this job' USING ERRCODE = '42501';
  END IF;

  IF v_job.status = 'in_progress'::public.job_status AND v_role = 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: only customer or assigned worker can dispute in_progress job'
      USING ERRCODE = '42501';
  END IF;

  IF v_job.status = 'payment_failed'::public.job_status AND v_role = 'worker' THEN
    RAISE EXCEPTION 'forbidden: only customer or super_admin can dispute payment_failed job'
      USING ERRCODE = '42501';
  END IF;

  IF v_job.status NOT IN (
    'in_progress'::public.job_status,
    'payment_failed'::public.job_status,
    'rework_in_progress'::public.job_status
  ) THEN
    RAISE EXCEPTION 'invalid_job_transition: cannot open dispute from job status %', v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.disputes d
     WHERE d.job_id = p_job_id
       AND d.status IN ('open'::public.dispute_status, 'under_review'::public.dispute_status)
  ) THEN
    RAISE EXCEPTION 'conflict: an active dispute already exists for job %', p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.disputes (
    job_id,
    opened_by,
    reason,
    evidence_paths,
    status
  ) VALUES (
    p_job_id,
    v_actor_id,
    v_clean_reason,
    p_evidence_paths,
    'open'::public.dispute_status
  )
  RETURNING id INTO v_dispute_id;

  PERFORM *
    FROM public.transition_job(
      p_job_id,
      'disputed'::public.job_status,
      jsonb_build_object(
        'dispute_id', v_dispute_id,
        'opened_by', v_actor_id,
        'reason', v_clean_reason
      )
    );

  RETURN v_dispute_id;
END;
$$;

ALTER FUNCTION public.open_job_dispute(uuid, text, jsonb) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.open_job_dispute(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.open_job_dispute(uuid, text, jsonb) TO giggs_app;


-- -------------------- 6. public.resolve_dispute() --------------------
CREATE OR REPLACE FUNCTION public.resolve_dispute(
  p_dispute_id    uuid,
  p_resolution    text,
  p_refund_amount numeric(10,2) DEFAULT NULL,
  p_forfeit_hold  boolean DEFAULT false
)
RETURNS TABLE (
  dispute_id uuid,
  status     public.dispute_status,
  refund_id  uuid,
  job_status public.job_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_job_id           uuid;
  v_clean_resolution text;
  v_job              public.jobs%ROWTYPE;
  v_dispute          public.disputes%ROWTYPE;
  v_payment          public.payments%ROWTYPE;
  v_hold             public.warranty_holds%ROWTYPE;
  v_refund_id        uuid;
  v_refund_idem_key  varchar;
  v_new_job_st       public.job_status;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  v_clean_resolution := NULLIF(pg_catalog.btrim(COALESCE(p_resolution, '')), '');
  IF v_clean_resolution IS NULL OR pg_catalog.char_length(v_clean_resolution) > 1000 THEN
    RAISE EXCEPTION 'validation_failed: resolution is required (1..1000 chars)'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT d.job_id
    INTO v_job_id
    FROM public.disputes d
   WHERE d.id = p_dispute_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'dispute not found: %', p_dispute_id USING ERRCODE = 'P0001';
  END IF;

  -- Guardrail 1: Lock public.jobs BEFORE disputes / payments / warranty_holds / payouts / refunds.
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_job_id
   FOR UPDATE;

  SELECT * INTO v_dispute
    FROM public.disputes d
   WHERE d.id = p_dispute_id
   FOR UPDATE;

  IF v_dispute.status NOT IN ('open'::public.dispute_status, 'under_review'::public.dispute_status) THEN
    RAISE EXCEPTION 'already_resolved: dispute % is already %',
      p_dispute_id, v_dispute.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_job.status IS DISTINCT FROM 'disputed'::public.job_status THEN
    RAISE EXCEPTION 'conflict: job % must be disputed to resolve (current: %)',
      v_job_id, v_job.status
      USING ERRCODE = 'P0001';
  END IF;

  IF p_refund_amount IS NOT NULL THEN
    IF p_refund_amount <= 0
       OR p_refund_amount > 99999999.99
       OR pg_catalog.round(p_refund_amount, 2) <> p_refund_amount THEN
      RAISE EXCEPTION 'invalid_refund_amount: refund_amount must be positive with at most 2 decimals'
        USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_payment
      FROM public.payments p
     WHERE p.job_id = v_job_id
       AND p.status = 'paid'::public.payment_status
     ORDER BY p.attempt_number DESC
     LIMIT 1
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'refund_not_allowed: no paid payment exists for job %', v_job_id
        USING ERRCODE = 'P0001';
    END IF;

    IF p_refund_amount > v_payment.total_amount THEN
      RAISE EXCEPTION 'refund_not_allowed: refund_amount % exceeds paid total %',
        p_refund_amount, v_payment.total_amount
        USING ERRCODE = 'P0001';
    END IF;

    v_refund_idem_key := (v_payment.id::text || ':refund')::varchar;

    INSERT INTO public.refunds (
      payment_id,
      job_id,
      amount,
      reason,
      idempotency_key,
      status
    ) VALUES (
      v_payment.id,
      v_job_id,
      p_refund_amount,
      v_clean_resolution,
      v_refund_idem_key,
      'queued'::public.refund_status
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_refund_id;

    IF v_refund_id IS NULL THEN
      SELECT r.id
        INTO v_refund_id
        FROM public.refunds r
       WHERE r.idempotency_key = v_refund_idem_key;
    END IF;
  END IF;

  -- Guardrail 1: Settle any remaining 'held' warranty_holds row so closed jobs never keep orphaned holds.
  SELECT * INTO v_hold
    FROM public.warranty_holds wh
   WHERE wh.job_id = v_job_id
   FOR UPDATE;

  IF FOUND AND v_hold.status = 'held'::public.hold_status THEN
    IF p_refund_amount IS NOT NULL OR COALESCE(p_forfeit_hold, false) THEN
      UPDATE public.warranty_holds wh
         SET status     = 'forfeited_for_rework'::public.hold_status,
             settled_at = now()
       WHERE wh.job_id = v_job_id;
    ELSE
      UPDATE public.warranty_holds wh
         SET status     = 'released_to_worker'::public.hold_status,
             settled_at = now()
       WHERE wh.job_id = v_job_id;

      IF v_hold.amount > 0 AND v_job.worker_id IS NOT NULL THEN
        PERFORM *
          FROM public.enqueue_payout(
            v_job_id,
            'warranty_hold_release'::public.payout_type,
            v_job.worker_id,
            v_hold.amount,
            v_hold.payment_id,
            NULL::uuid
          );
      END IF;
    END IF;
  END IF;

  -- Close any pending/approved claim tied to a disputed rework job.
  UPDATE public.warranty_claims wc
     SET status      = 'resolved'::public.claim_status,
         reviewed_by = COALESCE(wc.reviewed_by, v_actor_id),
         resolved_at = COALESCE(wc.resolved_at, now())
   WHERE wc.job_id = v_job_id
     AND wc.status IN ('under_review'::public.claim_status, 'approved'::public.claim_status);

  UPDATE public.disputes d
     SET status      = 'resolved'::public.dispute_status,
         resolved_by = v_actor_id,
         resolution  = v_clean_resolution,
         resolved_at = now()
   WHERE d.id = p_dispute_id;

  SELECT j.status
    INTO v_new_job_st
    FROM public.transition_job(
      v_job_id,
      'closed'::public.job_status,
      jsonb_build_object(
        'action', 'dispute_resolved',
        'dispute_id', p_dispute_id,
        'resolved_by', v_actor_id,
        'resolution', v_clean_resolution,
        'refund_id', v_refund_id,
        'refund_amount', p_refund_amount
      )
    ) j;

  dispute_id := p_dispute_id;
  status     := 'resolved'::public.dispute_status;
  refund_id  := v_refund_id;
  job_status := v_new_job_st;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.resolve_dispute(uuid, text, numeric, boolean) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.resolve_dispute(uuid, text, numeric, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_dispute(uuid, text, numeric, boolean) TO giggs_app;


-- -------------------- 7. public.file_incident() & update_incident_status() --------------------
CREATE OR REPLACE FUNCTION public.file_incident(
  p_incident_type public.incident_type,
  p_job_id        uuid DEFAULT NULL,
  p_description   text DEFAULT NULL,
  p_lng           double precision DEFAULT NULL,
  p_lat           double precision DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_clean_desc       text;
  v_job              public.jobs%ROWTYPE;
  v_is_rework_worker boolean := false;
  v_loc              public.geography;
  v_incident_id      uuid;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role NOT IN ('customer', 'worker', 'society_admin', 'super_admin') THEN
    RAISE EXCEPTION 'forbidden: authenticated application role required' USING ERRCODE = '42501';
  END IF;

  IF p_incident_type IS NULL THEN
    RAISE EXCEPTION 'validation_failed: incident_type is required' USING ERRCODE = 'P0001';
  END IF;

  v_clean_desc := NULLIF(pg_catalog.btrim(COALESCE(p_description, '')), '');
  IF v_clean_desc IS NOT NULL AND pg_catalog.char_length(v_clean_desc) > 2000 THEN
    RAISE EXCEPTION 'validation_failed: description must not exceed 2000 characters'
      USING ERRCODE = 'P0001';
  END IF;

  IF (p_lng IS NULL) <> (p_lat IS NULL) THEN
    RAISE EXCEPTION 'invalid_location: both lng and lat must be supplied together'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_lng IS NOT NULL AND NOT (
    p_lng >= -180 AND p_lng <= 180
    AND p_lat >= -90 AND p_lat <= 90
  ) THEN
    RAISE EXCEPTION 'invalid_location: coordinates out of valid WGS84 bounds'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_lng IS NOT NULL THEN
    v_loc := public.ST_SetSRID(public.ST_MakePoint(p_lng, p_lat), 4326)::public.geography;
  END IF;

  -- Guardrail 1: If job_id is given, verify caller is customer, assigned worker, rework worker, or super_admin.
  IF p_job_id IS NOT NULL THEN
    SELECT * INTO v_job
      FROM public.jobs j
     WHERE j.id = p_job_id;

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

    IF NOT (
      v_role = 'super_admin'
      OR (v_role = 'customer' AND v_job.customer_id = v_actor_id)
      OR (v_role = 'worker' AND (v_job.worker_id = v_actor_id OR v_is_rework_worker))
    ) THEN
      RAISE EXCEPTION 'forbidden: caller is not a party to this job' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.incidents (
    job_id,
    reporter_id,
    incident_type,
    description,
    location,
    status
  ) VALUES (
    p_job_id,
    v_actor_id,
    p_incident_type,
    v_clean_desc,
    v_loc,
    'open'::public.incident_status
  )
  RETURNING id INTO v_incident_id;

  RETURN v_incident_id;
END;
$$;

ALTER FUNCTION public.file_incident(public.incident_type, uuid, text, double precision, double precision) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.file_incident(public.incident_type, uuid, text, double precision, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.file_incident(public.incident_type, uuid, text, double precision, double precision) TO giggs_app;


CREATE OR REPLACE FUNCTION public.update_incident_status(
  p_incident_id uuid,
  p_status      public.incident_status
)
RETURNS public.incidents
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid;
  v_role     text;
  v_inc      public.incidents%ROWTYPE;
  v_updated  public.incidents%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('investigating'::public.incident_status, 'resolved'::public.incident_status) THEN
    RAISE EXCEPTION 'validation_failed: incident status must be investigating or resolved'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_inc
    FROM public.incidents i
   WHERE i.id = p_incident_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'incident not found: %', p_incident_id USING ERRCODE = 'P0001';
  END IF;

  IF v_inc.status = 'resolved'::public.incident_status THEN
    RAISE EXCEPTION 'already_resolved: incident % is already resolved', p_incident_id
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.incidents i
     SET status      = p_status,
         resolved_at = CASE
           WHEN p_status = 'resolved'::public.incident_status THEN now()
           ELSE i.resolved_at
         END
   WHERE i.id = p_incident_id
   RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.update_incident_status(uuid, public.incident_status) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.update_incident_status(uuid, public.incident_status) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_incident_status(uuid, public.incident_status) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.update_incident_status(uuid, public.incident_status) FROM giggs_app;
DROP FUNCTION IF EXISTS public.update_incident_status(uuid, public.incident_status);

REVOKE ALL ON FUNCTION public.file_incident(public.incident_type, uuid, text, double precision, double precision) FROM giggs_app;
DROP FUNCTION IF EXISTS public.file_incident(public.incident_type, uuid, text, double precision, double precision);

REVOKE ALL ON FUNCTION public.resolve_dispute(uuid, text, numeric, boolean) FROM giggs_app;
DROP FUNCTION IF EXISTS public.resolve_dispute(uuid, text, numeric, boolean);

REVOKE ALL ON FUNCTION public.open_job_dispute(uuid, text, jsonb) FROM giggs_app;
DROP FUNCTION IF EXISTS public.open_job_dispute(uuid, text, jsonb);

REVOKE ALL ON FUNCTION public.complete_warranty_rework(uuid, numeric) FROM giggs_app;
DROP FUNCTION IF EXISTS public.complete_warranty_rework(uuid, numeric);

REVOKE ALL ON FUNCTION public.assign_warranty_rework(uuid, uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.assign_warranty_rework(uuid, uuid);

REVOKE ALL ON FUNCTION public.decide_warranty_claim(uuid, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.decide_warranty_claim(uuid, text);

DROP POLICY IF EXISTS disputes_insert_party ON public.disputes;
CREATE POLICY disputes_insert_party
  ON public.disputes FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) IN ('customer', 'worker')
    AND opened_by = (select public.app_user_id())
    AND status = 'open'::public.dispute_status
    AND resolved_by IS NULL
    AND resolved_at IS NULL
    AND resolution IS NULL
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = disputes.job_id
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
  );

DROP POLICY IF EXISTS disputes_select_party ON public.disputes;
CREATE POLICY disputes_select_party
  ON public.disputes FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker')
    AND (
      opened_by = (select public.app_user_id())
      OR EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE j.id = disputes.job_id
          AND (
            ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
            OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
          )
      )
    )
  );
