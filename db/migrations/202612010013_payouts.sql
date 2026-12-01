-- migrate:up

-- ==================== T13: PAYOUT QUEUE, DETERMINISTIC IDEMPOTENCY & DISPATCH ====================
-- 1. Add canonical idempotent public.enqueue_payout(job_id, payout_type, recipient_user_id, amount, payment_id, claim_id)
--    supporting all 4 payout_types with deterministic MONEY_FLOW.md idempotency keys.
-- 2. Refactor public.apply_payment_success() via CREATE OR REPLACE FUNCTION to delegate initial payout
--    queueing to public.enqueue_payout() without duplicating logic.
-- 3. Add system-only batch claim & settlement functions:
--      - public.claim_queued_payouts(p_limit)           [FOR UPDATE SKIP LOCKED + unverified account binding]
--      - public.mark_payout_dispatch_result(id, status, ref)
--      - public.apply_payout_webhook(id, ref, status, key)
-- Security & Concurrency:
--   - SECURITY DEFINER, SET search_path = public, pg_temp, owned by giggs_owner.
--   - REVOKE ALL FROM PUBLIC; GRANT EXECUTE TO giggs_app with strict actor/role checks inside each function.
--   - Deadlock-free lock order: lock public.jobs FOR UPDATE before modifying public.payouts in mutating helpers.
--   - Never expose payout_accounts.provider_fund_account_id to giggs_app directly; read server-side inside claim_queued_payouts.

-- -------------------- public.enqueue_payout --------------------
CREATE OR REPLACE FUNCTION public.enqueue_payout(
  p_job_id            uuid,
  p_payout_type       public.payout_type,
  p_recipient_user_id uuid,
  p_amount            numeric(10,2),
  p_payment_id        uuid DEFAULT NULL,
  p_claim_id          uuid DEFAULT NULL
)
RETURNS TABLE (
  payout_id       uuid,
  created         boolean,
  status          public.payout_status,
  idempotency_key varchar
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_job               public.jobs%ROWTYPE;
  v_idem_key          varchar;
  v_payout_account_id uuid;
  v_inserted_id       uuid;
  v_inserted_status   public.payout_status;
  v_existing          public.payouts%ROWTYPE;
BEGIN
  IF NOT (
    (public.app_user_id() IS NULL AND public.app_role() IS NULL)
    OR (public.app_role() = 'super_admin' AND public.app_user_id() IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'forbidden: system or super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_job_id IS NULL OR p_payout_type IS NULL OR p_recipient_user_id IS NULL THEN
    RAISE EXCEPTION 'validation_failed: job_id, payout_type, and recipient_user_id are required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_amount IS NULL
     OR p_amount <= 0
     OR p_amount > 99999999.99
     OR pg_catalog.round(p_amount, 2) <> p_amount THEN
    RAISE EXCEPTION 'validation_failed: payout amount must be positive with at most 2 decimals'
      USING ERRCODE = 'P0001';
  END IF;

  CASE p_payout_type
    WHEN 'worker_initial'::public.payout_type THEN
      IF p_payment_id IS NULL OR p_claim_id IS NOT NULL THEN
        RAISE EXCEPTION 'validation_failed: worker_initial requires payment_id and NULL claim_id'
          USING ERRCODE = 'P0001';
      END IF;
      v_idem_key := (p_payment_id::text || ':worker_initial')::varchar;

    WHEN 'warranty_hold_release'::public.payout_type THEN
      IF p_payment_id IS NULL OR p_claim_id IS NOT NULL THEN
        RAISE EXCEPTION 'validation_failed: warranty_hold_release requires payment_id and NULL claim_id'
          USING ERRCODE = 'P0001';
      END IF;
      v_idem_key := (p_payment_id::text || ':warranty_hold_release')::varchar;

    WHEN 'society_admin_commission'::public.payout_type THEN
      IF p_payment_id IS NULL OR p_claim_id IS NOT NULL THEN
        RAISE EXCEPTION 'validation_failed: society_admin_commission requires payment_id and NULL claim_id'
          USING ERRCODE = 'P0001';
      END IF;
      v_idem_key := (p_payment_id::text || ':society_admin_commission')::varchar;

    WHEN 'rework_worker'::public.payout_type THEN
      IF p_claim_id IS NULL THEN
        RAISE EXCEPTION 'validation_failed: rework_worker requires claim_id'
          USING ERRCODE = 'P0001';
      END IF;
      v_idem_key := (p_claim_id::text || ':rework_worker')::varchar;
  END CASE;

  -- Lock parent job BEFORE touching payouts
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = p_job_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  IF p_payment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.payments p WHERE p.id = p_payment_id AND p.job_id = p_job_id
  ) THEN
    RAISE EXCEPTION 'validation_failed: payment % does not belong to job %', p_payment_id, p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  IF p_claim_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.warranty_claims wc WHERE wc.id = p_claim_id AND wc.job_id = p_job_id
  ) THEN
    RAISE EXCEPTION 'validation_failed: warranty claim % does not belong to job %', p_claim_id, p_job_id
      USING ERRCODE = 'P0001';
  END IF;

  SELECT pa.id
    INTO v_payout_account_id
    FROM public.payout_accounts pa
   WHERE pa.user_id = p_recipient_user_id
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
    p_job_id,
    p_payment_id,
    p_claim_id,
    p_recipient_user_id,
    v_payout_account_id,
    p_payout_type,
    p_amount,
    v_idem_key,
    'queued'::public.payout_status
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id, status INTO v_inserted_id, v_inserted_status;

  IF v_inserted_id IS NOT NULL THEN
    payout_id       := v_inserted_id;
    created         := true;
    status          := v_inserted_status;
    idempotency_key := v_idem_key;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO v_existing
    FROM public.payouts py
   WHERE py.idempotency_key = v_idem_key;

  payout_id       := v_existing.id;
  created         := false;
  status          := v_existing.status;
  idempotency_key := v_existing.idempotency_key;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.enqueue_payout(uuid, public.payout_type, uuid, numeric, uuid, uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.enqueue_payout(uuid, public.payout_type, uuid, numeric, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.enqueue_payout(uuid, public.payout_type, uuid, numeric, uuid, uuid) TO giggs_app;


-- -------------------- public.apply_payment_success (delegate payout enqueueing to enqueue_payout) --------------------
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
  v_society_admin_id     uuid;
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

  -- Step 1: Locate payment_id + job_id without locking payments first.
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

  -- Step 2: Lock public.jobs BEFORE public.payments / holds / payouts.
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

  -- Enqueue initial worker payout via shared deterministic queue function
  IF v_payment.worker_initial_payout > 0 THEN
    PERFORM *
      FROM public.enqueue_payout(
        v_job.id,
        'worker_initial'::public.payout_type,
        v_job.worker_id,
        v_payment.worker_initial_payout,
        v_payment.id,
        NULL::uuid
      );
  END IF;

  -- Enqueue society admin commission payout when > 0
  IF v_job.drive_id IS NOT NULL AND v_payment.society_admin_commission > 0 THEN
    SELECT s.admin_user_id
      INTO v_society_admin_id
      FROM public.drives d
      JOIN public.societies s ON s.id = d.society_id
     WHERE d.id = v_job.drive_id;

    IF v_society_admin_id IS NOT NULL THEN
      PERFORM *
        FROM public.enqueue_payout(
          v_job.id,
          'society_admin_commission'::public.payout_type,
          v_society_admin_id,
          v_payment.society_admin_commission,
          v_payment.id,
          NULL::uuid
        );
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


-- -------------------- public.claim_queued_payouts --------------------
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

  -- Bind newly verified default payout accounts for queued rows lacking an account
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

  -- Guardrail 1: Lock eligible queued payouts with FOR UPDATE SKIP LOCKED and transition queued -> processing
  WITH eligible AS (
    SELECT py.id,
           pa.account_type,
           pa.provider_fund_account_id
      FROM public.payouts py
      JOIN public.payout_accounts pa ON pa.id = py.payout_account_id
     WHERE py.status = 'queued'::public.payout_status
       AND pa.is_verified = true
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

  -- Count queued payouts still lacking a verified payout_account (for observability without failing batch)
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


-- -------------------- public.mark_payout_dispatch_result --------------------
CREATE OR REPLACE FUNCTION public.mark_payout_dispatch_result(
  p_payout_id    uuid,
  p_status       public.payout_status,
  p_provider_ref text DEFAULT NULL
)
RETURNS TABLE (
  outcome      text,
  payout_id    uuid,
  status       public.payout_status,
  provider_ref varchar
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_clean_ref varchar;
  v_job_id    uuid;
  v_job       public.jobs%ROWTYPE;
  v_payout    public.payouts%ROWTYPE;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  IF p_payout_id IS NULL OR p_status NOT IN (
    'processing'::public.payout_status,
    'paid'::public.payout_status,
    'failed'::public.payout_status
  ) THEN
    RAISE EXCEPTION 'validation_failed: valid payout_id and status (processing/paid/failed) required'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_ref := NULLIF(pg_catalog.btrim(COALESCE(p_provider_ref, '')), '')::varchar;

  -- Lock parent job BEFORE payout
  SELECT py.job_id INTO v_job_id
    FROM public.payouts py
   WHERE py.id = p_payout_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout not found: %', p_payout_id USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_job_id
   FOR UPDATE;

  SELECT * INTO v_payout
    FROM public.payouts py
   WHERE py.id = p_payout_id
   FOR UPDATE;

  -- Guardrail 3: Terminal 'paid' is strictly monotonic
  IF v_payout.status = 'paid'::public.payout_status THEN
    outcome      := 'already_paid';
    payout_id    := v_payout.id;
    status       := v_payout.status;
    provider_ref := v_payout.provider_ref;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payout.status = 'failed'::public.payout_status AND p_status <> 'paid'::public.payout_status THEN
    outcome      := 'already_failed';
    payout_id    := v_payout.id;
    status       := v_payout.status;
    provider_ref := v_payout.provider_ref;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_clean_ref IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.payouts py
     WHERE py.provider_ref = v_clean_ref
       AND py.id <> v_payout.id
  ) THEN
    RAISE EXCEPTION 'conflict: provider_ref % already linked to another payout', v_clean_ref
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payouts
     SET status       = p_status,
         provider_ref = COALESCE(provider_ref, v_clean_ref),
         processed_at = CASE
           WHEN p_status IN ('paid'::public.payout_status, 'failed'::public.payout_status)
           THEN COALESCE(processed_at, now())
           ELSE processed_at
         END
   WHERE id = v_payout.id
   RETURNING * INTO v_payout;

  outcome      := 'updated';
  payout_id    := v_payout.id;
  status       := v_payout.status;
  provider_ref := v_payout.provider_ref;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.mark_payout_dispatch_result(uuid, public.payout_status, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.mark_payout_dispatch_result(uuid, public.payout_status, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_payout_dispatch_result(uuid, public.payout_status, text) TO giggs_app;


-- -------------------- public.apply_payout_webhook --------------------
CREATE OR REPLACE FUNCTION public.apply_payout_webhook(
  p_payout_id       uuid DEFAULT NULL,
  p_provider_ref    text DEFAULT NULL,
  p_status          public.payout_status DEFAULT 'paid',
  p_idempotency_key text DEFAULT NULL
)
RETURNS TABLE (
  outcome      text,
  payout_id    uuid,
  status       public.payout_status,
  provider_ref varchar
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_clean_ref        varchar;
  v_clean_idem_key   varchar;
  v_resolved_id      uuid;
  v_resolved_job_id  uuid;
  v_job              public.jobs%ROWTYPE;
  v_payout           public.payouts%ROWTYPE;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only function' USING ERRCODE = '42501';
  END IF;

  IF p_status NOT IN ('paid'::public.payout_status, 'failed'::public.payout_status) THEN
    RAISE EXCEPTION 'validation_failed: payout webhook status must be paid or failed'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_ref      := NULLIF(pg_catalog.btrim(COALESCE(p_provider_ref, '')), '')::varchar;
  v_clean_idem_key := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '')::varchar;

  IF p_payout_id IS NULL AND v_clean_ref IS NULL AND v_clean_idem_key IS NULL THEN
    RAISE EXCEPTION 'validation_failed: payout_id, provider_ref, or idempotency_key is required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_payout_id IS NOT NULL THEN
    SELECT py.id, py.job_id INTO v_resolved_id, v_resolved_job_id
      FROM public.payouts py
     WHERE py.id = p_payout_id;
  ELSIF v_clean_idem_key IS NOT NULL THEN
    SELECT py.id, py.job_id INTO v_resolved_id, v_resolved_job_id
      FROM public.payouts py
     WHERE py.idempotency_key = v_clean_idem_key;
  ELSE
    SELECT py.id, py.job_id INTO v_resolved_id, v_resolved_job_id
      FROM public.payouts py
     WHERE py.provider_ref = v_clean_ref;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout not found' USING ERRCODE = 'P0001';
  END IF;

  -- Deadlock-free lock order: lock public.jobs BEFORE public.payouts
  SELECT * INTO v_job
    FROM public.jobs j
   WHERE j.id = v_resolved_job_id
   FOR UPDATE;

  SELECT * INTO v_payout
    FROM public.payouts py
   WHERE py.id = v_resolved_id
   FOR UPDATE;

  IF v_clean_ref IS NOT NULL
     AND v_payout.provider_ref IS NOT NULL
     AND v_payout.provider_ref <> v_clean_ref THEN
    RAISE EXCEPTION 'conflict: provider_ref mismatch for payout %', v_payout.id
      USING ERRCODE = 'P0001';
  END IF;

  -- Guardrail 3: Once 'paid', late/out-of-order webhooks NEVER downgrade or re-settle
  IF v_payout.status = 'paid'::public.payout_status THEN
    outcome      := 'already_paid';
    payout_id    := v_payout.id;
    status       := v_payout.status;
    provider_ref := v_payout.provider_ref;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payout.status = 'failed'::public.payout_status AND p_status = 'failed'::public.payout_status THEN
    outcome      := 'already_failed';
    payout_id    := v_payout.id;
    status       := v_payout.status;
    provider_ref := v_payout.provider_ref;
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE public.payouts
     SET status       = p_status,
         provider_ref = COALESCE(provider_ref, v_clean_ref),
         processed_at = COALESCE(processed_at, now())
   WHERE id = v_payout.id
   RETURNING * INTO v_payout;

  outcome      := CASE WHEN p_status = 'paid'::public.payout_status THEN 'settled_paid' ELSE 'settled_failed' END;
  payout_id    := v_payout.id;
  status       := v_payout.status;
  provider_ref := v_payout.provider_ref;
  RETURN NEXT;
END;
$$;

ALTER FUNCTION public.apply_payout_webhook(uuid, text, public.payout_status, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.apply_payout_webhook(uuid, text, public.payout_status, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_payout_webhook(uuid, text, public.payout_status, text) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.apply_payout_webhook(uuid, text, public.payout_status, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.apply_payout_webhook(uuid, text, public.payout_status, text);

REVOKE ALL ON FUNCTION public.mark_payout_dispatch_result(uuid, public.payout_status, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.mark_payout_dispatch_result(uuid, public.payout_status, text);

REVOKE ALL ON FUNCTION public.claim_queued_payouts(int) FROM giggs_app;
DROP FUNCTION IF EXISTS public.claim_queued_payouts(int);

REVOKE ALL ON FUNCTION public.enqueue_payout(uuid, public.payout_type, uuid, numeric, uuid, uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.enqueue_payout(uuid, public.payout_type, uuid, numeric, uuid, uuid);
