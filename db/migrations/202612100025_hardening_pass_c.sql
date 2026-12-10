-- migrate:up

-- ==================== PASS C HARDENING: PAYOUT ONBOARDING, RETENTION, SESSION REVOCATION & LIFECYCLE ====================

-- -------------------- 1. Users token_version & Ops Audit Logs & Payout Holder Name --------------------
ALTER TABLE public.users
  ADD COLUMN token_version integer NOT NULL DEFAULT 1 CHECK (token_version >= 1);

ALTER TABLE public.payout_accounts
  ADD COLUMN account_holder_name varchar(120);

GRANT SELECT (account_holder_name)
  ON public.payout_accounts TO giggs_app;

ALTER TABLE public.jobs
  ADD COLUMN retention_purged_at timestamptz;

CREATE TABLE public.ops_audit_logs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  action        varchar(64) NOT NULL,
  target_table  varchar(64) NOT NULL,
  target_id     uuid,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_ops_audit_logs_created ON public.ops_audit_logs(created_at DESC);
CREATE INDEX idx_ops_audit_logs_actor ON public.ops_audit_logs(actor_user_id, created_at DESC);

ALTER TABLE public.ops_audit_logs OWNER TO giggs_owner;
ALTER TABLE public.ops_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ops_audit_logs FROM PUBLIC, giggs_app, giggs_wa_session;
GRANT SELECT ON TABLE public.ops_audit_logs TO giggs_app;

CREATE POLICY ops_audit_logs_select_ops
  ON public.ops_audit_logs FOR SELECT TO giggs_app
  USING ((select public.app_role()) = 'super_admin' AND (select public.app_user_id()) IS NOT NULL);

-- -------------------- 2. Server-Side Session Revocation & Live Role RPCs --------------------
CREATE OR REPLACE FUNCTION public.verify_live_session_state(
  p_user_id uuid
)
RETURNS TABLE (
  user_id       uuid,
  role          public.app_role,
  token_version integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id uuid := public.app_user_id();
  v_role     text := public.app_role();
BEGIN
  IF p_user_id IS NULL THEN
    RETURN;
  END IF;

  -- Callers may query either via system context (before trusting cookie) or for their own user_id / super_admin
  IF v_actor_id IS NOT NULL AND v_role IS DISTINCT FROM 'super_admin' AND p_user_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'forbidden: cannot inspect another user session state'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT u.id, u.role, u.token_version
    FROM public.users u
   WHERE u.id = p_user_id;
END;
$$;

ALTER FUNCTION public.verify_live_session_state(uuid) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.verify_live_session_state(uuid) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.verify_live_session_state(uuid) TO giggs_app;

CREATE OR REPLACE FUNCTION public.bump_own_token_version()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id uuid := public.app_user_id();
  v_role     text := public.app_role();
  v_next_tv  integer;
BEGIN
  IF v_actor_id IS NULL OR v_role IS NULL THEN
    RAISE EXCEPTION 'forbidden: authenticated actor required' USING ERRCODE = '42501';
  END IF;

  UPDATE public.users u
     SET token_version = u.token_version + 1
   WHERE u.id = v_actor_id
   RETURNING u.token_version INTO v_next_tv;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'user not found: %', v_actor_id USING ERRCODE = 'P0001';
  END IF;

  RETURN v_next_tv;
END;
$$;

ALTER FUNCTION public.bump_own_token_version() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.bump_own_token_version() FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.bump_own_token_version() TO giggs_app;

-- Update admin_set_user_role to verify live super_admin, increment token_version, and log ops audit
CREATE OR REPLACE FUNCTION public.admin_set_user_role(
  p_target_user_id uuid,
  p_role           public.app_role
)
RETURNS public.users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_id  uuid;
  v_role      text;
  v_actor_db  public.app_role;
  v_target    public.users%ROWTYPE;
  v_updated   public.users%ROWTYPE;
BEGIN
  v_actor_id := public.app_user_id();
  v_role     := public.app_role();

  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_actor_db FROM public.users WHERE id = v_actor_id;
  IF NOT FOUND OR v_actor_db IS DISTINCT FROM 'super_admin'::public.app_role THEN
    RAISE EXCEPTION 'forbidden: live super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id IS NULL OR p_role IS NULL THEN
    RAISE EXCEPTION 'validation_failed: target_user_id and role are required'
      USING ERRCODE = 'P0001';
  END IF;

  IF p_target_user_id = v_actor_id AND p_role <> 'super_admin'::public.app_role THEN
    RAISE EXCEPTION 'conflict: cannot demote your own active super_admin account'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_target
    FROM public.users
   WHERE id = p_target_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'user not found: %', p_target_user_id USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.users
     SET role          = p_role,
         token_version = CASE WHEN role IS DISTINCT FROM p_role THEN token_version + 1 ELSE token_version END,
         onboarded_at  = COALESCE(onboarded_at, now())
   WHERE id = p_target_user_id
   RETURNING * INTO v_updated;

  IF p_role = 'worker'::public.app_role THEN
    INSERT INTO public.worker_profiles (user_id)
    VALUES (p_target_user_id)
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  IF v_target.role IS DISTINCT FROM p_role THEN
    INSERT INTO public.ops_audit_logs (actor_user_id, action, target_table, target_id, metadata)
    VALUES (
      v_actor_id,
      'set_user_role',
      'users',
      p_target_user_id,
      jsonb_build_object('from_role', v_target.role, 'to_role', p_role)
    );
  END IF;

  RETURN v_updated;
END;
$$;

ALTER FUNCTION public.admin_set_user_role(uuid, public.app_role) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_set_user_role(uuid, public.app_role) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.admin_set_user_role(uuid, public.app_role) TO giggs_app;

-- Recreate verify_otp_challenge and complete_user_onboarding returning token_version
DROP FUNCTION IF EXISTS public.verify_otp_challenge(varchar, text, int);
CREATE FUNCTION public.verify_otp_challenge(
  p_phone        varchar,
  p_code_hash    text,
  p_max_attempts int DEFAULT 5
)
RETURNS TABLE (
  status           text,
  user_id          uuid,
  role             public.app_role,
  full_name        varchar,
  is_new_user      boolean,
  needs_onboarding boolean,
  token_version    integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_clean_hash  text;
  v_row         public.otp_challenges%ROWTYPE;
  v_user        public.users%ROWTYPE;
  v_now         timestamptz := now();
  v_next_tries  int;
  v_inserted_id uuid;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only auth function' USING ERRCODE = '42501';
  END IF;

  IF p_phone IS NULL OR p_phone !~ '^\+91[6-9][0-9]{9}$' THEN
    RAISE EXCEPTION 'validation_failed: valid Indian E.164 phone required'
      USING ERRCODE = 'P0001';
  END IF;

  v_clean_hash := NULLIF(pg_catalog.btrim(COALESCE(p_code_hash, '')), '');
  IF v_clean_hash IS NULL OR v_clean_hash = '__LOCKED__' THEN
    RAISE EXCEPTION 'validation_failed: valid code_hash required' USING ERRCODE = 'P0001';
  END IF;

  IF p_max_attempts IS NULL OR p_max_attempts <= 0 THEN
    RAISE EXCEPTION 'validation_failed: max_attempts must be positive' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_row
    FROM public.otp_challenges c
   WHERE c.phone = p_phone
   FOR UPDATE;

  IF NOT FOUND OR v_row.code_hash = '' THEN
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false, 1;
    RETURN;
  END IF;

  IF v_row.attempts >= p_max_attempts OR v_row.code_hash = '__LOCKED__' THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false, 1;
    RETURN;
  END IF;

  IF v_row.expires_at < v_now THEN
    UPDATE public.otp_challenges c
       SET code_hash = '',
           attempts  = 0
     WHERE c.phone = p_phone;
    RETURN QUERY SELECT 'expired'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false, 1;
    RETURN;
  END IF;

  IF v_row.code_hash <> v_clean_hash THEN
    v_next_tries := v_row.attempts + 1;
    IF v_next_tries >= p_max_attempts THEN
      UPDATE public.otp_challenges c
         SET attempts  = v_next_tries,
             code_hash = '__LOCKED__'
       WHERE c.phone = p_phone;
      RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false, 1;
      RETURN;
    END IF;

    UPDATE public.otp_challenges c
       SET attempts = v_next_tries
     WHERE c.phone = p_phone;
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::public.app_role, NULL::varchar, false, false, 1;
    RETURN;
  END IF;

  UPDATE public.otp_challenges c
     SET code_hash  = '',
         attempts   = 0,
         expires_at = v_now - interval '1 second'
   WHERE c.phone = p_phone;

  INSERT INTO public.users (full_name, phone, role, onboarded_at)
  VALUES ('Giggs User', p_phone, 'customer'::public.app_role, NULL)
  ON CONFLICT (phone) DO NOTHING
  RETURNING id INTO v_inserted_id;

  SELECT * INTO v_user
    FROM public.users u
   WHERE u.phone = p_phone
   FOR UPDATE;

  RETURN QUERY SELECT
    'ok'::text,
    v_user.id,
    v_user.role,
    v_user.full_name,
    (v_inserted_id IS NOT NULL),
    (v_user.onboarded_at IS NULL),
    v_user.token_version;
END;
$$;

ALTER FUNCTION public.verify_otp_challenge(varchar, text, int) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.verify_otp_challenge(varchar, text, int) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.verify_otp_challenge(varchar, text, int) TO giggs_app;

DROP FUNCTION IF EXISTS public.complete_user_onboarding(varchar, public.app_role);
CREATE FUNCTION public.complete_user_onboarding(
  p_full_name varchar,
  p_role      public.app_role
)
RETURNS TABLE (
  id            uuid,
  full_name     varchar,
  phone         varchar,
  role          public.app_role,
  onboarded_at  timestamptz,
  token_version integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id   uuid;
  v_actor_role text;
  v_clean_name varchar;
  v_user       public.users%ROWTYPE;
  v_updated    public.users%ROWTYPE;
BEGIN
  v_actor_id   := public.app_user_id();
  v_actor_role := public.app_role();

  IF v_actor_id IS NULL OR v_actor_role IS NULL THEN
    RAISE EXCEPTION 'forbidden: authenticated actor required' USING ERRCODE = '42501';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('customer'::public.app_role, 'worker'::public.app_role) THEN
    RAISE EXCEPTION 'forbidden: privileged roles cannot be self-assigned' USING ERRCODE = '42501';
  END IF;

  v_clean_name := pg_catalog.btrim(COALESCE(p_full_name, ''));
  IF pg_catalog.char_length(v_clean_name) < 2 OR pg_catalog.char_length(v_clean_name) > 80 THEN
    RAISE EXCEPTION 'validation_failed: full_name must be between 2 and 80 characters'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_user
    FROM public.users u
   WHERE u.id = v_actor_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'user not found: %', v_actor_id USING ERRCODE = 'P0001';
  END IF;

  IF v_user.role NOT IN ('customer'::public.app_role, 'worker'::public.app_role) THEN
    RAISE EXCEPTION 'forbidden: privileged account cannot onboard as customer or worker'
      USING ERRCODE = '42501';
  END IF;

  IF v_user.onboarded_at IS NOT NULL THEN
    RAISE EXCEPTION 'already_onboarded: onboarding is already completed'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.users u
     SET full_name    = v_clean_name,
         role         = p_role,
         onboarded_at = now()
   WHERE u.id = v_actor_id
   RETURNING * INTO v_updated;

  IF p_role = 'worker'::public.app_role THEN
    INSERT INTO public.worker_profiles (user_id, kyc_status)
    VALUES (v_actor_id, 'pending'::public.kyc_status)
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  RETURN QUERY SELECT
    v_updated.id,
    v_updated.full_name,
    v_updated.phone,
    v_updated.role,
    v_updated.onboarded_at,
    v_updated.token_version;
END;
$$;

ALTER FUNCTION public.complete_user_onboarding(varchar, public.app_role) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.complete_user_onboarding(varchar, public.app_role) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.complete_user_onboarding(varchar, public.app_role) TO giggs_app;


-- -------------------- 3. Payout Accounts Onboarding, Verification & Manual Settlement --------------------
CREATE OR REPLACE FUNCTION public.upsert_my_payout_account(
  p_upi_vpa             text,
  p_account_holder_name text,
  p_account_last4       text DEFAULT NULL
)
RETURNS TABLE (
  id                  uuid,
  user_id             uuid,
  account_type        varchar,
  upi_vpa             varchar,
  account_holder_name varchar,
  account_last4       varchar,
  is_default          boolean,
  is_verified         boolean,
  created_at          timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id     uuid := public.app_user_id();
  v_role         text := public.app_role();
  v_live_role    public.app_role;
  v_clean_vpa    varchar := NULLIF(pg_catalog.btrim(COALESCE(p_upi_vpa, '')), '');
  v_clean_holder varchar := NULLIF(pg_catalog.btrim(COALESCE(p_account_holder_name, '')), '');
  v_clean_last4  varchar := NULLIF(pg_catalog.btrim(COALESCE(p_account_last4, '')), '');
  v_acct_type    varchar;
  v_row          public.payout_accounts%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR v_role NOT IN ('worker', 'society_admin') THEN
    RAISE EXCEPTION 'forbidden: worker or society_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_live_role FROM public.users WHERE id = v_actor_id;
  IF NOT FOUND OR v_live_role::text IS DISTINCT FROM v_role THEN
    RAISE EXCEPTION 'forbidden: live role mismatch' USING ERRCODE = '42501';
  END IF;

  IF v_clean_holder IS NULL OR pg_catalog.char_length(v_clean_holder) < 2 OR pg_catalog.char_length(v_clean_holder) > 120 THEN
    RAISE EXCEPTION 'validation_failed: account_holder_name must be 2..120 characters'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_clean_vpa IS NOT NULL THEN
    IF v_clean_vpa !~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,40}$' THEN
      RAISE EXCEPTION 'validation_failed: invalid UPI VPA format'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_clean_last4 IS NOT NULL AND v_clean_last4 !~ '^[0-9]{4}$' THEN
      RAISE EXCEPTION 'validation_failed: account_last4 must be strictly 4 digits (never store full account number)'
        USING ERRCODE = 'P0001';
    END IF;
    v_acct_type := 'upi';
  ELSIF v_clean_last4 IS NOT NULL THEN
    IF v_clean_last4 !~ '^[0-9]{4}$' THEN
      RAISE EXCEPTION 'validation_failed: account_last4 must be strictly 4 digits (never store full account number)'
        USING ERRCODE = 'P0001';
    END IF;
    v_acct_type := 'bank_account';
  ELSE
    RAISE EXCEPTION 'validation_failed: provide a valid UPI VPA or 4-digit bank account tail'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payout_accounts pa
     SET is_default = false
   WHERE pa.user_id = v_actor_id
     AND pa.is_default = true;

  INSERT INTO public.payout_accounts (
    user_id,
    account_type,
    upi_vpa,
    account_holder_name,
    account_last4,
    is_default,
    is_verified
  ) VALUES (
    v_actor_id,
    v_acct_type,
    v_clean_vpa,
    v_clean_holder,
    v_clean_last4,
    true,
    false
  )
  RETURNING * INTO v_row;

  RETURN QUERY SELECT
    v_row.id,
    v_row.user_id,
    v_row.account_type,
    v_row.upi_vpa,
    v_row.account_holder_name,
    v_row.account_last4,
    v_row.is_default,
    v_row.is_verified,
    v_row.created_at;
END;
$$;

ALTER FUNCTION public.upsert_my_payout_account(text, text, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.upsert_my_payout_account(text, text, text) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.upsert_my_payout_account(text, text, text) TO giggs_app;

CREATE OR REPLACE FUNCTION public.admin_verify_payout_account(
  p_payout_account_id        uuid,
  p_is_verified              boolean,
  p_provider_fund_account_id text DEFAULT NULL
)
RETURNS TABLE (
  id                  uuid,
  user_id             uuid,
  account_type        varchar,
  upi_vpa             varchar,
  account_holder_name varchar,
  account_last4       varchar,
  is_default          boolean,
  is_verified         boolean,
  has_fund_account    boolean,
  created_at          timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id    uuid := public.app_user_id();
  v_role        text := public.app_role();
  v_live_role   public.app_role;
  v_clean_ref   varchar := NULLIF(pg_catalog.btrim(COALESCE(p_provider_fund_account_id, '')), '');
  v_row         public.payout_accounts%ROWTYPE;
  v_updated     public.payout_accounts%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_live_role FROM public.users WHERE id = v_actor_id;
  IF NOT FOUND OR v_live_role IS DISTINCT FROM 'super_admin'::public.app_role THEN
    RAISE EXCEPTION 'forbidden: live super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_payout_account_id IS NULL OR p_is_verified IS NULL THEN
    RAISE EXCEPTION 'validation_failed: payout_account_id and is_verified are required'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_row
    FROM public.payout_accounts pa
   WHERE pa.id = p_payout_account_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout account not found: %', p_payout_account_id
      USING ERRCODE = 'P0001';
  END IF;

  IF v_clean_ref IS NOT NULL AND pg_catalog.char_length(v_clean_ref) > 120 THEN
    RAISE EXCEPTION 'validation_failed: provider_fund_account_id too long'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payout_accounts pa
     SET is_verified              = p_is_verified,
         provider_fund_account_id = COALESCE(v_clean_ref, pa.provider_fund_account_id)
   WHERE pa.id = p_payout_account_id
   RETURNING * INTO v_updated;

  -- Bind any queued payouts waiting for this recipient when verified as default
  IF p_is_verified AND v_updated.is_default THEN
    UPDATE public.payouts py
       SET payout_account_id = v_updated.id
     WHERE py.recipient_user_id = v_updated.user_id
       AND py.payout_account_id IS NULL
       AND py.status = 'queued'::public.payout_status;
  END IF;

  INSERT INTO public.ops_audit_logs (actor_user_id, action, target_table, target_id, metadata)
  VALUES (
    v_actor_id,
    'verify_payout_account',
    'payout_accounts',
    v_updated.id,
    jsonb_build_object(
      'recipient_user_id', v_updated.user_id,
      'is_verified', p_is_verified,
      'has_fund_account', (v_updated.provider_fund_account_id IS NOT NULL)
    )
  );

  RETURN QUERY SELECT
    v_updated.id,
    v_updated.user_id,
    v_updated.account_type,
    v_updated.upi_vpa,
    v_updated.account_holder_name,
    v_updated.account_last4,
    v_updated.is_default,
    v_updated.is_verified,
    (v_updated.provider_fund_account_id IS NOT NULL),
    v_updated.created_at;
END;
$$;

ALTER FUNCTION public.admin_verify_payout_account(uuid, boolean, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_verify_payout_account(uuid, boolean, text) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.admin_verify_payout_account(uuid, boolean, text) TO giggs_app;

CREATE OR REPLACE FUNCTION public.admin_list_payout_accounts()
RETURNS TABLE (
  id                  uuid,
  user_id             uuid,
  full_name           varchar,
  role                public.app_role,
  account_type        varchar,
  upi_vpa             varchar,
  account_holder_name varchar,
  account_last4       varchar,
  is_default          boolean,
  is_verified         boolean,
  has_fund_account    boolean,
  created_at          timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id  uuid := public.app_user_id();
  v_role      text := public.app_role();
  v_live_role public.app_role;
BEGIN
  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_live_role FROM public.users WHERE id = v_actor_id;
  IF NOT FOUND OR v_live_role IS DISTINCT FROM 'super_admin'::public.app_role THEN
    RAISE EXCEPTION 'forbidden: live super_admin role required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    pa.id,
    pa.user_id,
    u.full_name,
    u.role,
    pa.account_type,
    pa.upi_vpa,
    pa.account_holder_name,
    pa.account_last4,
    pa.is_default,
    pa.is_verified,
    (pa.provider_fund_account_id IS NOT NULL) AS has_fund_account,
    pa.created_at
  FROM public.payout_accounts pa
  JOIN public.users u ON u.id = pa.user_id
  ORDER BY pa.is_verified ASC, pa.created_at DESC
  LIMIT 100;
END;
$$;

ALTER FUNCTION public.admin_list_payout_accounts() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_list_payout_accounts() FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.admin_list_payout_accounts() TO giggs_app;

CREATE OR REPLACE FUNCTION public.admin_mark_payout_paid_manually(
  p_payout_id  uuid,
  p_utr_number text
)
RETURNS TABLE (
  id           uuid,
  job_id       uuid,
  status       public.payout_status,
  provider_ref varchar,
  processed_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_actor_id  uuid := public.app_user_id();
  v_role      text := public.app_role();
  v_live_role public.app_role;
  v_clean_utr text := pg_catalog.btrim(COALESCE(p_utr_number, ''));
  v_payout    public.payouts%ROWTYPE;
  v_updated   public.payouts%ROWTYPE;
BEGIN
  IF v_actor_id IS NULL OR v_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'forbidden: super_admin role required' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_live_role FROM public.users WHERE id = v_actor_id;
  IF NOT FOUND OR v_live_role IS DISTINCT FROM 'super_admin'::public.app_role THEN
    RAISE EXCEPTION 'forbidden: live super_admin role required' USING ERRCODE = '42501';
  END IF;

  IF p_payout_id IS NULL OR v_clean_utr !~ '^[0-9]{12}$' THEN
    RAISE EXCEPTION 'validation_failed: valid payout_id and 12-digit UTR required'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_payout
    FROM public.payouts py
   WHERE py.id = p_payout_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout not found: %', p_payout_id USING ERRCODE = 'P0001';
  END IF;

  IF v_payout.status NOT IN ('queued'::public.payout_status, 'processing'::public.payout_status, 'failed'::public.payout_status) THEN
    RAISE EXCEPTION 'conflict: payout status % cannot be manually marked paid', v_payout.status
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.payouts py
     SET status       = 'paid'::public.payout_status,
         provider_ref = 'manual_upi_' || v_clean_utr,
         processed_at = COALESCE(py.processed_at, now())
   WHERE py.id = p_payout_id
   RETURNING * INTO v_updated;

  INSERT INTO public.ops_audit_logs (actor_user_id, action, target_table, target_id, metadata)
  VALUES (
    v_actor_id,
    'mark_payout_paid_manually',
    'payouts',
    v_updated.id,
    jsonb_build_object(
      'job_id', v_updated.job_id,
      'utr_number', v_clean_utr,
      'amount', v_updated.amount
    )
  );

  RETURN QUERY SELECT
    v_updated.id,
    v_updated.job_id,
    v_updated.status,
    v_updated.provider_ref,
    v_updated.processed_at;
END;
$$;

ALTER FUNCTION public.admin_mark_payout_paid_manually(uuid, text) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.admin_mark_payout_paid_manually(uuid, text) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.admin_mark_payout_paid_manually(uuid, text) TO giggs_app;


-- -------------------- 4. System Lifecycle Schedulers & Retention Cleanup --------------------
CREATE OR REPLACE FUNCTION public.expire_stale_jobs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job   record;
  v_count integer := 0;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only expire_stale_jobs' USING ERRCODE = '42501';
  END IF;

  FOR v_job IN
    SELECT id
      FROM public.jobs
     WHERE status IN ('open'::public.job_status, 'queued_for_drive'::public.job_status)
       AND expires_at IS NOT NULL
       AND expires_at <= now()
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM *
      FROM public.transition_job(
        v_job.id,
        'expired'::public.job_status,
        jsonb_build_object('reason', 'expire_stale_jobs')
      );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

ALTER FUNCTION public.expire_stale_jobs() OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.expire_stale_jobs() FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.expire_stale_jobs() TO giggs_app;

CREATE OR REPLACE FUNCTION public.process_worker_no_shows(
  p_arrival_grace_seconds integer DEFAULT 1800
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job   record;
  v_count integer := 0;
  v_next  public.job_status;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only process_worker_no_shows' USING ERRCODE = '42501';
  END IF;

  IF p_arrival_grace_seconds IS NULL OR p_arrival_grace_seconds < 60 OR p_arrival_grace_seconds > 86400 THEN
    RAISE EXCEPTION 'validation_failed: p_arrival_grace_seconds must be between 60 and 86400'
      USING ERRCODE = 'P0001';
  END IF;

  FOR v_job IN
    SELECT id, worker_id, drive_id, expires_at
      FROM public.jobs
     WHERE status = 'assigned'::public.job_status
       AND claimed_at IS NOT NULL
       AND claimed_at + pg_catalog.make_interval(secs => p_arrival_grace_seconds) <= now()
     FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM *
      FROM public.transition_job(
        v_job.id,
        'worker_no_show'::public.job_status,
        jsonb_build_object('reason', 'arrival_grace_elapsed', 'worker_id', v_job.worker_id)
      );

    IF v_job.drive_id IS NULL AND v_job.expires_at IS NOT NULL AND v_job.expires_at > now() THEN
      v_next := 'open'::public.job_status;
    ELSE
      v_next := 'expired'::public.job_status;
    END IF;

    PERFORM *
      FROM public.transition_job(
        v_job.id,
        v_next,
        jsonb_build_object('reason', CASE WHEN v_next = 'open' THEN 'worker_no_show_requeue' ELSE 'worker_no_show_expired' END)
      );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

ALTER FUNCTION public.process_worker_no_shows(integer) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.process_worker_no_shows(integer) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.process_worker_no_shows(integer) TO giggs_app;

CREATE OR REPLACE FUNCTION public.collect_expired_retention_batch(
  p_retention_days integer DEFAULT 90,
  p_limit          integer DEFAULT 50
)
RETURNS TABLE (
  job_id      uuid,
  object_keys text[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only collect_expired_retention_batch' USING ERRCODE = '42501';
  END IF;

  IF p_retention_days IS NULL OR p_retention_days < 1 OR p_retention_days > 3650 THEN
    RAISE EXCEPTION 'validation_failed: p_retention_days must be between 1 and 3650'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY
  SELECT
    j.id,
    ARRAY(
      SELECT DISTINCT k
      FROM (
        SELECT j.before_photo_path AS k
        UNION ALL
        SELECT j.after_photo_path AS k
        UNION ALL
        SELECT pr.photo_path AS k FROM public.price_revisions pr WHERE pr.job_id = j.id
        UNION ALL
        SELECT wc.claim_photo_path AS k FROM public.warranty_claims wc WHERE wc.job_id = j.id
        UNION ALL
        SELECT jm.attachment_path AS k FROM public.job_messages jm WHERE jm.job_id = j.id
        UNION ALL
        SELECT ep.val AS k
          FROM public.disputes d,
               pg_catalog.jsonb_array_elements_text(COALESCE(d.evidence_paths, '[]'::jsonb)) AS ep(val)
         WHERE d.job_id = j.id
      ) keys
      WHERE k IS NOT NULL AND pg_catalog.btrim(k) <> ''
    ) AS object_keys
  FROM public.jobs j
  WHERE j.status = 'closed'::public.job_status
    AND j.retention_purged_at IS NULL
    AND COALESCE(j.warranty_expires_at, j.completed_at, j.created_at) <= now() - pg_catalog.make_interval(days => p_retention_days)
    AND NOT EXISTS (
      SELECT 1 FROM public.disputes d
       WHERE d.job_id = j.id
         AND d.status IN ('open'::public.dispute_status, 'under_review'::public.dispute_status)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.incidents inc
       WHERE inc.job_id = j.id
         AND inc.status <> 'resolved'::public.incident_status
    )
  ORDER BY COALESCE(j.warranty_expires_at, j.completed_at, j.created_at) ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
END;
$$;

ALTER FUNCTION public.collect_expired_retention_batch(integer, integer) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.collect_expired_retention_batch(integer, integer) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.collect_expired_retention_batch(integer, integer) TO giggs_app;

CREATE OR REPLACE FUNCTION public.finalize_expired_retention_batch(
  p_job_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  IF public.app_user_id() IS NOT NULL OR public.app_role() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden: system-only finalize_expired_retention_batch' USING ERRCODE = '42501';
  END IF;

  IF p_job_ids IS NULL OR pg_catalog.array_length(p_job_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;

  WITH eligible AS (
    SELECT j.id
      FROM public.jobs j
     WHERE j.id = ANY(p_job_ids)
       AND j.status = 'closed'::public.job_status
       AND j.retention_purged_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.disputes d
          WHERE d.job_id = j.id
            AND d.status IN ('open'::public.dispute_status, 'under_review'::public.dispute_status)
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.incidents inc
          WHERE inc.job_id = j.id
            AND inc.status <> 'resolved'::public.incident_status
       )
     FOR UPDATE
  ),
  clr_jobs AS (
    UPDATE public.jobs j
       SET before_photo_path   = NULL,
           after_photo_path    = NULL,
           retention_purged_at = now()
      FROM eligible e
     WHERE j.id = e.id
     RETURNING j.id
  ),
  clr_revs AS (
    UPDATE public.price_revisions pr
       SET photo_path = NULL
      FROM eligible e
     WHERE pr.job_id = e.id AND pr.photo_path IS NOT NULL
  ),
  clr_claims AS (
    UPDATE public.warranty_claims wc
       SET claim_photo_path = NULL
      FROM eligible e
     WHERE wc.job_id = e.id AND wc.claim_photo_path IS NOT NULL
  ),
  clr_disputes AS (
    UPDATE public.disputes d
       SET evidence_paths = '[]'::jsonb
      FROM eligible e
     WHERE d.job_id = e.id AND d.evidence_paths IS NOT NULL
  ),
  del_msgs AS (
    DELETE FROM public.job_messages jm
     USING eligible e
     WHERE jm.job_id = e.id
  ),
  clr_inc AS (
    UPDATE public.incidents inc
       SET location = NULL
      FROM eligible e
     WHERE inc.job_id = e.id AND inc.location IS NOT NULL
  )
  SELECT COUNT(*)::integer INTO v_count FROM clr_jobs;

  RETURN v_count;
END;
$$;

ALTER FUNCTION public.finalize_expired_retention_batch(uuid[]) OWNER TO giggs_owner;
REVOKE ALL ON FUNCTION public.finalize_expired_retention_batch(uuid[]) FROM PUBLIC, giggs_wa_session;
GRANT EXECUTE ON FUNCTION public.finalize_expired_retention_batch(uuid[]) TO giggs_app;


-- migrate:down

REVOKE ALL ON FUNCTION public.finalize_expired_retention_batch(uuid[]) FROM giggs_app;
DROP FUNCTION IF EXISTS public.finalize_expired_retention_batch(uuid[]);

REVOKE ALL ON FUNCTION public.collect_expired_retention_batch(integer, integer) FROM giggs_app;
DROP FUNCTION IF EXISTS public.collect_expired_retention_batch(integer, integer);

REVOKE ALL ON FUNCTION public.process_worker_no_shows(integer) FROM giggs_app;
DROP FUNCTION IF EXISTS public.process_worker_no_shows(integer);

REVOKE ALL ON FUNCTION public.expire_stale_jobs() FROM giggs_app;
DROP FUNCTION IF EXISTS public.expire_stale_jobs();

REVOKE ALL ON FUNCTION public.admin_mark_payout_paid_manually(uuid, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.admin_mark_payout_paid_manually(uuid, text);

REVOKE ALL ON FUNCTION public.admin_list_payout_accounts() FROM giggs_app;
DROP FUNCTION IF EXISTS public.admin_list_payout_accounts();

REVOKE ALL ON FUNCTION public.admin_verify_payout_account(uuid, boolean, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.admin_verify_payout_account(uuid, boolean, text);

REVOKE ALL ON FUNCTION public.upsert_my_payout_account(text, text, text) FROM giggs_app;
DROP FUNCTION IF EXISTS public.upsert_my_payout_account(text, text, text);

REVOKE ALL ON FUNCTION public.bump_own_token_version() FROM giggs_app;
DROP FUNCTION IF EXISTS public.bump_own_token_version();

REVOKE ALL ON FUNCTION public.verify_live_session_state(uuid) FROM giggs_app;
DROP FUNCTION IF EXISTS public.verify_live_session_state(uuid);

DROP POLICY IF EXISTS ops_audit_logs_select_ops ON public.ops_audit_logs;
DROP TABLE IF EXISTS public.ops_audit_logs;

ALTER TABLE public.jobs DROP COLUMN IF EXISTS retention_purged_at;
REVOKE SELECT (account_holder_name) ON public.payout_accounts FROM giggs_app;
ALTER TABLE public.payout_accounts DROP COLUMN IF EXISTS account_holder_name;
ALTER TABLE public.users DROP COLUMN IF EXISTS token_version;
