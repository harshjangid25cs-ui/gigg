BEGIN;

DO $$
DECLARE
  ops_u   constant uuid := 'aa100000-0000-4000-8000-000000000001'::uuid;
  cust_u  constant uuid := 'aa100000-0000-4000-8000-000000000002'::uuid;
  v_role  text;
  v_ps    public.platform_settings%ROWTYPE;
BEGIN
  INSERT INTO public.users (id, full_name, phone, role) VALUES
    (ops_u, 'WA Ops Admin', '+919866000001', 'super_admin'),
    (cust_u, 'WA Customer', '+919866000002', 'customer');

  -- Owner can insert/read wa_session_files
  INSERT INTO public.wa_session_files (filename, content)
  VALUES ('whatsapp_session.json', 'e30=')
  ON CONFLICT (filename) DO UPDATE SET content = EXCLUDED.content;

  SET LOCAL ROLE giggs_app;

  -- Unset actor and all roles (even super_admin) have ZERO access to wa_session_files via giggs_app
  FOREACH v_role IN ARRAY ARRAY['', 'customer', 'worker', 'society_admin', 'super_admin'] LOOP
    PERFORM pg_catalog.set_config('app.user_id', CASE WHEN v_role = '' THEN '' ELSE ops_u::text END, true);
    PERFORM pg_catalog.set_config('app.role', v_role, true);

    BEGIN
      PERFORM 1 FROM public.wa_session_files;
      RAISE EXCEPTION 'Role % was able to SELECT wa_session_files!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
      INSERT INTO public.wa_session_files (filename, content) VALUES ('hack.json', 'e30=');
      RAISE EXCEPTION 'Role % was able to INSERT wa_session_files!', v_role;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Non-super_admin cannot set wa_otp_template
  PERFORM pg_catalog.set_config('app.user_id', cust_u::text, true);
  PERFORM pg_catalog.set_config('app.role', 'customer', true);
  BEGIN
    PERFORM public.admin_update_platform_settings('{"wa_otp_template":"Hack {{code}}"}'::jsonb);
    RAISE EXCEPTION 'Customer updated wa_otp_template!';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- super_admin can set & clear wa_otp_template and read it via get_system_runtime_settings()
  PERFORM pg_catalog.set_config('app.user_id', ops_u::text, true);
  PERFORM pg_catalog.set_config('app.role', 'super_admin', true);

  v_ps := public.admin_update_platform_settings('{"wa_otp_template":"{{app_name}} OTP: {{code}} ({{ttl_minutes}}m)"}'::jsonb);
  IF v_ps.wa_otp_template <> '{{app_name}} OTP: {{code}} ({{ttl_minutes}}m)' THEN
    RAISE EXCEPTION 'wa_otp_template did not persist';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.get_system_runtime_settings()
    WHERE wa_otp_template = '{{app_name}} OTP: {{code}} ({{ttl_minutes}}m)'
  ) THEN
    RAISE EXCEPTION 'get_system_runtime_settings did not return wa_otp_template';
  END IF;

  v_ps := public.admin_update_platform_settings('{"wa_otp_template":null}'::jsonb);
  IF v_ps.wa_otp_template IS NOT NULL THEN
    RAISE EXCEPTION 'wa_otp_template was not cleared to NULL';
  END IF;
END
$$;

ROLLBACK;
