-- 开通飞书成员的 ICEOS 资料。飞书认证账号与业务资料在同一事务提交。
-- 未分配业务角色、仓库或物流市场的成员只有登录权限。
-- 开户时还没有业务身份，因此只允许函数属主读取普通成员角色并插入启用资料。
DROP POLICY IF EXISTS feishu_provision_operator_role ON public.role;
CREATE POLICY feishu_provision_operator_role ON public.role
 FOR SELECT TO ice_p0_02_owner USING (name='operator');

DROP POLICY IF EXISTS feishu_provision_blank_profile ON public.profiles;
CREATE POLICY feishu_provision_blank_profile ON public.profiles
 FOR INSERT TO ice_p0_02_owner WITH CHECK (
  is_active AND EXISTS (SELECT 1 FROM public.role r WHERE r.id=role_id AND r.name='operator')
 );

SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION p0_02_meta.provision_feishu_profile() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_profile uuid := gen_random_uuid();
 v_system_role uuid;
 v_email text;
 v_name text;
BEGIN
 IF EXISTS (SELECT 1 FROM p0_02_meta.ice_auth_user_map WHERE auth_user_id=NEW."userId") THEN
  RETURN NEW;
 END IF;

 SELECT id INTO STRICT v_system_role FROM public.role WHERE name='operator';
 SELECT email, name INTO STRICT v_email, v_name FROM p0_02_auth."user" WHERE id=NEW."userId";

 INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES (v_profile,v_email,'{}'::jsonb);
 INSERT INTO public.profiles(id,display_name,role_id,is_active)
 VALUES (v_profile,v_name,v_system_role,true);
 INSERT INTO p0_02_meta.ice_auth_user_map(auth_user_id,ice_user_id) VALUES (NEW."userId",v_profile);
 RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION p0_02_meta.provision_feishu_profile() FROM PUBLIC;
RESET ROLE;

CREATE OR REPLACE TRIGGER provision_feishu_profile
 AFTER INSERT ON p0_02_auth.account
 FOR EACH ROW WHEN (NEW."providerId" = 'feishu')
 EXECUTE FUNCTION p0_02_meta.provision_feishu_profile();
