-- 管理员可以删除没有分配给任何账号的自定义角色，删除前设置留在审计中。
SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.delete_access_role(p_role uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_role catalog.access_role;
BEGIN
 v_actor:=catalog.require_admin();
 SELECT * INTO v_role FROM catalog.access_role r WHERE r.id=p_role FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_role.preset_key IS NOT NULL THEN
  RAISE EXCEPTION 'ACCESS_ROLE_PRESET' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.account_access a WHERE a.access_role_id=p_role) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_IN_USE' USING ERRCODE='23503'; END IF;
 DELETE FROM catalog.access_role WHERE id=p_role;
 PERFORM catalog.inventory_audit_write(v_actor,'access_role_deleted','access_role:'||p_role::text,
  jsonb_build_object('roleId',p_role,'name',v_role.name,'before',jsonb_build_object(
   'name',v_role.name,'description',v_role.description,
   'canViewInventory',v_role.can_view_inventory,'canViewAmount',v_role.can_view_amount,
   'canSuggestInventoryMapping',v_role.can_suggest_inventory_mapping,
   'canViewShipmentValue',v_role.can_view_shipment_value)));
 RETURN jsonb_build_object('ok',true,'roleId',p_role);
END $$;

REVOKE ALL ON FUNCTION catalog.delete_access_role(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.delete_access_role(uuid) TO ice_p0_02_app_runner;

-- 角色变更记录用已保存的名称。旧账号记录按角色 ID 查名称，删除后用删除审计补齐。
CREATE OR REPLACE FUNCTION catalog.read_access_operation_records(p_actor uuid,p_from timestamptz,
 p_to timestamptz,p_search text,p_limit integer,p_offset integer) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_search text; v_limit integer; v_offset integer; v_rows jsonb:='[]'::jsonb;
 v_total integer:=0; v_actors jsonb:='[]'::jsonb;
BEGIN
 PERFORM catalog.require_admin();
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 v_limit:=greatest(1,least(coalesce(p_limit,50),200));
 v_offset:=greatest(0,coalesce(p_offset,0));
 WITH role_names AS (
  SELECT r.id::text AS role_id,r.name FROM catalog.access_role r
  UNION ALL
  SELECT a.detail->>'roleId',a.detail->>'name' FROM catalog.inventory_audit a
  WHERE a.action='access_role_deleted'
 ), base AS (
  SELECT a.id,a.at,a.action,a.actor_id,a.entity_ref,a.detail,
   p.display_name AS actor_name,
   CASE WHEN a.entity_ref LIKE 'access_role:%' THEN
    coalesce(a.detail->>'name',(SELECT r.name FROM role_names r WHERE r.role_id=split_part(a.entity_ref,':',2)))
   WHEN a.entity_ref LIKE 'access_account:%' THEN
    (SELECT pr.display_name FROM public.profiles pr WHERE pr.id=nullif(replace(a.entity_ref,'access_account:',''),'')::uuid)
   ELSE NULL END AS target_name
  FROM catalog.inventory_audit a
  LEFT JOIN public.profiles p ON p.id=a.actor_id
  WHERE a.action LIKE 'access\_%' ESCAPE '\'
 ), filtered AS (
  SELECT b.* FROM base b
  WHERE (p_actor IS NULL OR b.actor_id=p_actor)
   AND (p_from IS NULL OR b.at>=p_from)
   AND (p_to IS NULL OR b.at<p_to)
   AND (v_search IS NULL OR concat_ws(' ',b.action,b.entity_ref,b.target_name,
      b.actor_name,b.detail::text) ILIKE '%'||v_search||'%')
 ), page AS (
  SELECT * FROM filtered ORDER BY at DESC,id DESC LIMIT v_limit OFFSET v_offset
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'id',f.id,'at',f.at,'category','access','action',f.action,
  'actorId',f.actor_id,'actorName',f.actor_name,
  'objectKind','权限设置','objectTitle',coalesce(f.target_name,'未找到目标'),
  'objectRef',f.entity_ref,'detail',
   f.detail||jsonb_build_object(
    'targetKind',CASE WHEN f.action LIKE 'access\_role\_%' ESCAPE '\' THEN 'role' ELSE 'account' END,
    'targetName',coalesce(f.target_name,
      CASE WHEN f.action LIKE 'access\_role\_%' ESCAPE '\' THEN f.detail->>'name' ELSE f.detail->>'displayName' END,
      '未找到目标'),
    'beforeWarehouses',(SELECT coalesce(jsonb_agg(w.external_name ORDER BY w.external_name),'[]'::jsonb)
      FROM jsonb_array_elements_text(coalesce(f.detail->'before'->'warehouseIds','[]'::jsonb)) x
      JOIN catalog.inventory_warehouse w ON w.id=x::uuid),
    'afterWarehouses',(SELECT coalesce(jsonb_agg(w.external_name ORDER BY w.external_name),'[]'::jsonb)
      FROM jsonb_array_elements_text(coalesce(f.detail->'after'->'warehouseIds',
        CASE WHEN f.action='access_account_created' THEN f.detail->'warehouseIds' END,'[]'::jsonb)) x
      JOIN catalog.inventory_warehouse w ON w.id=x::uuid),
    'beforeMarkets',coalesce(f.detail->'before'->'logisticsMarkets','[]'::jsonb),
    'afterMarkets',coalesce(f.detail->'after'->'logisticsMarkets',f.detail->'logisticsMarkets','[]'::jsonb),
    'beforeRoleName',(SELECT r.name FROM role_names r WHERE r.role_id=(f.detail->'before'->>'roleId')),
    'afterRoleName',(SELECT r.name FROM role_names r WHERE r.role_id=coalesce(f.detail->'after'->>'roleId',f.detail->>'roleId')),
    'beforeIsActive',CASE WHEN jsonb_typeof(f.detail->'before')='boolean' THEN f.detail->'before'
      ELSE f.detail->'before'->'isActive' END,
    'afterIsActive',CASE WHEN jsonb_typeof(f.detail->'after')='boolean' THEN f.detail->'after'
      ELSE coalesce(f.detail->'after'->'isActive',f.detail->'isActive') END,
    'permissionBefore',jsonb_build_object(
      'canViewInventory',f.detail->'before'->'canViewInventory',
      'canViewAmount',f.detail->'before'->'canViewAmount',
      'canSuggestInventoryMapping',f.detail->'before'->'canSuggestInventoryMapping',
      'canViewShipmentValue',f.detail->'before'->'canViewShipmentValue'),
    'permissionAfter',jsonb_build_object(
      'canViewInventory',f.detail->'canViewInventory',
      'canViewAmount',f.detail->'canViewAmount',
      'canSuggestInventoryMapping',f.detail->'canSuggestInventoryMapping',
      'canViewShipmentValue',f.detail->'canViewShipmentValue')))
  ORDER BY f.at DESC,f.id DESC),'[]'::jsonb),
  (SELECT count(*)::integer FROM filtered)
 INTO v_rows,v_total FROM page f;
 SELECT coalesce(jsonb_agg(jsonb_build_object('actorId',x.actor_id,'name',coalesce(x.actor_name,'未记录账号'),
   'count',x.c) ORDER BY x.c DESC,x.actor_name),'[]'::jsonb)
 INTO v_actors
 FROM (SELECT b.actor_id,b.actor_name,count(*)::integer AS c FROM (
   SELECT a.actor_id,p.display_name AS actor_name FROM catalog.inventory_audit a
   LEFT JOIN public.profiles p ON p.id=a.actor_id
   WHERE a.action LIKE 'access\_%' ESCAPE '\'
    AND (p_actor IS NULL OR a.actor_id=p_actor)
    AND (p_from IS NULL OR a.at>=p_from)
    AND (p_to IS NULL OR a.at<p_to)) b GROUP BY b.actor_id,b.actor_name) x;
 RETURN jsonb_build_object('rows',v_rows,'total',v_total,'limit',v_limit,'offset',v_offset,
  'actors',v_actors,'readAt',now());
END $$;

RESET ROLE;
