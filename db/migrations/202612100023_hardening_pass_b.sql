-- migrate:up

-- ==================== PASS B HARDENING: RATE LIMITING, WA ROLE & PAYMENT PRIVACY ====================
-- 1. Zero-cost Postgres fixed-window rate limiting: public.rate_limit_buckets (RLS enabled,
--    zero giggs_app direct access) + SECURITY DEFINER public.check_rate_limit().
-- 2. Dedicated least-privilege role giggs_wa_session granted ONLY SELECT/INSERT/UPDATE/DELETE
--    on public.wa_session_files (zero access to users, payments, jobs, or otp_challenges).
-- 3. DB-layer payment privacy: narrow payments_select_party strictly to customer so workers cannot
--    read payer_vpa / utr_number / upi_rejection_reason on public.payments, and expose an
--    amounts-only security_barrier view public.worker_job_payments matching docs/SECURITY.md.

-- -------------------- 1. Postgres Fixed-Window Rate Limiting --------------------
CREATE TABLE public.rate_limit_buckets (
  bucket            text PRIMARY KEY CHECK (char_length(btrim(bucket)) > 0 AND char_length(bucket) <= 256),
  window_started_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  hit_count         integer NOT NULL DEFAULT 1 CHECK (hit_count >= 1)
);

ALTER TABLE public.rate_limit_buckets OWNER TO giggs_owner;
ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM PUBLIC, giggs_app;

CREATE OR REPLACE FUNCTION public.check_rate_limit(
  p_bucket         text,
  p_limit          integer,
  p_window_seconds integer
)
RETURNS TABLE (
  allowed             boolean,
  remaining           integer,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean_bucket text := NULLIF(pg_catalog.btrim(COALESCE(p_bucket, '')), '');
  v_now          timestamptz := pg_catalog.clock_timestamp();
  v_row          public.rate_limit_buckets%ROWTYPE;
  v_retry        integer;
BEGIN
  IF v_clean_bucket IS NULL OR pg_catalog.char_length(v_clean_bucket) > 256 THEN
    RAISE EXCEPTION 'validation_failed: invalid rate-limit bucket'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100000 THEN
    RAISE EXCEPTION 'validation_failed: p_limit must be between 1 and 100000'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_window_seconds IS NULL OR p_window_seconds < 1 OR p_window_seconds > 86400 THEN
    RAISE EXCEPTION 'validation_failed: p_window_seconds must be between 1 and 86400'
      USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.rate_limit_buckets AS rlb (bucket, window_started_at, hit_count)
  VALUES (v_clean_bucket, v_now, 1)
  ON CONFLICT (bucket) DO UPDATE
    SET
      window_started_at = CASE
        WHEN v_now >= rlb.window_started_at + pg_catalog.make_interval(secs => p_window_seconds)
          THEN v_now
        ELSE rlb.window_started_at
      END,
      hit_count = CASE
        WHEN v_now >= rlb.window_started_at + pg_catalog.make_interval(secs => p_window_seconds)
          THEN 1
        ELSE LEAST(rlb.hit_count + 1, p_limit + 1)
      END
  RETURNING * INTO v_row;

  IF v_row.hit_count <= p_limit THEN
    RETURN QUERY SELECT true, (p_limit - v_row.hit_count)::integer, 0;
  ELSE
    v_retry := GREATEST(
      1,
      CEIL(
        EXTRACT(EPOCH FROM (
          (v_row.window_started_at + pg_catalog.make_interval(secs => p_window_seconds)) - v_now
        ))
      )::integer
    );
    RETURN QUERY SELECT false, 0, v_retry;
  END IF;
END;
$$;

ALTER FUNCTION public.check_rate_limit(text, integer, integer) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.check_rate_limit(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(text, integer, integer) TO giggs_app;


-- -------------------- 2. Least-Privilege WhatsApp Session DB Role --------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'giggs_wa_session') THEN
    CREATE ROLE giggs_wa_session NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

ALTER ROLE giggs_wa_session WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;

DO $$
BEGIN
  EXECUTE format('GRANT giggs_wa_session TO %I', CURRENT_USER);
END
$$;

GRANT USAGE ON SCHEMA public TO giggs_wa_session;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM giggs_wa_session;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM giggs_wa_session;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM giggs_wa_session;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.wa_session_files TO giggs_wa_session;

DROP POLICY IF EXISTS wa_session_files_worker_all ON public.wa_session_files;
CREATE POLICY wa_session_files_worker_all
  ON public.wa_session_files
  FOR ALL
  TO giggs_wa_session
  USING (true)
  WITH CHECK (true);


-- -------------------- 3. DB-Layer Payment Privacy for Workers --------------------
DROP POLICY IF EXISTS payments_select_party ON public.payments;
CREATE POLICY payments_select_party
  ON public.payments FOR SELECT TO giggs_app
  USING (
    (select public.app_role()) = 'customer'
    AND EXISTS (
      SELECT 1
      FROM public.jobs j
      WHERE j.id = payments.job_id
        AND j.customer_id = (select public.app_user_id())
    )
  );

CREATE OR REPLACE VIEW public.worker_job_payments
WITH (security_barrier = true)
AS
SELECT
  p.id,
  p.job_id,
  p.attempt_number,
  p.total_amount,
  p.worker_share_bps,
  p.warranty_hold_bps,
  p.platform_fee_bps,
  p.worker_initial_payout,
  p.warranty_hold_amount,
  p.platform_gross_fee,
  p.payment_method,
  p.upi_adjustment_amount,
  p.status,
  p.created_at
FROM public.payments p
JOIN public.jobs j ON j.id = p.job_id
WHERE
  (select public.app_user_id()) IS NOT NULL
  AND (
    (select public.app_role()) = 'super_admin'
    OR (
      (select public.app_role()) = 'worker'
      AND (
        j.worker_id = (select public.app_user_id())
        OR public.is_rework_worker_for_job(j.id)
      )
    )
  );

ALTER VIEW public.worker_job_payments OWNER TO giggs_owner;
REVOKE ALL ON public.worker_job_payments FROM PUBLIC, giggs_app, giggs_wa_session;
GRANT SELECT ON public.worker_job_payments TO giggs_app;


-- migrate:down

REVOKE SELECT ON public.worker_job_payments FROM giggs_app;
DROP VIEW IF EXISTS public.worker_job_payments;

DROP POLICY IF EXISTS payments_select_party ON public.payments;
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

DROP POLICY IF EXISTS wa_session_files_worker_all ON public.wa_session_files;
REVOKE ALL ON TABLE public.wa_session_files FROM giggs_wa_session;
REVOKE USAGE ON SCHEMA public FROM giggs_wa_session;

REVOKE ALL ON FUNCTION public.check_rate_limit(text, integer, integer) FROM PUBLIC, giggs_app;
DROP FUNCTION IF EXISTS public.check_rate_limit(text, integer, integer);
DROP TABLE IF EXISTS public.rate_limit_buckets;
