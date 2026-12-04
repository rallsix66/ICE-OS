-- 060 角色菜单权限。现有角色继续沿用海外仓和物流市场授权，新授权默认关闭。
SET ROLE ice_p0_02_owner;

ALTER TABLE catalog.access_role
 ADD COLUMN IF NOT EXISTS can_view_domestic_inventory boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS can_view_domestic_inventory_value boolean NOT NULL DEFAULT false
  CONSTRAINT access_role_domestic_amount_requires_view CHECK (NOT can_view_domestic_inventory_value OR can_view_domestic_inventory),
 ADD COLUMN IF NOT EXISTS can_view_shipment boolean NOT NULL DEFAULT true
  CONSTRAINT access_role_shipment_amount_requires_view CHECK (NOT can_view_shipment_value OR can_view_shipment),
 ADD COLUMN IF NOT EXISTS can_view_catalog boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS can_view_operations boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS can_view_sync boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION catalog.access_role_json(p_role catalog.access_role) RETURNS jsonb
 LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object(
  'roleId',p_role.id,'name',p_role.name,'description',p_role.description,
  'canViewInventory',p_role.can_view_inventory,'canViewAmount',p_role.can_view_amount,
  'canSuggestInventoryMapping',p_role.can_suggest_inventory_mapping,
  'canViewShipmentValue',p_role.can_view_shipment_value,
  'canViewDomesticInventory',p_role.can_view_domestic_inventory,
  'canViewDomesticInventoryValue',p_role.can_view_domestic_inventory_value,
  'canViewShipment',p_role.can_view_shipment,'canViewCatalog',p_role.can_view_catalog,
  'canViewOperations',p_role.can_view_operations,'canViewSync',p_role.can_view_sync,
  'presetKey',p_role.preset_key,'updatedAt',p_role.updated_at)
$$;

CREATE OR REPLACE FUNCTION catalog.access_role_payload(p_profile uuid) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT catalog.access_role_json(r)
 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
 WHERE a.profile_id=p_profile
$$;

CREATE OR REPLACE FUNCTION catalog.require_menu_read(p_menu text) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_profile uuid:=catalog.access_profile_id();
 v_allowed boolean;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.is_active) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF catalog.is_admin() THEN RETURN v_profile; END IF;
 SELECT CASE p_menu
  WHEN 'domesticInventory' THEN r.can_view_domestic_inventory
  WHEN 'catalog' THEN r.can_view_catalog
  WHEN 'operations' THEN r.can_view_operations
  WHEN 'sync' THEN r.can_view_sync
  ELSE false
 END INTO v_allowed
 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
 WHERE a.profile_id=v_profile;
 IF v_allowed IS NOT TRUE THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN v_profile;
END $$;

-- 物流菜单和账号分配的物流市场共同决定可见范围。
CREATE OR REPLACE FUNCTION catalog.require_shipment_read() RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile uuid:=catalog.access_profile_id();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.is_active) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF catalog.is_admin() THEN RETURN v_profile; END IF;
 IF NOT EXISTS(
  SELECT 1 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE a.profile_id=v_profile AND r.can_view_shipment
 ) OR cardinality(catalog.access_member_markets())=0 THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 RETURN v_profile;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_my_inventory_access() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_profile uuid:=catalog.access_profile_id();
 v_active boolean;
 v_admin boolean;
 v_role catalog.access_role;
 v_ids uuid[]:='{}';
 v_markets text[]:='{}';
 v_wh jsonb;
BEGIN
 v_active:=EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.is_active);
 v_admin:=v_active AND catalog.is_admin();
 IF v_admin THEN
  v_ids:=ARRAY(SELECT w.id FROM catalog.inventory_warehouse w WHERE w.status='confirmed');
  v_markets:=ARRAY(SELECT DISTINCT s.market FROM catalog.shipment s
   WHERE s.market IS NOT NULL AND btrim(s.market)<>'' ORDER BY s.market);
 ELSIF v_active THEN
  SELECT r.* INTO v_role
  FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE a.profile_id=v_profile;
  v_ids:=catalog.access_member_warehouse_ids();
  IF v_role.can_view_shipment THEN v_markets:=catalog.access_member_markets(); END IF;
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',w.id,'externalId',w.external_warehouse_id,
   'name',w.external_name,'market',w.market) ORDER BY w.external_warehouse_id),'[]'::jsonb)
 INTO v_wh FROM catalog.inventory_warehouse w WHERE w.id=ANY(v_ids);
 RETURN jsonb_build_object(
  'signedIn',v_active,'isAdmin',v_admin,
  'roleName',CASE WHEN v_admin THEN 'admin' ELSE v_role.name END,
  'canViewInventory',v_admin OR coalesce(v_role.can_view_inventory,false),
  'canViewAmount',v_admin OR coalesce(v_role.can_view_amount,false),
  'canSuggestInventoryMapping',v_admin OR coalesce(v_role.can_suggest_inventory_mapping,false),
  'canViewDomesticInventory',v_admin OR coalesce(v_role.can_view_domestic_inventory,false),
  'canViewDomesticInventoryValue',v_admin OR coalesce(v_role.can_view_domestic_inventory_value,false),
  'canViewCatalog',v_admin OR coalesce(v_role.can_view_catalog,false),
  'canViewOperations',v_admin OR coalesce(v_role.can_view_operations,false),
  'canViewSync',v_admin OR coalesce(v_role.can_view_sync,false),
  'warehouseCount',cardinality(v_ids),'scopeEmpty',cardinality(v_ids)=0,'warehouses',v_wh,
  'canViewShipment',v_admin OR cardinality(v_markets)>0,'shipmentMarkets',to_jsonb(v_markets),
  'canViewShipmentValue',v_admin OR coalesce(v_role.can_view_shipment AND v_role.can_view_shipment_value,false));
END $$;

CREATE OR REPLACE FUNCTION catalog.read_access_roles() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_roles jsonb;
BEGIN
 PERFORM catalog.require_admin();
 SELECT coalesce(jsonb_agg(catalog.access_role_json(r) || jsonb_build_object(
   'accountCount',(SELECT count(*) FROM catalog.account_access a WHERE a.access_role_id=r.id))
  ORDER BY r.created_at,r.name),'[]'::jsonb) INTO v_roles
 FROM catalog.access_role r;
 RETURN jsonb_build_object('roles',v_roles);
END $$;

CREATE OR REPLACE FUNCTION catalog.save_access_role(
 p_role uuid,p_name text,p_description text,
 p_can_view_inventory boolean,p_can_view_amount boolean,
 p_can_suggest_inventory_mapping boolean,p_can_view_shipment_value boolean,
 p_can_view_domestic_inventory boolean,p_can_view_domestic_inventory_value boolean,
 p_can_view_shipment boolean,p_can_view_catalog boolean,p_can_view_operations boolean,p_can_view_sync boolean
) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid:=catalog.require_admin();
 v_name text:=nullif(btrim(coalesce(p_name,'')),'');
 v_desc text:=nullif(btrim(coalesce(p_description,'')),'');
 v_row catalog.access_role;
 v_before jsonb;
 v_after jsonb;
BEGIN
 IF v_name IS NULL THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 IF length(v_name)>20 THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF v_desc IS NOT NULL AND length(v_desc)>200 THEN RAISE EXCEPTION 'ACCESS_ROLE_DESCRIPTION_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF lower(v_name) IN ('admin','管理员') THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_RESERVED' USING ERRCODE='22023'; END IF;
 IF coalesce(p_can_view_amount,false) AND NOT coalesce(p_can_view_inventory,false) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_AMOUNT_REQUIRES_VIEW' USING ERRCODE='22023';
 END IF;
 IF coalesce(p_can_view_domestic_inventory_value,false) AND NOT coalesce(p_can_view_domestic_inventory,false) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_DOMESTIC_AMOUNT_REQUIRES_VIEW' USING ERRCODE='22023';
 END IF;
 IF coalesce(p_can_view_shipment_value,false) AND NOT coalesce(p_can_view_shipment,false) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_SHIPMENT_AMOUNT_REQUIRES_VIEW' USING ERRCODE='22023';
 END IF;
 IF p_role IS NULL THEN
  INSERT INTO catalog.access_role(name,description,can_view_inventory,can_view_amount,
   can_suggest_inventory_mapping,can_view_shipment_value,can_view_domestic_inventory,
   can_view_domestic_inventory_value,can_view_shipment,can_view_catalog,can_view_operations,can_view_sync,created_by)
  VALUES(v_name,v_desc,coalesce(p_can_view_inventory,true),coalesce(p_can_view_amount,false),
   coalesce(p_can_suggest_inventory_mapping,false),coalesce(p_can_view_shipment_value,false),
   coalesce(p_can_view_domestic_inventory,false),coalesce(p_can_view_domestic_inventory_value,false),
   coalesce(p_can_view_shipment,false),coalesce(p_can_view_catalog,false),coalesce(p_can_view_operations,false),
   coalesce(p_can_view_sync,false),v_actor)
  RETURNING * INTO v_row;
 ELSE
  SELECT catalog.access_role_json(r) INTO v_before FROM catalog.access_role r WHERE r.id=p_role;
  UPDATE catalog.access_role r SET name=v_name,description=v_desc,
   can_view_inventory=coalesce(p_can_view_inventory,true),
   can_view_amount=coalesce(p_can_view_amount,false),
   can_suggest_inventory_mapping=coalesce(p_can_suggest_inventory_mapping,false),
   can_view_shipment_value=coalesce(p_can_view_shipment_value,false),
   can_view_domestic_inventory=coalesce(p_can_view_domestic_inventory,false),
   can_view_domestic_inventory_value=coalesce(p_can_view_domestic_inventory_value,false),
   can_view_shipment=coalesce(p_can_view_shipment,false),
   can_view_catalog=coalesce(p_can_view_catalog,false),
   can_view_operations=coalesce(p_can_view_operations,false),
   can_view_sync=coalesce(p_can_view_sync,false),updated_at=now()
  WHERE r.id=p_role RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 END IF;
 v_after:=catalog.access_role_json(v_row);
 PERFORM catalog.inventory_audit_write(v_actor,
  CASE WHEN p_role IS NULL THEN 'access_role_created' ELSE 'access_role_updated' END,
  'access_role:'||v_row.id::text,
  v_after || jsonb_build_object('created',p_role IS NULL,'before',v_before));
 RETURN jsonb_build_object('ok',true,'role',v_after);
END $$;

DROP FUNCTION IF EXISTS catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean);

CREATE OR REPLACE FUNCTION catalog.delete_access_role(p_role uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid:=catalog.require_admin(); v_role catalog.access_role;
BEGIN
 SELECT * INTO v_role FROM catalog.access_role r WHERE r.id=p_role FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.account_access a WHERE a.access_role_id=p_role) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_IN_USE' USING ERRCODE='23503';
 END IF;
 DELETE FROM catalog.access_role WHERE id=p_role;
 PERFORM catalog.inventory_audit_write(v_actor,'access_role_deleted','access_role:'||p_role::text,
  jsonb_build_object('roleId',p_role,'name',v_role.name,'presetKey',v_role.preset_key,
   'before',catalog.access_role_json(v_role)));
 RETURN jsonb_build_object('ok',true,'roleId',p_role);
END $$;

-- 聚水潭快照没有仓库维度，当前只开放整份国内库存的读取。
-- 这些表启用了强制 RLS。守卫放在 RPC，表级读取只给执行该 RPC 的属主。
DO $$
DECLARE v_table text;
BEGIN
 FOREACH v_table IN ARRAY ARRAY['source_observation','observation_batch','decision_evidence','item_current','item_revision'] LOOP
  EXECUTE format('DROP POLICY IF EXISTS role_menu_definer_read ON catalog.%I',v_table);
  EXECUTE format('CREATE POLICY role_menu_definer_read ON catalog.%I FOR SELECT USING (current_user = %L)',
   v_table,'ice_p0_02_owner');
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_domestic_links() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
 PERFORM catalog.require_menu_read('domesticInventory');
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'legacyCandidateId', x.legacy_candidate_id,
   'reviewState', x.review_state,
   'sourceSku', x.source_sku,
   'sourceName', x.source_name,
   'sheet', x.sheet,
   'excelRow', x.excel_row,
   'itemId', x.item_id,
   'iceCode', x.ice_code,
   'itemNameCn', x.item_name_cn
  ) ORDER BY x.legacy_candidate_id),'[]'::jsonb) INTO result
 FROM (
  SELECT DISTINCT ON (o.legacy_candidate_id)
   o.legacy_candidate_id,
   coalesce(r.review_state,o.review_state) AS review_state,
   o.fields->'sku'->>'raw' AS source_sku,
   o.fields->'name'->>'raw' AS source_name,
   o.position->>'sheet' AS sheet,
   CASE WHEN (o.position->>'row') ~ '^[0-9]+$' THEN (o.position->>'row')::integer END AS excel_row,
   coalesce(r.item_id,d.selected_item_id) AS item_id,
   v.ice_code_snapshot AS ice_code,
   v.name_cn AS item_name_cn
  FROM catalog.source_observation o
  JOIN catalog.observation_batch b ON b.id=o.batch_id
  LEFT JOIN catalog.decision_evidence d
   ON d.observation_id=o.id AND d.entry_kind='candidate_snapshot'
  LEFT JOIN LATERAL (
   SELECT dr.id,dr.review_state,dr.item_id
   FROM catalog.domestic_review_decision dr
   WHERE dr.source_observation_id=o.id
   ORDER BY dr.recorded_at DESC,dr.id DESC
   LIMIT 1
  ) r ON true
  LEFT JOIN catalog.item_current c ON c.item_id=coalesce(r.item_id,d.selected_item_id)
  LEFT JOIN catalog.item_revision v ON v.item_id=c.item_id AND v.revision=c.revision
  WHERE o.position->>'sourceRowKey' LIKE 'jushuitan:%'
   AND o.legacy_candidate_id IS NOT NULL
  ORDER BY o.legacy_candidate_id, (r.id IS NOT NULL) DESC, b.recorded_at DESC, o.id
 ) x;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_member_domestic_item_amounts() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_profile uuid:=catalog.require_menu_read('domesticInventory');
 v_amounts jsonb;
BEGIN
 IF NOT catalog.is_admin() AND NOT EXISTS(
  SELECT 1 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE a.profile_id=v_profile AND r.can_view_domestic_inventory_value
 ) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 SELECT coalesce(jsonb_object_agg(c.item_id::text,f.payload),'{}'::jsonb)
 INTO v_amounts
 FROM catalog.item_current c
 JOIN catalog.catalog_item i ON i.id=c.item_id
 JOIN catalog_private.item_financial_revision f
  ON f.item_id=c.item_id AND f.financial_revision=c.financial_revision
 WHERE i.first_release_id IS NOT NULL AND c.item_id IN (
  SELECT (link->>'itemId')::uuid FROM jsonb_array_elements(catalog.read_inventory_domestic_links()) link
  WHERE link->>'reviewState'='manual_selected' AND link->>'itemId' IS NOT NULL
 );
 RETURN v_amounts;
END $$;

REVOKE ALL ON FUNCTION catalog.access_role_json(catalog.access_role) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.require_menu_read(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_member_domestic_item_amounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.require_menu_read(text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_member_domestic_item_amounts() TO ice_p0_02_app_runner;

RESET ROLE;
