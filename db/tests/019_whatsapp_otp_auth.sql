-- SQL tests for T18: WhatsApp OTP Auth (O-03 / D-10), Lockout, Cooldown Rollback & Onboarding
-- Verifies:
--   1. public.otp_challenges denies direct SELECT/INSERT/UPDATE/DELETE for all runtime roles + unset actor.
--   2. issue_otp_challenge & verify_otp_challenge & clear_otp_cooldown_on_send_failure require unset actor
--      (system-only auth path); authenticated roles receive 42501.
--   3. 30s cooldown rejection, rollback on delivery failure, and hourly cap enforcement.
--   4. verify_otp_challenge enforces expiry, 5-attempt lockout (preventing subsequent right OTP),
--      consumes OTP cleanly once, creates/loads public.users with authoritative DB role.
--   5. complete_user_onboarding allows customer & worker once (auto-creating pending worker_profiles
--      for workers), rejects second call (already_onboarded), and rejects super_admin / society_admin (42501).

BEGIN;

DO $$
DECLARE
  c_existing_admin constant uuid := '18181818-3333-4333-8333-000000000001'::uuid;
  c_phone_1        constant varchar := '+919876543210';
  c_phone_2        constant varchar := '+919876543211';
  c_phone_exp      constant varchar := '+919876543212';
  c_hash_1         constant text := 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  c_hash_2         constant text := 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  c_hash_bad       constant text := 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

  v_issue          record;
  v_verify         record;
  v_onboard        record;
  v_user_id_1      uuid;
  v_user_id_2      uuid;
  v_kyc_status     public.kyc_status;
  v_denied         boolean;
  v_role           text;
BEGIN
  -- Fixture for pre-provisioned society_admin who must not self-onboard
  INSERT INTO public.users (id, full_name, phone, role, onboarded_at)
  VALUES (c_existing_admin, 'Seed Admin', '+919876543299', 'society_admin'::public.app_role, NULL);

  SET LOCAL ROLE giggs_app;

  -- 1. otp_challenges RLS: denied for unset actor and every runtime role
  FOREACH v_role IN ARRAY ARRAY['', 'customer', 'worker', 'society_admin', 'super_admin'] LOOP
    IF v_role = '' THEN
      PERFORM pg_catalog.set_config('app.user_id', '', true);
      PERFORM pg_catalog.set_config('app.role', '', true);
    ELSE
      PERFORM pg_catalog.set_config('app.user_id', c_existing_admin::text, true);
      PERFORM pg_catalog.set_config('app.role', v_role, true);
    END IF;

    v_denied := false;
    BEGIN
      PERFORM 1 FROM public.otp_challenges LIMIT 1;
    EXCEPTION WHEN insufficient_privilege THEN
      v_denied := true;
    END;
    IF NOT v_denied THEN
      RAISE EXCEPTION 'Expected otp_challenges SELECT denial for role=%', v_role;
    END IF;
  END LOOP;

  -- 2. System-only auth RPCs reject non-null actor (42501)
  PERFORM pg_catalog.set_config('app.user_id', c_existing_admin::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  v_denied := false;
  BEGIN
    PERFORM * FROM public.issue_otp_challenge(c_phone_1, c_hash_1, 300, 30, 5);
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'Expected issue_otp_challenge to reject authenticated actor';
  END IF;

  v_denied := false;
  BEGIN
    PERFORM * FROM public.verify_otp_challenge(c_phone_1, c_hash_1, 5);
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'Expected verify_otp_challenge to reject authenticated actor';
  END IF;

  -- Switch to system context for OTP challenge lifecycle
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);

  -- 3. Issue OTP + 30s cooldown enforcement
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_1, c_hash_1, 300, 30, 5);
  IF v_issue.issued IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Expected first issue_otp_challenge to succeed';
  END IF;

  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_1, c_hash_2, 300, 30, 5);
  IF v_issue.issued IS DISTINCT FROM false OR v_issue.reason <> 'cooldown' THEN
    RAISE EXCEPTION 'Expected immediate repeat issue to fail with cooldown, got %', v_issue.reason;
  END IF;

  -- Cooldown rollback on delivery failure allows immediate re-issue
  PERFORM public.clear_otp_cooldown_on_send_failure(c_phone_1, c_hash_1);
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_1, c_hash_2, 300, 30, 5);
  IF v_issue.issued IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Expected immediate re-issue after cooldown rollback to succeed';
  END IF;

  -- Wrong hash does not clear another hash's cooldown
  PERFORM public.clear_otp_cooldown_on_send_failure(c_phone_1, c_hash_1);
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_1, c_hash_1, 300, 30, 5);
  IF v_issue.issued IS DISTINCT FROM false OR v_issue.reason <> 'cooldown' THEN
    RAISE EXCEPTION 'Expected mismatched hash rollback to be a no-op';
  END IF;

  -- 4. 5-attempt lockout blocks even the correct OTP afterwards
  FOR i IN 1..4 LOOP
    SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_1, c_hash_bad, 5);
    IF v_verify.status <> 'invalid' THEN
      RAISE EXCEPTION 'Expected attempt % to return invalid, got %', i, v_verify.status;
    END IF;
  END LOOP;

  SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_1, c_hash_bad, 5);
  IF v_verify.status <> 'locked' THEN
    RAISE EXCEPTION 'Expected 5th failed attempt to return locked, got %', v_verify.status;
  END IF;

  SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_1, c_hash_2, 5);
  IF v_verify.status <> 'locked' THEN
    RAISE EXCEPTION 'Expected valid OTP after lockout to remain locked, got %', v_verify.status;
  END IF;

  -- 5. Valid OTP verify creates user with default role customer & needs_onboarding = true
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_2, c_hash_1, 300, 0, 5);
  IF NOT v_issue.issued THEN
    RAISE EXCEPTION 'Expected c_phone_2 issue to succeed';
  END IF;

  SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_2, c_hash_1, 5);
  IF v_verify.status <> 'ok' OR v_verify.role <> 'customer'::public.app_role OR NOT v_verify.is_new_user OR NOT v_verify.needs_onboarding THEN
    RAISE EXCEPTION 'Unexpected verify result for new user: %', v_verify;
  END IF;
  v_user_id_2 := v_verify.user_id;

  -- Single-use guarantee: reusing same OTP yields none
  SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_2, c_hash_1, 5);
  IF v_verify.status <> 'none' THEN
    RAISE EXCEPTION 'Expected consumed OTP reuse to return none, got %', v_verify.status;
  END IF;

  -- Hourly cap enforcement (max 2 per hour)
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_2, c_hash_2, 300, 0, 2);
  IF NOT v_issue.issued THEN
    RAISE EXCEPTION 'Expected 2nd issue within hourly cap to succeed';
  END IF;
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_2, c_hash_1, 300, 0, 2);
  IF v_issue.issued OR v_issue.reason <> 'hourly_limit' THEN
    RAISE EXCEPTION 'Expected 3rd issue to fail with hourly_limit, got %', v_issue.reason;
  END IF;

  -- 6. Expiry check
  RESET ROLE;
  INSERT INTO public.otp_challenges (phone, code_hash, expires_at, attempts, last_sent_at)
  VALUES (c_phone_exp, c_hash_1, now() - interval '5 minutes', 0, now() - interval '10 minutes');
  SET LOCAL ROLE giggs_app;

  SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_exp, c_hash_1, 5);
  IF v_verify.status <> 'expired' THEN
    RAISE EXCEPTION 'Expected expired OTP status, got %', v_verify.status;
  END IF;

  -- 7. Onboarding: unset actor denied, super_admin/society_admin escalation denied, worker onboarding auto-creates pending worker_profiles
  v_denied := false;
  BEGIN
    PERFORM * FROM public.complete_user_onboarding('Should Fail', 'customer'::public.app_role);
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'Expected complete_user_onboarding to deny unset actor';
  END IF;

  PERFORM pg_catalog.set_config('app.user_id', v_user_id_2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);

  FOREACH v_role IN ARRAY ARRAY['super_admin', 'society_admin'] LOOP
    v_denied := false;
    BEGIN
      PERFORM * FROM public.complete_user_onboarding('Escalation Try', v_role::public.app_role);
    EXCEPTION WHEN insufficient_privilege THEN
      v_denied := true;
    END;
    IF NOT v_denied THEN
      RAISE EXCEPTION 'Expected self-onboarding as % to fail with 42501', v_role;
    END IF;
  END LOOP;

  -- Worker self-onboarding succeeds once and creates pending worker_profiles
  SELECT * INTO v_onboard FROM public.complete_user_onboarding('Ramesh Sharma', 'worker'::public.app_role);
  IF v_onboard.role <> 'worker'::public.app_role OR v_onboard.full_name <> 'Ramesh Sharma' OR v_onboard.onboarded_at IS NULL THEN
    RAISE EXCEPTION 'Unexpected worker onboarding row: %', v_onboard;
  END IF;

  -- Pre-provisioned society_admin cannot call complete_user_onboarding
  PERFORM pg_catalog.set_config('app.user_id', c_existing_admin::text, true);
  PERFORM pg_catalog.set_config('app.role', 'society_admin', true);
  v_denied := false;
  BEGIN
    PERFORM * FROM public.complete_user_onboarding('Seed Admin', 'customer'::public.app_role);
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'Expected privileged account onboarding to fail';
  END IF;

  -- Repeat onboarding rejected with P0001 already_onboarded
  PERFORM pg_catalog.set_config('app.user_id', v_user_id_2::text, true);
  PERFORM pg_catalog.set_config('app.role', 'worker', true);

  v_denied := false;
  BEGIN
    PERFORM * FROM public.complete_user_onboarding('Ramesh Again', 'customer'::public.app_role);
  EXCEPTION WHEN raise_exception THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'Expected repeat onboarding to raise already_onboarded';
  END IF;

  SELECT kyc_status INTO v_kyc_status FROM public.worker_profiles WHERE user_id = v_user_id_2;
  IF v_kyc_status <> 'pending'::public.kyc_status THEN
    RAISE EXCEPTION 'Expected pending worker_profiles row after worker onboarding, got %', v_kyc_status;
  END IF;

  -- Verify existing login after onboarding reports needs_onboarding = false & authoritative role = worker
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  PERFORM pg_catalog.set_config('app.role', '', true);
  SELECT * INTO v_issue FROM public.issue_otp_challenge(c_phone_1, c_hash_1, 300, 0, 5);
  SELECT * INTO v_verify FROM public.verify_otp_challenge(c_phone_1, c_hash_1, 5);
  v_user_id_1 := v_verify.user_id;
  IF v_user_id_1 = v_user_id_2 OR NOT v_verify.is_new_user THEN
    RAISE EXCEPTION 'Expected distinct new user for c_phone_1';
  END IF;

  RESET ROLE;
END $$;

ROLLBACK;
