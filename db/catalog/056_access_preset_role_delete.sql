-- 预置业务角色与自定义角色共用删除规则。删除审计保留预置标识，避免重复准备时重建。
SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.delete_access_role(p_role uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_role catalog.access_role;
BEGIN
 v_actor:=catalog.require_admin();
 SELECT * INTO v_role FROM catalog.access_role r WHERE r.id=p_role FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.account_access a WHERE a.access_role_id=p_role) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_IN_USE' USING ERRCODE='23503'; END IF;

 DELETE FROM catalog.access_role WHERE id=p_role;
 PERFORM catalog.inventory_audit_write(v_actor,'access_role_deleted','access_role:'||p_role::text,
  jsonb_build_object('roleId',p_role,'name',v_role.name,'presetKey',v_role.preset_key,
   'before',jsonb_build_object(
   'name',v_role.name,'description',v_role.description,
   'canViewInventory',v_role.can_view_inventory,'canViewAmount',v_role.can_view_amount,
   'canSuggestInventoryMapping',v_role.can_suggest_inventory_mapping,
   'canViewShipmentValue',v_role.can_view_shipment_value)));
 RETURN jsonb_build_object('ok',true,'roleId',p_role);
END $$;

REVOKE ALL ON FUNCTION catalog.delete_access_role(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.delete_access_role(uuid) TO ice_p0_02_app_runner;

RESET ROLE;
