-- 062 飞书管理员预授权（依赖 057）。仅系统维护端配置名单，首次开户时认领。
SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS p0_02_meta.feishu_admin_preauthorization (
  account_id text PRIMARY KEY CHECK (account_id ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  granted_profile_id uuid UNIQUE,
  granted_at timestamptz,
  CHECK ((granted_profile_id IS NULL) = (granted_at IS NULL))
);

REVOKE ALL ON p0_02_meta.feishu_admin_preauthorization FROM PUBLIC,
  ice_p0_02_app_runner, ice_p0_02_auth_runner, ice_p0_02_sync_runner;
RESET ROLE;

DROP POLICY IF EXISTS feishu_provision_admin_role ON public.role;
CREATE POLICY feishu_provision_admin_role ON public.role
  FOR SELECT TO ice_p0_02_owner USING (name = 'admin');

DROP POLICY IF EXISTS feishu_provision_preauthorized_profile ON public.profiles;
CREATE POLICY feishu_provision_preauthorized_profile ON public.profiles
  FOR INSERT TO ice_p0_02_owner WITH CHECK (
    is_active
    AND EXISTS (SELECT 1 FROM public.role r WHERE r.id = profiles.role_id AND r.name = 'admin')
    AND EXISTS (
      SELECT 1 FROM p0_02_meta.feishu_admin_preauthorization a
      WHERE a.granted_profile_id = profiles.id
    )
  );

SET ROLE ice_p0_02_owner;
CREATE OR REPLACE FUNCTION p0_02_meta.provision_feishu_profile() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_profile uuid := gen_random_uuid();
  v_role_name text;
  v_system_role uuid;
  v_email text;
  v_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM p0_02_meta.ice_auth_user_map WHERE auth_user_id = NEW."userId") THEN
    RETURN NEW;
  END IF;

  -- 057 的触发器只接收飞书账号，accountId 由已验证的应用、租户和 open_id 推导。
  UPDATE p0_02_meta.feishu_admin_preauthorization
    SET granted_profile_id = v_profile, granted_at = now()
    WHERE account_id = NEW."accountId" AND granted_profile_id IS NULL;
  v_role_name := CASE WHEN FOUND THEN 'admin' ELSE 'operator' END;

  SELECT id INTO STRICT v_system_role FROM public.role WHERE name = v_role_name;
  SELECT email, name INTO STRICT v_email, v_name FROM p0_02_auth."user" WHERE id = NEW."userId";

  INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES (v_profile, v_email, '{}'::jsonb);
  INSERT INTO public.profiles(id, display_name, role_id, is_active)
  VALUES (v_profile, v_name, v_system_role, true);
  INSERT INTO p0_02_meta.ice_auth_user_map(auth_user_id, ice_user_id) VALUES (NEW."userId", v_profile);
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION p0_02_meta.provision_feishu_profile() FROM PUBLIC;
RESET ROLE;
