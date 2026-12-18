SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.delete_procurement_order(p_order uuid) RETURNS text[]
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_paths text[];
BEGIN
 IF NOT catalog.is_admin() THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS (SELECT 1 FROM catalog.scm_purchase_order WHERE id=p_order) THEN
  RAISE EXCEPTION '采购单不存在' USING ERRCODE='22023';
 END IF;
 SELECT ARRAY(
  SELECT storage_path FROM catalog.scm_purchase_receipt
  WHERE order_id=p_order AND storage_path IS NOT NULL
 ) INTO v_paths;
 UPDATE catalog.scm_domestic_inventory_alert SET reconciled_po_id=NULL WHERE reconciled_po_id=p_order;
 DELETE FROM catalog.scm_purchase_order WHERE id=p_order;
 RETURN v_paths;
END $$;

REVOKE ALL ON FUNCTION catalog.delete_procurement_order(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.delete_procurement_order(uuid) TO ice_p0_02_app_runner;

CREATE OR REPLACE FUNCTION catalog.delete_access_account(p_profile uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 actor uuid:=catalog.require_admin();
 target public.profiles;
 target_is_admin boolean;
 auth_id text;
 mode text:='hard';
BEGIN
 SELECT * INTO target FROM public.profiles WHERE id=p_profile AND deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF actor=p_profile THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_DELETE_SELF' USING ERRCODE='42501'; END IF;
 SELECT EXISTS (SELECT 1 FROM public.role WHERE id=target.role_id AND name='admin') INTO target_is_admin;
 IF target_is_admin AND NOT EXISTS (
  SELECT 1 FROM public.profiles p JOIN public.role r ON r.id=p.role_id
  WHERE r.name='admin' AND p.id<>p_profile AND p.is_active AND p.deleted_at IS NULL
 ) THEN
  RAISE EXCEPTION 'ACCESS_ADMIN_LAST_ACCOUNT' USING ERRCODE='42501';
 END IF;
 DELETE FROM p0_02_meta.ice_auth_user_map WHERE ice_user_id=p_profile RETURNING auth_user_id INTO auth_id;
 -- Better Auth account and session rows cascade from its user row.
 DELETE FROM p0_02_auth."user" WHERE id=auth_id;
 DELETE FROM catalog.account_access WHERE profile_id=p_profile;
 BEGIN
  DELETE FROM public.profiles WHERE id=p_profile;
  DELETE FROM auth.users WHERE id=p_profile;
 EXCEPTION WHEN foreign_key_violation THEN
  mode:='archived';
  UPDATE public.profiles SET is_active=false,phone=NULL,domestic_warehouse_code=NULL,deleted_at=now(),updated_at=now()
   WHERE id=p_profile;
 END;
 PERFORM catalog.inventory_audit_write(actor,'access_account_deleted','access_account:'||p_profile,
  jsonb_build_object('profileId',p_profile,'displayName',target.display_name,'mode',mode));
 RETURN jsonb_build_object('authUserId',auth_id,'mode',mode);
END $$;

REVOKE ALL ON FUNCTION catalog.delete_access_account(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.delete_access_account(uuid) TO ice_p0_02_app_runner;

RESET ROLE;
