-- migrate:up

-- ==================== RLS PREDICATE HELPERS (CYCLE-BREAKING) ====================

CREATE OR REPLACE FUNCTION public.is_society_admin(p_society_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (select public.app_user_id()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.societies s
      WHERE s.id = p_society_id
        AND s.admin_user_id = (select public.app_user_id())
    );
$$;

CREATE OR REPLACE FUNCTION public.is_society_member(
  p_society_id uuid,
  p_approved_only boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (select public.app_user_id()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.society_members sm
      JOIN public.flats f ON f.id = sm.flat_id
      WHERE f.society_id = p_society_id
        AND sm.user_id = (select public.app_user_id())
        AND (NOT p_approved_only OR sm.status = 'approved'::public.membership_status)
    );
$$;

CREATE OR REPLACE FUNCTION public.is_flat_in_admin_society(p_flat_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (select public.app_user_id()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.flats f
      JOIN public.societies s ON s.id = f.society_id
      WHERE f.id = p_flat_id
        AND s.admin_user_id = (select public.app_user_id())
    );
$$;

ALTER FUNCTION public.is_society_admin(uuid) OWNER TO giggs_owner;
ALTER FUNCTION public.is_society_member(uuid, boolean) OWNER TO giggs_owner;
ALTER FUNCTION public.is_flat_in_admin_society(uuid) OWNER TO giggs_owner;

REVOKE ALL ON FUNCTION public.is_society_admin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_society_member(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_flat_in_admin_society(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.is_society_admin(uuid) TO giggs_app;
GRANT EXECUTE ON FUNCTION public.is_society_member(uuid, boolean) TO giggs_app;
GRANT EXECUTE ON FUNCTION public.is_flat_in_admin_society(uuid) TO giggs_app;

-- ==================== SOCIETIES UPDATE COLUMN GUARD ====================

CREATE OR REPLACE FUNCTION public.enforce_societies_update_scope()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF (select public.app_role()) = 'society_admin' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.commission_bps IS DISTINCT FROM OLD.commission_bps
      OR NEW.admin_user_id IS DISTINCT FROM OLD.admin_user_id
      OR NEW.location::bytea IS DISTINCT FROM OLD.location::bytea
    THEN
      RAISE EXCEPTION 'society_admin may only update society name and address'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_societies_update_scope() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.enforce_societies_update_scope() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.enforce_societies_update_scope() TO giggs_app;

CREATE TRIGGER trg_societies_enforce_update_scope
  BEFORE UPDATE ON public.societies
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_societies_update_scope();

-- ==================== RLS POLICIES (ALL 25 TABLES) ====================

-- 1. users
CREATE POLICY users_select_own
  ON public.users FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND id = (select public.app_user_id())
  );

CREATE POLICY users_select_ops
  ON public.users FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 2. device_tokens
CREATE POLICY device_tokens_select_own
  ON public.device_tokens FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND user_id = (select public.app_user_id())
  );

CREATE POLICY device_tokens_insert_own
  ON public.device_tokens FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND user_id = (select public.app_user_id())
  );

CREATE POLICY device_tokens_update_own
  ON public.device_tokens FOR UPDATE TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND user_id = (select public.app_user_id())
  )
  WITH CHECK (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND user_id = (select public.app_user_id())
  );

CREATE POLICY device_tokens_delete_own
  ON public.device_tokens FOR DELETE TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND user_id = (select public.app_user_id())
  );

-- 3. payout_accounts (provider_fund_account_id excluded via T01 column SELECT grant)
CREATE POLICY payout_accounts_select_own
  ON public.payout_accounts FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND user_id = (select public.app_user_id())
  );

CREATE POLICY payout_accounts_select_ops
  ON public.payout_accounts FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 4. worker_profiles (kyc_provider_ref excluded via T01 column SELECT grant)
CREATE POLICY worker_profiles_select_own
  ON public.worker_profiles FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND user_id = (select public.app_user_id())
  );

CREATE POLICY worker_profiles_select_ops
  ON public.worker_profiles FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 5. skills
CREATE POLICY skills_select_authenticated
  ON public.skills FOR SELECT TO giggs_app
  USING (
    (select public.app_user_id()) IS NOT NULL
    AND (select public.app_role()) IN ('customer', 'worker', 'society_admin', 'super_admin')
  );

CREATE POLICY skills_insert_ops
  ON public.skills FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY skills_update_ops
  ON public.skills FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY skills_delete_ops
  ON public.skills FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 6. services
CREATE POLICY services_select_authenticated
  ON public.services FOR SELECT TO giggs_app
  USING (
    (select public.app_user_id()) IS NOT NULL
    AND (select public.app_role()) IN ('customer', 'worker', 'society_admin', 'super_admin')
  );

CREATE POLICY services_insert_ops
  ON public.services FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY services_update_ops
  ON public.services FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY services_delete_ops
  ON public.services FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 7. worker_skills
CREATE POLICY worker_skills_select_own
  ON public.worker_skills FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND worker_id = (select public.app_user_id())
  );

CREATE POLICY worker_skills_select_ops
  ON public.worker_skills FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY worker_skills_insert_ops
  ON public.worker_skills FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY worker_skills_update_ops
  ON public.worker_skills FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY worker_skills_delete_ops
  ON public.worker_skills FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 8. societies
CREATE POLICY societies_select_member
  ON public.societies FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND public.is_society_member(id, false)
  );

CREATE POLICY societies_select_admin
  ON public.societies FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'society_admin'
    AND admin_user_id = (select public.app_user_id())
  );

CREATE POLICY societies_select_ops
  ON public.societies FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY societies_insert_ops
  ON public.societies FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY societies_update_admin
  ON public.societies FOR UPDATE TO giggs_app
  USING (
    (select public.app_role()) = 'society_admin'
    AND admin_user_id = (select public.app_user_id())
  )
  WITH CHECK (
    (select public.app_role()) = 'society_admin'
    AND admin_user_id = (select public.app_user_id())
  );

CREATE POLICY societies_update_ops
  ON public.societies FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY societies_delete_ops
  ON public.societies FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 9. flats
CREATE POLICY flats_select_member
  ON public.flats FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND public.is_society_member(society_id, false)
  );

CREATE POLICY flats_select_admin
  ON public.flats FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'society_admin'
    AND public.is_society_admin(society_id)
  );

CREATE POLICY flats_select_ops
  ON public.flats FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY flats_insert_admin
  ON public.flats FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) = 'society_admin'
    AND public.is_society_admin(society_id)
  );

CREATE POLICY flats_insert_ops
  ON public.flats FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY flats_update_admin
  ON public.flats FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'society_admin' AND public.is_society_admin(society_id))
  WITH CHECK ((select public.app_role()) = 'society_admin' AND public.is_society_admin(society_id));

CREATE POLICY flats_update_ops
  ON public.flats FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY flats_delete_admin
  ON public.flats FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'society_admin' AND public.is_society_admin(society_id));

CREATE POLICY flats_delete_ops
  ON public.flats FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 10. society_members
CREATE POLICY society_members_select_own
  ON public.society_members FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND user_id = (select public.app_user_id())
  );

CREATE POLICY society_members_select_admin
  ON public.society_members FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'society_admin'
    AND public.is_flat_in_admin_society(flat_id)
  );

CREATE POLICY society_members_select_ops
  ON public.society_members FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY society_members_insert_customer_pending
  ON public.society_members FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) = 'customer'
    AND user_id = (select public.app_user_id())
    AND status = 'pending'::public.membership_status
    AND approved_by IS NULL
    AND approved_at IS NULL
  );

CREATE POLICY society_members_insert_ops
  ON public.society_members FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY society_members_update_admin
  ON public.society_members FOR UPDATE TO giggs_app
  USING (
    (select public.app_role()) = 'society_admin'
    AND public.is_flat_in_admin_society(flat_id)
  )
  WITH CHECK (
    (select public.app_role()) = 'society_admin'
    AND public.is_flat_in_admin_society(flat_id)
    AND status IN ('approved'::public.membership_status, 'rejected'::public.membership_status)
  );

CREATE POLICY society_members_update_ops
  ON public.society_members FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY society_members_delete_ops
  ON public.society_members FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 11. drives (customers must be approved members)
CREATE POLICY drives_select_approved_member
  ON public.drives FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND status IN ('collecting'::public.drive_status, 'open'::public.drive_status)
    AND public.is_society_member(society_id, true)
  );

CREATE POLICY drives_select_worker
  ON public.drives FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND (
      status = 'open'::public.drive_status
      OR claimed_by_worker_id = (select public.app_user_id())
    )
  );

CREATE POLICY drives_select_admin
  ON public.drives FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'society_admin'
    AND public.is_society_admin(society_id)
  );

CREATE POLICY drives_select_ops
  ON public.drives FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY drives_insert_admin
  ON public.drives FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) = 'society_admin'
    AND public.is_society_admin(society_id)
  );

CREATE POLICY drives_insert_ops
  ON public.drives FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY drives_update_admin
  ON public.drives FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'society_admin' AND public.is_society_admin(society_id))
  WITH CHECK ((select public.app_role()) = 'society_admin' AND public.is_society_admin(society_id));

CREATE POLICY drives_update_ops
  ON public.drives FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY drives_delete_admin
  ON public.drives FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'society_admin' AND public.is_society_admin(society_id));

CREATE POLICY drives_delete_ops
  ON public.drives FOR DELETE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 12. jobs (society_admin blocked from direct jobs table; uses society_drive_jobs view)
CREATE POLICY jobs_select_customer
  ON public.jobs FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND customer_id = (select public.app_user_id())
  );

CREATE POLICY jobs_select_worker
  ON public.jobs FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND worker_id = (select public.app_user_id())
    AND status <> 'open'::public.job_status
  );

CREATE POLICY jobs_select_ops
  ON public.jobs FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 13. job_offers
CREATE POLICY job_offers_select_worker
  ON public.job_offers FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND worker_id = (select public.app_user_id())
  );

CREATE POLICY job_offers_select_ops
  ON public.job_offers FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 14. job_messages (SELECT allowed on own job even after channel_closed_at; INSERT only while channel open)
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

CREATE POLICY job_messages_select_ops
  ON public.job_messages FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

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

-- 15. price_revisions
CREATE POLICY price_revisions_select_customer
  ON public.price_revisions FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = price_revisions.job_id
        AND j.customer_id = (select public.app_user_id())
    )
  );

CREATE POLICY price_revisions_select_worker
  ON public.price_revisions FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND proposed_by = (select public.app_user_id())
  );

CREATE POLICY price_revisions_select_ops
  ON public.price_revisions FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 16. job_events
CREATE POLICY job_events_select_party
  ON public.job_events FOR SELECT TO giggs_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = job_events.job_id
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
  );

CREATE POLICY job_events_select_ops
  ON public.job_events FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 17. payments
CREATE POLICY payments_select_party
  ON public.payments FOR SELECT TO giggs_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = payments.job_id
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
  );

CREATE POLICY payments_select_ops
  ON public.payments FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 18. warranty_holds
CREATE POLICY warranty_holds_select_worker
  ON public.warranty_holds FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = warranty_holds.job_id
        AND j.worker_id = (select public.app_user_id())
    )
  );

CREATE POLICY warranty_holds_select_ops
  ON public.warranty_holds FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 19. payouts
CREATE POLICY payouts_select_recipient
  ON public.payouts FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('worker', 'society_admin')
    AND recipient_user_id = (select public.app_user_id())
  );

CREATE POLICY payouts_select_ops
  ON public.payouts FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 20. refunds
CREATE POLICY refunds_select_customer
  ON public.refunds FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = refunds.job_id
        AND j.customer_id = (select public.app_user_id())
    )
  );

CREATE POLICY refunds_select_ops
  ON public.refunds FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 21. webhook_events: intentionally 0 policies and 0 grants for giggs_app (server only)

-- 22. warranty_claims
CREATE POLICY warranty_claims_select_customer
  ON public.warranty_claims FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = warranty_claims.job_id
        AND j.customer_id = (select public.app_user_id())
    )
  );

CREATE POLICY warranty_claims_select_worker
  ON public.warranty_claims FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'worker'
    AND (
      rework_worker_id = (select public.app_user_id())
      OR EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE j.id = warranty_claims.job_id
          AND j.worker_id = (select public.app_user_id())
      )
    )
  );

CREATE POLICY warranty_claims_select_ops
  ON public.warranty_claims FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY warranty_claims_insert_ops
  ON public.warranty_claims FOR INSERT TO giggs_app
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY warranty_claims_update_ops
  ON public.warranty_claims FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 23. disputes (readable by either party on the linked job or opened_by; writable by party on INSERT, ops on UPDATE)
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

CREATE POLICY disputes_select_ops
  ON public.disputes FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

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

CREATE POLICY disputes_update_ops
  ON public.disputes FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 24. incidents
CREATE POLICY incidents_select_own
  ON public.incidents FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND reporter_id = (select public.app_user_id())
  );

CREATE POLICY incidents_select_ops
  ON public.incidents FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

CREATE POLICY incidents_insert_own
  ON public.incidents FOR INSERT TO giggs_app
  WITH CHECK (
    (select public.app_role()) IN ('customer', 'worker', 'society_admin')
    AND reporter_id = (select public.app_user_id())
    AND status = 'open'::public.incident_status
    AND resolved_at IS NULL
    AND (
      job_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE j.id = incidents.job_id
          AND (
            ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
            OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
          )
      )
    )
  );

CREATE POLICY incidents_update_ops
  ON public.incidents FOR UPDATE TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL)
  WITH CHECK ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- 25. ratings
CREATE POLICY ratings_select_party
  ON public.ratings FOR SELECT TO giggs_app
  USING (
    EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = ratings.job_id
        AND (
          ((select public.app_role()) = 'customer' AND j.customer_id = (select public.app_user_id()))
          OR ((select public.app_role()) = 'worker' AND j.worker_id = (select public.app_user_id()))
        )
    )
  );

CREATE POLICY ratings_select_ops
  ON public.ratings FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- ==================== SECURITY-BARRIER VIEWS ====================

CREATE OR REPLACE VIEW public.public_profiles
WITH (security_barrier = true)
AS
SELECT
  u.id,
  u.full_name
FROM public.users u
WHERE
  (select public.app_user_id()) IS NOT NULL
  AND (
    (select public.app_role()) = 'super_admin'
    OR (
      (select public.app_role()) IN ('customer', 'worker', 'society_admin')
      AND u.id = (select public.app_user_id())
    )
    OR (
      (select public.app_role()) IN ('customer', 'worker')
      AND EXISTS (
        SELECT 1
        FROM public.jobs j
        WHERE (j.customer_id = u.id AND j.worker_id = (select public.app_user_id()))
           OR (j.worker_id = u.id AND j.customer_id = (select public.app_user_id()))
      )
    )
    OR (
      (select public.app_role()) IN ('customer', 'worker')
      AND EXISTS (
        SELECT 1
        FROM public.warranty_claims wc
        JOIN public.jobs j ON j.id = wc.job_id
        WHERE wc.rework_worker_id IS NOT NULL
          AND (
            (j.customer_id = u.id AND wc.rework_worker_id = (select public.app_user_id()))
            OR (wc.rework_worker_id = u.id AND j.customer_id = (select public.app_user_id()))
          )
      )
    )
    OR (
      (select public.app_role()) = 'society_admin'
      AND EXISTS (
        SELECT 1
        FROM public.society_members sm
        JOIN public.flats f ON f.id = sm.flat_id
        JOIN public.societies s ON s.id = f.society_id
        WHERE sm.user_id = u.id
          AND s.admin_user_id = (select public.app_user_id())
      )
    )
  );

ALTER VIEW public.public_profiles OWNER TO giggs_owner;
REVOKE ALL ON public.public_profiles FROM PUBLIC, giggs_app;
GRANT SELECT ON public.public_profiles TO giggs_app;

CREATE OR REPLACE VIEW public.society_drive_jobs
WITH (security_barrier = true)
AS
SELECT
  j.id,
  j.drive_id,
  j.flat_id,
  j.service_id,
  j.status,
  j.scheduled_for,
  j.created_at
FROM public.jobs j
WHERE
  (select public.app_user_id()) IS NOT NULL
  AND j.drive_id IS NOT NULL
  AND (
    (select public.app_role()) = 'super_admin'
    OR (
      (select public.app_role()) = 'society_admin'
      AND EXISTS (
        SELECT 1
        FROM public.drives d
        JOIN public.societies s ON s.id = d.society_id
        WHERE d.id = j.drive_id
          AND s.admin_user_id = (select public.app_user_id())
      )
    )
  );

ALTER VIEW public.society_drive_jobs OWNER TO giggs_owner;
REVOKE ALL ON public.society_drive_jobs FROM PUBLIC, giggs_app;
GRANT SELECT ON public.society_drive_jobs TO giggs_app;

-- migrate:down

DROP VIEW IF EXISTS public.society_drive_jobs;
DROP VIEW IF EXISTS public.public_profiles;

DROP POLICY IF EXISTS ratings_select_ops ON public.ratings;
DROP POLICY IF EXISTS ratings_select_party ON public.ratings;
DROP POLICY IF EXISTS incidents_update_ops ON public.incidents;
DROP POLICY IF EXISTS incidents_insert_own ON public.incidents;
DROP POLICY IF EXISTS incidents_select_ops ON public.incidents;
DROP POLICY IF EXISTS incidents_select_own ON public.incidents;
DROP POLICY IF EXISTS disputes_update_ops ON public.disputes;
DROP POLICY IF EXISTS disputes_insert_party ON public.disputes;
DROP POLICY IF EXISTS disputes_select_ops ON public.disputes;
DROP POLICY IF EXISTS disputes_select_party ON public.disputes;
DROP POLICY IF EXISTS warranty_claims_update_ops ON public.warranty_claims;
DROP POLICY IF EXISTS warranty_claims_insert_ops ON public.warranty_claims;
DROP POLICY IF EXISTS warranty_claims_select_ops ON public.warranty_claims;
DROP POLICY IF EXISTS warranty_claims_select_worker ON public.warranty_claims;
DROP POLICY IF EXISTS warranty_claims_select_customer ON public.warranty_claims;
DROP POLICY IF EXISTS refunds_select_ops ON public.refunds;
DROP POLICY IF EXISTS refunds_select_customer ON public.refunds;
DROP POLICY IF EXISTS payouts_select_ops ON public.payouts;
DROP POLICY IF EXISTS payouts_select_recipient ON public.payouts;
DROP POLICY IF EXISTS warranty_holds_select_ops ON public.warranty_holds;
DROP POLICY IF EXISTS warranty_holds_select_worker ON public.warranty_holds;
DROP POLICY IF EXISTS payments_select_ops ON public.payments;
DROP POLICY IF EXISTS payments_select_party ON public.payments;
DROP POLICY IF EXISTS job_events_select_ops ON public.job_events;
DROP POLICY IF EXISTS job_events_select_party ON public.job_events;
DROP POLICY IF EXISTS price_revisions_select_ops ON public.price_revisions;
DROP POLICY IF EXISTS price_revisions_select_worker ON public.price_revisions;
DROP POLICY IF EXISTS price_revisions_select_customer ON public.price_revisions;
DROP POLICY IF EXISTS job_messages_insert_party_open ON public.job_messages;
DROP POLICY IF EXISTS job_messages_select_ops ON public.job_messages;
DROP POLICY IF EXISTS job_messages_select_party ON public.job_messages;
DROP POLICY IF EXISTS job_offers_select_ops ON public.job_offers;
DROP POLICY IF EXISTS job_offers_select_worker ON public.job_offers;
DROP POLICY IF EXISTS jobs_select_ops ON public.jobs;
DROP POLICY IF EXISTS jobs_select_worker ON public.jobs;
DROP POLICY IF EXISTS jobs_select_customer ON public.jobs;
DROP POLICY IF EXISTS drives_delete_ops ON public.drives;
DROP POLICY IF EXISTS drives_delete_admin ON public.drives;
DROP POLICY IF EXISTS drives_update_ops ON public.drives;
DROP POLICY IF EXISTS drives_update_admin ON public.drives;
DROP POLICY IF EXISTS drives_insert_ops ON public.drives;
DROP POLICY IF EXISTS drives_insert_admin ON public.drives;
DROP POLICY IF EXISTS drives_select_ops ON public.drives;
DROP POLICY IF EXISTS drives_select_admin ON public.drives;
DROP POLICY IF EXISTS drives_select_worker ON public.drives;
DROP POLICY IF EXISTS drives_select_approved_member ON public.drives;
DROP POLICY IF EXISTS society_members_delete_ops ON public.society_members;
DROP POLICY IF EXISTS society_members_update_ops ON public.society_members;
DROP POLICY IF EXISTS society_members_update_admin ON public.society_members;
DROP POLICY IF EXISTS society_members_insert_ops ON public.society_members;
DROP POLICY IF EXISTS society_members_insert_customer_pending ON public.society_members;
DROP POLICY IF EXISTS society_members_select_ops ON public.society_members;
DROP POLICY IF EXISTS society_members_select_admin ON public.society_members;
DROP POLICY IF EXISTS society_members_select_own ON public.society_members;
DROP POLICY IF EXISTS flats_delete_ops ON public.flats;
DROP POLICY IF EXISTS flats_delete_admin ON public.flats;
DROP POLICY IF EXISTS flats_update_ops ON public.flats;
DROP POLICY IF EXISTS flats_update_admin ON public.flats;
DROP POLICY IF EXISTS flats_insert_ops ON public.flats;
DROP POLICY IF EXISTS flats_insert_admin ON public.flats;
DROP POLICY IF EXISTS flats_select_ops ON public.flats;
DROP POLICY IF EXISTS flats_select_admin ON public.flats;
DROP POLICY IF EXISTS flats_select_member ON public.flats;
DROP POLICY IF EXISTS societies_delete_ops ON public.societies;
DROP POLICY IF EXISTS societies_update_ops ON public.societies;
DROP POLICY IF EXISTS societies_update_admin ON public.societies;
DROP POLICY IF EXISTS societies_insert_ops ON public.societies;
DROP POLICY IF EXISTS societies_select_ops ON public.societies;
DROP POLICY IF EXISTS societies_select_admin ON public.societies;
DROP POLICY IF EXISTS societies_select_member ON public.societies;
DROP POLICY IF EXISTS worker_skills_delete_ops ON public.worker_skills;
DROP POLICY IF EXISTS worker_skills_update_ops ON public.worker_skills;
DROP POLICY IF EXISTS worker_skills_insert_ops ON public.worker_skills;
DROP POLICY IF EXISTS worker_skills_select_ops ON public.worker_skills;
DROP POLICY IF EXISTS worker_skills_select_own ON public.worker_skills;
DROP POLICY IF EXISTS services_delete_ops ON public.services;
DROP POLICY IF EXISTS services_update_ops ON public.services;
DROP POLICY IF EXISTS services_insert_ops ON public.services;
DROP POLICY IF EXISTS services_select_authenticated ON public.services;
DROP POLICY IF EXISTS skills_delete_ops ON public.skills;
DROP POLICY IF EXISTS skills_update_ops ON public.skills;
DROP POLICY IF EXISTS skills_insert_ops ON public.skills;
DROP POLICY IF EXISTS skills_select_authenticated ON public.skills;
DROP POLICY IF EXISTS worker_profiles_select_ops ON public.worker_profiles;
DROP POLICY IF EXISTS worker_profiles_select_own ON public.worker_profiles;
DROP POLICY IF EXISTS payout_accounts_select_ops ON public.payout_accounts;
DROP POLICY IF EXISTS payout_accounts_select_own ON public.payout_accounts;
DROP POLICY IF EXISTS device_tokens_delete_own ON public.device_tokens;
DROP POLICY IF EXISTS device_tokens_update_own ON public.device_tokens;
DROP POLICY IF EXISTS device_tokens_insert_own ON public.device_tokens;
DROP POLICY IF EXISTS device_tokens_select_own ON public.device_tokens;
DROP POLICY IF EXISTS users_select_ops ON public.users;
DROP POLICY IF EXISTS users_select_own ON public.users;

DROP TRIGGER IF EXISTS trg_societies_enforce_update_scope ON public.societies;
DROP FUNCTION IF EXISTS public.enforce_societies_update_scope();

REVOKE ALL ON FUNCTION public.is_flat_in_admin_society(uuid) FROM giggs_app;
REVOKE ALL ON FUNCTION public.is_society_member(uuid, boolean) FROM giggs_app;
REVOKE ALL ON FUNCTION public.is_society_admin(uuid) FROM giggs_app;

DROP FUNCTION IF EXISTS public.is_flat_in_admin_society(uuid);
DROP FUNCTION IF EXISTS public.is_society_member(uuid, boolean);
DROP FUNCTION IF EXISTS public.is_society_admin(uuid);
