-- migrate:up

-- ==================== JOB EVENTS AUDIT TRIGGER ====================
-- log_job_status_change(): SECURITY DEFINER trigger function owned by giggs_owner.
-- Called by two separate triggers so that no-op status UPDATEs never insert duplicate rows:
--   trg_jobs_log_insert        : AFTER INSERT ON jobs (logs initial status; from_status = NULL)
--   trg_jobs_log_status_update : AFTER UPDATE OF status ON jobs WHEN status actually changes
--
-- Metadata is forwarded from transition_job() via the transaction-local setting
-- 'job.transition_meta'. The trigger reads and immediately clears that variable so a
-- second status change in the same transaction never inherits stale metadata.

CREATE OR REPLACE FUNCTION public.log_job_status_change()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
AS $$
DECLARE
  v_meta jsonb;
BEGIN
  -- Read metadata set by transition_job() (NULL when triggered by a direct system INSERT/UPDATE)
  v_meta := NULLIF(pg_catalog.current_setting('job.transition_meta', true), '')::jsonb;
  -- Clear immediately so a subsequent status change in the same transaction starts clean
  PERFORM pg_catalog.set_config('job.transition_meta', '', true);

  INSERT INTO public.job_events (job_id, from_status, to_status, actor_user_id, metadata)
  VALUES (
    NEW.id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.status ELSE NULL END,
    NEW.status,
    public.app_user_id(),   -- NULL for system callers (no actor set in the transaction)
    v_meta
  );
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.log_job_status_change() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.log_job_status_change() FROM PUBLIC;
-- giggs_app never executes this directly; it is invoked only by the triggers below.

-- Trigger 1: fires AFTER INSERT on jobs — logs initial job_status (from_status = NULL)
CREATE TRIGGER trg_jobs_log_insert
  AFTER INSERT ON public.jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.log_job_status_change();

-- Trigger 2: fires AFTER UPDATE OF status on jobs, only when the status column actually changes.
-- The WHEN clause is the no-op guard: SET status = status never fires this trigger.
CREATE TRIGGER trg_jobs_log_status_update
  AFTER UPDATE OF status ON public.jobs
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.log_job_status_change();


-- ==================== transition_job() ====================
-- The single authorised gateway for all job status transitions.
-- See docs/STATE_MACHINE.md for the full allowed-transition table.
--
-- Locking:  SELECT … FOR UPDATE before any validation; prevents concurrent transition races.
-- Errors:
--   42501  insufficient_privilege  — unset actor, wrong role, or job ownership mismatch
--   P0001  raise_exception         — invalid (from, to) pair or unmet business guard
--
-- Metadata: p_meta is forwarded to job_events.metadata via a transaction-local session variable
--           read by log_job_status_change(). Pass NULL when no metadata is needed.
--
-- Transitions 6 (open → assigned) and 3 (queued_for_drive → assigned) are reserved for the
-- atomic claim functions claim_job() (T05) and claim_drive() (T15) respectively; calling
-- transition_job for those pairs is explicitly rejected with P0001.

CREATE OR REPLACE FUNCTION public.transition_job(
  p_job_id  uuid,
  p_to      public.job_status,
  p_meta    jsonb DEFAULT NULL
)
RETURNS public.jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id         uuid;
  v_role             text;
  v_job              public.jobs%ROWTYPE;
  v_updated          public.jobs%ROWTYPE;
  -- Side-effect accumulators; initialised to current job values and overwritten per transition
  v_new_worker_id    uuid;
  v_new_claimed_at   timestamptz;
  v_new_cancelled_at timestamptz;
  v_new_completed_at timestamptz;
  v_new_final_price  numeric(10,2);
  -- Helpers for revision side effects
  v_pending_amount   numeric(10,2);
  v_visit_fee        numeric(10,2);
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  -- ----------------------------------------------------------------
  -- Lock the job row BEFORE any validation.
  -- This serialises concurrent calls and prevents two actors from
  -- both passing the status check before either commits.
  -- ----------------------------------------------------------------
  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found: %', p_job_id USING ERRCODE = 'P0001';
  END IF;

  -- Initialise side-effect columns to current values (unchanged by default)
  v_new_worker_id    := v_job.worker_id;
  v_new_claimed_at   := v_job.claimed_at;
  v_new_cancelled_at := v_job.cancelled_at;
  v_new_completed_at := v_job.completed_at;
  v_new_final_price  := v_job.final_price;

  -- ================================================================
  -- Validate (from_status, to_status) pair, actor role and ownership,
  -- and per-transition business guards.
  -- ================================================================
  CASE

    -- Transition 3: queued_for_drive → assigned
    -- Reserved for claim_drive() (T15) which performs the update atomically.
    -- Calling transition_job for this pair is not permitted.
    WHEN v_job.status = 'queued_for_drive' AND p_to = 'assigned' THEN
      RAISE EXCEPTION 'invalid_job_transition: use claim_drive() for queued_for_drive -> assigned'
        USING ERRCODE = 'P0001';

    -- Transition 4: queued_for_drive → expired  (system, T18 expire_stale)
    WHEN v_job.status = 'queued_for_drive' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 5: queued_for_drive → cancelled_by_customer  (customer who owns the job)
    WHEN v_job.status = 'queued_for_drive' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at := now();

    -- Transition 6: open → assigned
    -- Reserved for claim_job() (T05) which performs the atomic conditional update.
    WHEN v_job.status = 'open' AND p_to = 'assigned' THEN
      RAISE EXCEPTION 'invalid_job_transition: use claim_job() for open -> assigned'
        USING ERRCODE = 'P0001';

    -- Transition 7: open → expired  (system, T18 expire_stale)
    WHEN v_job.status = 'open' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 8: open → cancelled_by_customer  (customer)
    WHEN v_job.status = 'open' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at := now();

    -- Transition 9: assigned → arrived_on_site  (worker who holds the job; OTP verified by caller)
    WHEN v_job.status = 'assigned' AND p_to = 'arrived_on_site' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;

    -- Transition 10: assigned → cancelled_by_customer  (customer, before arrival)
    WHEN v_job.status = 'assigned' AND p_to = 'cancelled_by_customer' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;
      v_new_cancelled_at := now();

    -- Transition 11: assigned → open
    -- On-demand job only (drive_id IS NULL); job must not have expired.
    -- Clears worker_id and claimed_at (STATE_MACHINE.md invariants).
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
      v_new_worker_id    := NULL;
      v_new_claimed_at   := NULL;
      v_new_cancelled_at := now();

    -- Transition 12: assigned → cancelled_by_worker
    -- Drive job, OR on-demand job where expires_at has passed (P-04).
    WHEN v_job.status = 'assigned' AND p_to = 'cancelled_by_worker' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      -- On-demand job before expiry must revert to open (transition 11), not cancel
      IF v_job.drive_id IS NULL
         AND v_job.expires_at IS NOT NULL
         AND v_job.expires_at > now() THEN
        RAISE EXCEPTION 'on-demand job before expiry must revert to open, not cancelled_by_worker'
          USING ERRCODE = 'P0001';
      END IF;
      v_new_cancelled_at := now();

    -- Transition 13: assigned → worker_no_show  (system, T18)
    WHEN v_job.status = 'assigned' AND p_to = 'worker_no_show' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 14: worker_no_show → open  (system, T18; clears worker)
    WHEN v_job.status = 'worker_no_show' AND p_to = 'open' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;
      v_new_worker_id  := NULL;
      v_new_claimed_at := NULL;

    -- Transition 15: worker_no_show → expired  (system, T18)
    WHEN v_job.status = 'worker_no_show' AND p_to = 'expired' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 16: arrived_on_site → in_progress  (worker)
    WHEN v_job.status = 'arrived_on_site' AND p_to = 'in_progress' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;

    -- Transition 17: in_progress → price_revision_pending
    -- Guard: a pending price_revisions row for this job must already exist (inserted by the route handler).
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

    -- Transition 18: price_revision_pending → in_progress  (customer approves revision)
    -- Side effects: final_price = proposed_amount; revision marked approved.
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

    -- Transition 19: price_revision_pending → work_completed  (customer rejects revision)
    -- Side effects: final_price = service visit_fee; revision marked rejected; completed_at set.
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

    -- Transition 20: in_progress → work_completed  (worker; after_photo_path required)
    -- Side effect: completed_at set.
    WHEN v_job.status = 'in_progress' AND p_to = 'work_completed' THEN
      IF v_role IS NULL OR v_role <> 'worker' THEN
        RAISE EXCEPTION 'forbidden: worker role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.worker_id IS NULL OR v_job.worker_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the assigned worker' USING ERRCODE = '42501';
      END IF;
      IF v_job.after_photo_path IS NULL THEN
        RAISE EXCEPTION 'after_photo_path is required to complete the job'
          USING ERRCODE = 'P0001';
      END IF;
      v_new_completed_at := now();

    -- Transition 21: in_progress → disputed  (customer or worker; open dispute must exist)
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

    -- Transition 22: work_completed → paid_initial  (system, T12 apply_payment_success)
    WHEN v_job.status = 'work_completed' AND p_to = 'paid_initial' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 23: work_completed → payment_failed  (system, T12)
    WHEN v_job.status = 'work_completed' AND p_to = 'payment_failed' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 24: payment_failed → work_completed  (customer retry)
    WHEN v_job.status = 'payment_failed' AND p_to = 'work_completed' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;

    -- Transition 25: payment_failed → disputed  (customer or ops; open dispute must exist)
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

    -- Transition 26: paid_initial → warranty_claim_under_review  (customer; additional guards in T13)
    WHEN v_job.status = 'paid_initial' AND p_to = 'warranty_claim_under_review' THEN
      IF v_role IS NULL OR v_role <> 'customer' THEN
        RAISE EXCEPTION 'forbidden: customer role required' USING ERRCODE = '42501';
      END IF;
      IF v_job.customer_id <> v_actor_id THEN
        RAISE EXCEPTION 'forbidden: actor is not the job customer' USING ERRCODE = '42501';
      END IF;

    -- Transition 27: paid_initial → closed  (system, T14 release_warranty_hold)
    WHEN v_job.status = 'paid_initial' AND p_to = 'closed' THEN
      IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'forbidden: system-only transition' USING ERRCODE = '42501';
      END IF;

    -- Transition 28: warranty_claim_under_review → rework_in_progress  (super_admin, T13)
    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'rework_in_progress' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    -- Transition 29: warranty_claim_under_review → closed  (super_admin, T13)
    WHEN v_job.status = 'warranty_claim_under_review' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    -- Transition 30: rework_in_progress → closed  (super_admin, T13)
    WHEN v_job.status = 'rework_in_progress' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    -- Transition 31: rework_in_progress → disputed
    -- Allowed for: customer, original worker, rework worker (via warranty_claims), super_admin.
    -- Guard: open dispute must exist.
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
        -- Allow original worker OR rework worker (via warranty_claims.rework_worker_id)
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

    -- Transition 32: disputed → closed  (super_admin, T17)
    WHEN v_job.status = 'disputed' AND p_to = 'closed' THEN
      IF v_role IS NULL OR v_role <> 'super_admin' THEN
        RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
      END IF;

    -- Any other (from, to) pair is not in the state machine
    ELSE
      RAISE EXCEPTION 'invalid_job_transition: cannot transition job from % to %',
        v_job.status, p_to
        USING ERRCODE = 'P0001';

  END CASE;

  -- Forward metadata to log_job_status_change() via a transaction-local session variable
  PERFORM pg_catalog.set_config('job.transition_meta', COALESCE(p_meta::text, ''), true);

  -- Apply the status change and all side-effect columns in a single UPDATE
  UPDATE public.jobs
     SET status       = p_to,
         worker_id    = v_new_worker_id,
         claimed_at   = v_new_claimed_at,
         cancelled_at = v_new_cancelled_at,
         completed_at = v_new_completed_at,
         final_price  = v_new_final_price
   WHERE id = p_job_id
   RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;
ALTER FUNCTION public.transition_job(uuid, public.job_status, jsonb) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) TO giggs_app;


-- migrate:down

DROP TRIGGER IF EXISTS trg_jobs_log_insert ON public.jobs;
DROP TRIGGER IF EXISTS trg_jobs_log_status_update ON public.jobs;
DROP FUNCTION IF EXISTS public.log_job_status_change();
REVOKE ALL ON FUNCTION public.transition_job(uuid, public.job_status, jsonb) FROM giggs_app;
DROP FUNCTION IF EXISTS public.transition_job(uuid, public.job_status, jsonb);
