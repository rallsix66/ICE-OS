-- 050 权限设置 v2：两项可选角色权限 + 成员 SKU 对应建议 + 操作记录「权限设置」分类。
--
-- 业务口径（2026-11-26 确认）：
--   1. 角色新增两个可独立勾选的权限：
--      can_suggest_inventory_mapping = 提交库存 SKU 对应建议；
--      can_view_shipment_value      = 查看在途货值。
--      库存金额、库存仓库范围、物流市场范围继续分别配置，互不合并。
--   2. 成员可从授权仓的未对应 SKU 提议关联哪款商品；管理员在现有待处理中确认后，
--      才调用既有 confirm_inventory_mapping 正式生效（复用请求簿记、并发版本与审计）。
--   3. 操作记录新增「权限设置」分类，直接复用 inventory_audit 的 access_* 记录；
--      返回角色/账号、增减的权限、仓库名与物流市场，供页面逐项展示。
--   4. 物流市场汇总 v2：在 028/047 基础上补票级 dispatched_text / first_seen_at，
--      供服务端按「发出时间」选价；数量口径与成员市场范围不变。
--
-- 不改 001-049 的业务数据；幂等 CREATE OR REPLACE / IF NOT EXISTS。

SET ROLE ice_p0_02_owner;

-- ---------------------------------------------------------------------------
-- 1. 角色两项新权限
-- ---------------------------------------------------------------------------
ALTER TABLE catalog.access_role ADD COLUMN IF NOT EXISTS can_suggest_inventory_mapping boolean NOT NULL DEFAULT false;
ALTER TABLE catalog.access_role ADD COLUMN IF NOT EXISTS can_view_shipment_value boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION catalog.access_role_payload(p_profile uuid) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT jsonb_build_object('roleId',r.id,'name',r.name,'description',r.description,
   'canViewInventory',r.can_view_inventory,'canViewAmount',r.can_view_amount,
   'canSuggestInventoryMapping',r.can_suggest_inventory_mapping,
   'canViewShipmentValue',r.can_view_shipment_value,'presetKey',r.preset_key)
 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
 WHERE a.profile_id=p_profile
 $$;

CREATE OR REPLACE FUNCTION catalog.require_inventory_suggest() RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile uuid; v_role jsonb;
BEGIN
 v_profile:=catalog.access_profile_id();
 IF v_profile IS NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF catalog.is_admin() THEN RETURN v_profile; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.is_active) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 v_role:=catalog.access_role_payload(v_profile);
 IF v_role IS NULL
  OR NOT coalesce((v_role->>'canViewInventory')::boolean,false)
  OR NOT coalesce((v_role->>'canSuggestInventoryMapping')::boolean,false) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN v_profile;
END $$;

-- 成员权限摘要补两项；管理员恒为 true。
CREATE OR REPLACE FUNCTION catalog.read_my_inventory_access() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile uuid; v_role jsonb; v_admin boolean; v_ids uuid[]; v_wh jsonb;
 v_markets text[];
BEGIN
 v_profile:=catalog.access_profile_id();
 IF v_profile IS NULL OR NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.is_active) THEN
  RETURN jsonb_build_object('signedIn',false,'isAdmin',false,'canViewInventory',false,
   'canViewAmount',false,'canSuggestInventoryMapping',false,'canViewShipmentValue',
   false,'roleName',NULL,'warehouseCount',0,'scopeEmpty',true,'warehouses','[]'::jsonb,
   'canViewShipment',false,'shipmentMarkets','[]'::jsonb);
 END IF;
 v_admin:=catalog.is_admin();
 v_role:=catalog.access_role_payload(v_profile);
 IF v_admin THEN
  v_ids:=ARRAY(SELECT w.id FROM catalog.inventory_warehouse w WHERE w.status='confirmed');
  v_markets:=ARRAY(SELECT DISTINCT s.market FROM catalog.shipment s
   WHERE s.market IS NOT NULL AND btrim(s.market)<>'' ORDER BY s.market);
 ELSE
  v_ids:=catalog.access_member_warehouse_ids();
  v_markets:=catalog.access_member_markets();
 END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',w.id,'externalId',w.external_warehouse_id,
   'name',w.external_name,'market',w.market) ORDER BY w.external_warehouse_id),'[]'::jsonb)
 INTO v_wh FROM catalog.inventory_warehouse w WHERE w.id=ANY(v_ids);
 RETURN jsonb_build_object('signedIn',true,'isAdmin',v_admin,
  'roleName',CASE WHEN v_admin THEN 'admin' ELSE v_role->>'name' END,
  'canViewInventory',v_admin OR coalesce((v_role->>'canViewInventory')::boolean,false),
  'canViewAmount',v_admin OR coalesce((v_role->>'canViewAmount')::boolean,false),
  'canSuggestInventoryMapping',v_admin OR coalesce((v_role->>'canSuggestInventoryMapping')::boolean,false),
  'canViewShipmentValue',v_admin OR coalesce((v_role->>'canViewShipmentValue')::boolean,false),
  'warehouseCount',cardinality(v_ids),'scopeEmpty',cardinality(v_ids)=0,'warehouses',v_wh,
  'canViewShipment',v_admin OR cardinality(v_markets)>0,
  'shipmentMarkets',to_jsonb(v_markets));
END $$;

-- 管理员角色列表/保存：补两项权限；保存时保留 before，供操作记录展示增减。
CREATE OR REPLACE FUNCTION catalog.read_access_roles() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_roles jsonb;
BEGIN
 PERFORM catalog.require_admin();
 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'roleId',r.id,'name',r.name,'description',r.description,
  'canViewInventory',r.can_view_inventory,'canViewAmount',r.can_view_amount,
  'canSuggestInventoryMapping',r.can_suggest_inventory_mapping,
  'canViewShipmentValue',r.can_view_shipment_value,
  'presetKey',r.preset_key,'updatedAt',r.updated_at,
  'accountCount',(SELECT count(*) FROM catalog.account_access a WHERE a.access_role_id=r.id))
  ORDER BY r.created_at,r.name),'[]'::jsonb) INTO v_roles
 FROM catalog.access_role r;
 RETURN jsonb_build_object('roles',v_roles);
END $$;

CREATE OR REPLACE FUNCTION catalog.save_access_role(p_role uuid,p_name text,p_description text,
 p_can_view_inventory boolean,p_can_view_amount boolean,
 p_can_suggest_inventory_mapping boolean,p_can_view_shipment_value boolean) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_name text; v_desc text; v_row catalog.access_role; v_before jsonb;
BEGIN
 v_actor:=catalog.require_admin();
 v_name:=nullif(btrim(coalesce(p_name,'')),'');
 v_desc:=nullif(btrim(coalesce(p_description,'')),'');
 IF v_name IS NULL THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 IF length(v_name)>20 THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF v_desc IS NOT NULL AND length(v_desc)>200 THEN RAISE EXCEPTION 'ACCESS_ROLE_DESCRIPTION_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF lower(v_name) IN ('admin','管理员') THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_RESERVED' USING ERRCODE='22023'; END IF;
 IF coalesce(p_can_view_amount,false) AND NOT coalesce(p_can_view_inventory,false) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_AMOUNT_REQUIRES_VIEW' USING ERRCODE='22023'; END IF;
 IF p_role IS NOT NULL THEN
  SELECT jsonb_build_object('roleId',r.id,'name',r.name,'description',r.description,
   'canViewInventory',r.can_view_inventory,'canViewAmount',r.can_view_amount,
   'canSuggestInventoryMapping',r.can_suggest_inventory_mapping,
   'canViewShipmentValue',r.can_view_shipment_value,
   'presetKey',r.preset_key) INTO v_before
  FROM catalog.access_role r WHERE r.id=p_role;
 END IF;
 IF p_role IS NULL THEN
  INSERT INTO catalog.access_role(name,description,can_view_inventory,can_view_amount,
   can_suggest_inventory_mapping,can_view_shipment_value,created_by)
  VALUES(v_name,v_desc,coalesce(p_can_view_inventory,true),coalesce(p_can_view_amount,false),
   coalesce(p_can_suggest_inventory_mapping,false),coalesce(p_can_view_shipment_value,false),v_actor)
  RETURNING * INTO v_row;
 ELSE
  UPDATE catalog.access_role r SET name=v_name,description=v_desc,
   can_view_inventory=coalesce(p_can_view_inventory,true),
   can_view_amount=coalesce(p_can_view_amount,false),
   can_suggest_inventory_mapping=coalesce(p_can_suggest_inventory_mapping,false),
   can_view_shipment_value=coalesce(p_can_view_shipment_value,false),updated_at=now()
  WHERE r.id=p_role RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 END IF;
 PERFORM catalog.inventory_audit_write(v_actor,
  CASE WHEN p_role IS NULL THEN 'access_role_created' ELSE 'access_role_updated' END,
  'access_role:'||v_row.id::text,
  jsonb_build_object('roleId',v_row.id,'name',v_row.name,'description',v_row.description,
   'canViewInventory',v_row.can_view_inventory,'canViewAmount',v_row.can_view_amount,
   'canSuggestInventoryMapping',v_row.can_suggest_inventory_mapping,
   'canViewShipmentValue',v_row.can_view_shipment_value,
   'presetKey',v_row.preset_key,'created',p_role IS NULL,'before',v_before));
 RETURN jsonb_build_object('ok',true,'role',jsonb_build_object(
  'roleId',v_row.id,'name',v_row.name,'description',v_row.description,
  'canViewInventory',v_row.can_view_inventory,'canViewAmount',v_row.can_view_amount,
  'canSuggestInventoryMapping',v_row.can_suggest_inventory_mapping,
  'canViewShipmentValue',v_row.can_view_shipment_value,
  'presetKey',v_row.preset_key,'updatedAt',v_row.updated_at));
END $$;

DROP FUNCTION IF EXISTS catalog.save_access_role(uuid,text,text,boolean,boolean);

-- 账号行/详情补角色两项权限（只读展示）。
CREATE OR REPLACE FUNCTION catalog.access_account_rows(p_search text,p_role uuid,p_status text,
 p_limit integer,p_offset integer) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_search text; v_status text; v_limit integer; v_offset integer;
 v_total integer:=0; v_rows jsonb:='[]'::jsonb;
BEGIN
 v_actor:=catalog.require_admin();
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 v_status:=nullif(btrim(coalesce(p_status,'')),'');
 v_limit:=greatest(1,least(coalesce(p_limit,50),200));
 v_offset:=greatest(0,coalesce(p_offset,0));
 WITH base AS (
  SELECT p.id AS profile_id,p.display_name,p.is_active,r.name AS system_role,
   coalesce(u.email,lu.email) AS email,
   a.access_role_id,ar.name AS access_role_name,
   ar.can_view_inventory,ar.can_view_amount,
   ar.can_suggest_inventory_mapping,ar.can_view_shipment_value
  FROM public.profiles p
  JOIN public.role r ON r.id=p.role_id
  LEFT JOIN p0_02_meta.ice_auth_user_map m ON m.ice_user_id=p.id
  LEFT JOIN p0_02_auth.user u ON u.id=m.auth_user_id
  LEFT JOIN auth.users lu ON lu.id=p.id
  LEFT JOIN catalog.account_access a ON a.profile_id=p.id
  LEFT JOIN catalog.access_role ar ON ar.id=a.access_role_id
 ), filtered AS (
  SELECT * FROM base b
  WHERE (v_search IS NULL OR b.display_name ILIKE '%'||v_search||'%'
      OR coalesce(b.email,'') ILIKE '%'||v_search||'%')
   AND (p_role IS NULL OR b.access_role_id=p_role)
   AND (v_status IS NULL OR (b.is_active=(v_status='active')))
 ), page AS (
  SELECT * FROM filtered ORDER BY is_active DESC,display_name,profile_id
   LIMIT v_limit OFFSET v_offset
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'profileId',f.profile_id,'displayName',f.display_name,'email',f.email,
  'isActive',f.is_active,'isSystemAdmin',f.system_role='admin',
  'roleId',f.access_role_id,'roleName',CASE WHEN f.system_role='admin' THEN '管理员' ELSE f.access_role_name END,
  'canViewInventory',f.system_role='admin' OR coalesce(f.can_view_inventory,false),
  'canViewAmount',f.system_role='admin' OR coalesce(f.can_view_amount,false),
  'canSuggestInventoryMapping',f.system_role='admin' OR coalesce(f.can_suggest_inventory_mapping,false),
  'canViewShipmentValue',f.system_role='admin' OR coalesce(f.can_view_shipment_value,false),
  'markets',(SELECT coalesce(jsonb_agg(DISTINCT coalesce(w.market,'__unknown__')),'[]'::jsonb)
    FROM catalog.account_access_warehouse aw JOIN catalog.inventory_warehouse w ON w.id=aw.warehouse_id
    WHERE aw.profile_id=f.profile_id),
  'logisticsMarkets',(SELECT coalesce(jsonb_agg(m.market ORDER BY m.market),'[]'::jsonb)
    FROM catalog.account_access_market m WHERE m.profile_id=f.profile_id),
  'warehouseCount',(SELECT count(*) FROM catalog.account_access_warehouse aw WHERE aw.profile_id=f.profile_id))
  ORDER BY f.is_active DESC,f.display_name,f.profile_id),'[]'::jsonb),
  (SELECT count(*)::integer FROM filtered)
 INTO v_rows,v_total FROM page f;
 RETURN jsonb_build_object('total',v_total,'limit',v_limit,'offset',v_offset,'accounts',v_rows);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_access_account(p_profile uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_row jsonb; v_wh jsonb; v_mk jsonb;
BEGIN
 v_actor:=catalog.require_admin();
 SELECT jsonb_build_object('profileId',p.id,'displayName',p.display_name,
  'email',coalesce(u.email,lu.email),
  'authUserId',m.auth_user_id,
  'isActive',p.is_active,'isSystemAdmin',r.name='admin',
  'roleId',a.access_role_id,'roleName',ar.name,
  'canViewInventory',coalesce(ar.can_view_inventory,false),
  'canViewAmount',coalesce(ar.can_view_amount,false),
  'canSuggestInventoryMapping',coalesce(ar.can_suggest_inventory_mapping,false),
  'canViewShipmentValue',coalesce(ar.can_view_shipment_value,false),
  'updatedAt',a.updated_at)
 INTO v_row
 FROM public.profiles p JOIN public.role r ON r.id=p.role_id
 LEFT JOIN p0_02_meta.ice_auth_user_map m ON m.ice_user_id=p.id
 LEFT JOIN p0_02_auth.user u ON u.id=m.auth_user_id
 LEFT JOIN auth.users lu ON lu.id=p.id
 LEFT JOIN catalog.account_access a ON a.profile_id=p.id
 LEFT JOIN catalog.access_role ar ON ar.id=a.access_role_id
 WHERE p.id=p_profile;
 IF v_row IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('warehouseId',w.id,'externalId',w.external_warehouse_id,
  'name',w.external_name,'market',w.market) ORDER BY w.external_warehouse_id),'[]'::jsonb)
 INTO v_wh FROM catalog.account_access_warehouse aw JOIN catalog.inventory_warehouse w ON w.id=aw.warehouse_id
 WHERE aw.profile_id=p_profile;
 SELECT coalesce(jsonb_agg(m.market ORDER BY m.market),'[]'::jsonb)
 INTO v_mk FROM catalog.account_access_market m WHERE m.profile_id=p_profile;
 RETURN v_row||jsonb_build_object('warehouses',v_wh,'logisticsMarkets',v_mk);
END $$;

-- ---------------------------------------------------------------------------
-- 2. 成员 SKU 对应建议
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS catalog.inventory_mapping_suggestion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES catalog.inventory_source_account(id) ON DELETE RESTRICT,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  warehouse_id uuid NOT NULL REFERENCES catalog.inventory_warehouse(id) ON DELETE RESTRICT,
  external_sku text NOT NULL,
  item_id uuid NOT NULL REFERENCES catalog.catalog_item(id) ON DELETE RESTRICT,
  unit text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  submitted_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  review_note text,
  CONSTRAINT inventory_mapping_suggestion_status_check
   CHECK (status IN ('pending','approved','rejected','superseded')),
  CONSTRAINT inventory_mapping_suggestion_sku_check CHECK (length(btrim(external_sku)) BETWEEN 1 AND 200),
  CONSTRAINT inventory_mapping_suggestion_unit_check CHECK (length(btrim(unit)) BETWEEN 1 AND 20),
  CONSTRAINT inventory_mapping_suggestion_reason_check CHECK (length(btrim(reason)) BETWEEN 1 AND 300)
);
CREATE INDEX IF NOT EXISTS inventory_mapping_suggestion_pending
 ON catalog.inventory_mapping_suggestion (account_id,warehouse_id,external_sku)
 WHERE status='pending';
CREATE INDEX IF NOT EXISTS inventory_mapping_suggestion_profile
 ON catalog.inventory_mapping_suggestion (profile_id,submitted_at DESC);

ALTER TABLE catalog.inventory_mapping_suggestion ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.inventory_mapping_suggestion FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS enabled_admin ON catalog.inventory_mapping_suggestion;
CREATE POLICY enabled_admin ON catalog.inventory_mapping_suggestion FOR ALL
 USING (current_user <> 'ice_p0_02_owner' AND catalog.is_admin())
 WITH CHECK (current_user <> 'ice_p0_02_owner' AND catalog.is_admin());
DROP POLICY IF EXISTS suggestion_definer_owner ON catalog.inventory_mapping_suggestion;
CREATE POLICY suggestion_definer_owner ON catalog.inventory_mapping_suggestion FOR ALL
 USING (current_user = 'ice_p0_02_owner') WITH CHECK (current_user = 'ice_p0_02_owner');

-- 成员可提出建议的未对应 SKU：授权仓最新批次里未绑定、且当前没有 confirmed 绑定。
CREATE OR REPLACE FUNCTION catalog.read_my_inventory_suggestion_targets() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile uuid; v_aid uuid; v_admin boolean; v_ids uuid[];
BEGIN
 v_profile:=catalog.require_inventory_suggest();
 v_aid:=catalog.inventory_bound_account_id();
 v_admin:=catalog.is_admin();
 IF NOT v_admin THEN v_ids:=catalog.access_member_warehouse_ids();
 ELSE v_ids:=ARRAY(SELECT w.id FROM catalog.inventory_warehouse w WHERE w.status='confirmed'); END IF;
 IF v_aid IS NULL THEN RETURN jsonb_build_object('warehouses','[]'::jsonb,'rows','[]'::jsonb); END IF;
 RETURN jsonb_build_object(
  'warehouses',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',w.id,'name',w.external_name,
     'market',w.market) ORDER BY w.external_warehouse_id),'[]'::jsonb)
    FROM catalog.inventory_warehouse w WHERE w.id=ANY(v_ids)),
  'rows',(
   WITH latest AS (
    SELECT DISTINCT ON (b.warehouse_id) b.id,b.warehouse_id,b.observation_at
    FROM catalog.inventory_batch b
    WHERE b.warehouse_id=ANY(v_ids)
    ORDER BY b.warehouse_id,b.observation_at DESC,b.published_at DESC,b.id DESC
   )
   SELECT coalesce(jsonb_agg(jsonb_build_object(
     'warehouseId',l.warehouse_id,'warehouseName',w.external_name,'market',w.market,
     'externalSku',br.external_sku,'gtin',br.gtin,'unit',br.unit,
     'onHand',br.on_hand,'warehouseAvailable',br.warehouse_available,
     'observationAt',l.observation_at,
     'suggestion',CASE WHEN s.id IS NULL THEN NULL ELSE jsonb_build_object(
       'suggestionId',s.id,'itemId',s.item_id,'unit',s.unit,'reason',s.reason,
       'memberName',sp.display_name,'submittedAt',s.submitted_at,
       'own',s.profile_id=v_profile) END)
     ORDER BY w.external_warehouse_id,br.excel_row),'[]'::jsonb)
   FROM latest l
   JOIN catalog.inventory_batch_row br ON br.batch_id=l.id
   JOIN catalog.inventory_warehouse w ON w.id=l.warehouse_id
   LEFT JOIN LATERAL (
    SELECT x.* FROM catalog.inventory_mapping_suggestion x
    WHERE x.account_id=v_aid AND x.warehouse_id=l.warehouse_id
      AND x.external_sku=br.external_sku AND x.status='pending'
    ORDER BY x.submitted_at DESC LIMIT 1) s ON true
   LEFT JOIN public.profiles sp ON sp.id=s.profile_id
   WHERE br.item_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM catalog.inventory_sku_mapping m
       WHERE m.account_id=v_aid AND m.warehouse_id=l.warehouse_id
         AND m.external_sku=br.external_sku AND m.status='confirmed')
  ));
END $$;
CREATE OR REPLACE FUNCTION catalog.search_inventory_suggestion_items(p_search text,p_limit integer)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_search text; v_limit integer;
BEGIN
 PERFORM catalog.require_inventory_suggest();
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 IF v_search IS NULL THEN RETURN jsonb_build_object('items','[]'::jsonb); END IF;
 v_limit:=greatest(1,least(coalesce(p_limit,10),20));
 RETURN jsonb_build_object('items',(
  SELECT coalesce(jsonb_agg(jsonb_build_object('itemId',x.item_id,'iceCode',x.ice_code,
    'nameCn',x.name_cn,'specification',x.specification)
    ORDER BY x.ice_code),'[]'::jsonb)
  FROM (
   SELECT c.item_id,c.ice_code,r.name_cn,
    nullif(btrim(coalesce(r.fields->'specification'->>'raw','')),'') AS specification
   FROM catalog.catalog_item_code c
   JOIN catalog.catalog_item i ON i.id=c.item_id
   LEFT JOIN catalog.item_current ic ON ic.item_id=c.item_id
   LEFT JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
   WHERE c.ice_code ILIKE '%'||v_search||'%'
      OR coalesce(r.name_cn,'') ILIKE '%'||v_search||'%'
   ORDER BY c.ice_code LIMIT v_limit) x));
END $$;

CREATE OR REPLACE FUNCTION catalog.submit_inventory_mapping_suggestion(p_warehouse uuid,
 p_external_sku text,p_item uuid,p_unit text,p_reason text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile uuid; v_aid uuid; v_sku text; v_unit text; v_reason text; v_existing catalog.inventory_mapping_suggestion;
 v_id uuid; v_wh catalog.inventory_warehouse;
BEGIN
 v_profile:=catalog.require_inventory_suggest();
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RAISE EXCEPTION 'INVENTORY_ACCOUNT_MISSING' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_wh FROM catalog.inventory_warehouse w WHERE w.id=p_warehouse AND w.account_id=v_aid
  AND (catalog.is_admin() OR w.id=ANY(catalog.access_member_warehouse_ids()));
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023'; END IF;
 v_sku:=nullif(btrim(coalesce(p_external_sku,'')),'');
 v_unit:=nullif(btrim(coalesce(p_unit,'')),'');
 v_reason:=nullif(btrim(coalesce(p_reason,'')),'');
 IF v_sku IS NULL OR v_unit IS NULL OR v_reason IS NULL OR p_item IS NULL THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_INVALID' USING ERRCODE='22023'; END IF;
 IF length(v_unit)>20 OR length(v_reason)>300 THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=p_item) THEN
  RAISE EXCEPTION 'INVENTORY_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(
  SELECT 1 FROM (
   SELECT b.id FROM catalog.inventory_batch b WHERE b.warehouse_id=v_wh.id
   ORDER BY b.observation_at DESC,b.published_at DESC,b.id DESC LIMIT 1) lb
  JOIN catalog.inventory_batch_row br ON br.batch_id=lb.id
  WHERE br.external_sku=v_sku AND br.item_id IS NULL) THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_SKU_NOT_UNMAPPED' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.inventory_sku_mapping m WHERE m.account_id=v_aid
  AND m.warehouse_id=v_wh.id AND m.external_sku=v_sku AND m.status='confirmed') THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_ALREADY_MAPPED' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_existing FROM catalog.inventory_mapping_suggestion s
  WHERE s.account_id=v_aid AND s.warehouse_id=v_wh.id AND s.external_sku=v_sku AND s.status='pending'
  ORDER BY s.submitted_at DESC LIMIT 1 FOR UPDATE;
 IF v_existing.id IS NOT NULL THEN
  IF v_existing.profile_id<>v_profile THEN
   RAISE EXCEPTION 'INVENTORY_SUGGESTION_EXISTS' USING ERRCODE='22023'; END IF;
  UPDATE catalog.inventory_mapping_suggestion s SET item_id=p_item,unit=v_unit,reason=v_reason,submitted_at=now()
   WHERE s.id=v_existing.id RETURNING s.id INTO v_id;
 ELSE
  INSERT INTO catalog.inventory_mapping_suggestion(account_id,profile_id,warehouse_id,external_sku,item_id,unit,reason)
  VALUES(v_aid,v_profile,v_wh.id,v_sku,p_item,v_unit,v_reason) RETURNING id INTO v_id;
 END IF;
 PERFORM catalog.inventory_audit_write(v_profile,'inventory_mapping_suggested','inventory_suggestion:'||v_id::text,
  jsonb_build_object('suggestionId',v_id,'warehouseId',v_wh.id,'warehouseName',v_wh.external_name,
   'externalSku',v_sku,'itemId',p_item,'unit',v_unit,'reason',v_reason));
 RETURN jsonb_build_object('ok',true,'suggestionId',v_id);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_pending_suggestions() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN jsonb_build_object('suggestions',(
  SELECT coalesce(jsonb_agg(jsonb_build_object(
   'suggestionId',s.id,'profileId',s.profile_id,'memberName',p.display_name,
   'warehouseId',s.warehouse_id,'warehouseName',w.external_name,'market',w.market,
   'externalSku',s.external_sku,'itemId',s.item_id,'iceCode',c.ice_code,'nameCn',r.name_cn,
   'unit',s.unit,'reason',s.reason,'submittedAt',s.submitted_at)
   ORDER BY s.submitted_at DESC,s.id),'[]'::jsonb)
  FROM catalog.inventory_mapping_suggestion s
  JOIN public.profiles p ON p.id=s.profile_id
  JOIN catalog.inventory_warehouse w ON w.id=s.warehouse_id
  JOIN catalog.catalog_item_code c ON c.item_id=s.item_id
  LEFT JOIN catalog.item_current ic ON ic.item_id=s.item_id
  LEFT JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  WHERE s.status='pending'));
END $$;

-- 管理员确认/驳回：同意时复用 confirm_inventory_mapping（版本/并发/请求簿记/审计全部沿用）。
CREATE OR REPLACE FUNCTION catalog.decide_inventory_mapping_suggestion(p_request uuid,p_intent text,
 p_suggestion uuid,p_decision text,p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_s catalog.inventory_mapping_suggestion; v_wh_ext text; v_note text;
 v_result jsonb; v_applied integer; v_intent text; v_mapping_status text; v_mapping_version integer;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_request IS NULL OR p_intent IS NULL OR btrim(p_intent)='' THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_REQUEST_REQUIRED' USING ERRCODE='22023'; END IF;
 -- confirm_inventory_mapping 要求 64 位十六进制 intent；这里由建议 + 决定派生，页面无需自己算哈希。
 v_intent:=md5(p_intent||':'||p_suggestion::text)||md5(p_intent||':'||p_suggestion::text||':2');
 IF p_decision NOT IN ('approve','reject') THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_DECISION_INVALID' USING ERRCODE='22023'; END IF;
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 SELECT * INTO v_s FROM catalog.inventory_mapping_suggestion s WHERE s.id=p_suggestion FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_SUGGESTION_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_s.status<>'pending' THEN RAISE EXCEPTION 'INVENTORY_SUGGESTION_ALREADY_DECIDED' USING ERRCODE='22023'; END IF;
 IF p_decision='reject' THEN
  UPDATE catalog.inventory_mapping_suggestion s SET status='rejected',reviewed_at=now(),
   reviewed_by=v_actor,review_note=v_note WHERE s.id=p_suggestion;
  PERFORM catalog.inventory_audit_write(v_actor,'inventory_mapping_suggestion_rejected',
   'inventory_suggestion:'||p_suggestion::text,
   jsonb_build_object('suggestionId',p_suggestion,'warehouseId',v_s.warehouse_id,
    'externalSku',v_s.external_sku,'itemId',v_s.item_id,'note',v_note));
  RETURN jsonb_build_object('ok',true,'status','rejected');
 END IF;
 SELECT external_warehouse_id INTO v_wh_ext FROM catalog.inventory_warehouse w WHERE w.id=v_s.warehouse_id;
 SELECT m.status,m.version INTO v_mapping_status,v_mapping_version
 FROM catalog.inventory_sku_mapping m
 WHERE m.account_id=v_s.account_id AND m.warehouse_id=v_s.warehouse_id AND m.external_sku=v_s.external_sku
 ORDER BY m.version DESC LIMIT 1;
 IF v_mapping_status='confirmed' THEN
  RETURN jsonb_build_object('ok',false,'status','pending','message','该来源 SKU 已有正式对应，请核对现有对应。');
 END IF;
 BEGIN
  v_result:=catalog.confirm_inventory_mapping(p_request,v_intent,jsonb_build_array(jsonb_build_object(
   'externalSku',v_s.external_sku,'warehouseExternalId',v_wh_ext,'itemId',v_s.item_id,
   'unit',v_s.unit,'reason','管理员确认成员建议：'||v_s.reason,'variantKey','default',
   'expectedVersion',v_mapping_version)));
  v_applied:=coalesce((v_result->>'applied')::integer,0);
  IF v_applied<>1 THEN
   RAISE EXCEPTION 'INVENTORY_SUGGESTION_MAPPING_NOT_APPLIED' USING ERRCODE='22023'; END IF;
 EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_note=MESSAGE_TEXT;
  RETURN jsonb_build_object('ok',false,'status','pending','message',v_note);
 END;
 UPDATE catalog.inventory_mapping_suggestion s SET status='approved',reviewed_at=now(),
  reviewed_by=v_actor,review_note=v_note WHERE s.id=p_suggestion;
 PERFORM catalog.inventory_audit_write(v_actor,'inventory_mapping_suggestion_approved',
  'inventory_suggestion:'||p_suggestion::text,
  jsonb_build_object('suggestionId',p_suggestion,'warehouseId',v_s.warehouse_id,
   'externalSku',v_s.external_sku,'itemId',v_s.item_id,'note',v_note,'mappingResult',v_result));
 RETURN jsonb_build_object('ok',true,'status','approved');
END $$;

-- ---------------------------------------------------------------------------
-- 3. 物流市场汇总 v2：补票级发出时间/首次进入时间（价格选价用）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION catalog.read_shipment_market_summary_v2(p_market text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_market text; v_unknown_market boolean:=false; v_source text; v_latest uuid; v_latest_at timestamptz;
 v_markets text[];
BEGIN
 PERFORM catalog.require_shipment_read();
 IF catalog.is_admin() THEN v_markets:=NULL; ELSE v_markets:=catalog.access_member_markets(); END IF;
 v_market:=nullif(btrim(coalesce(p_market,'')),'');
 IF v_market IN('all') THEN v_market:=NULL; END IF;
 IF v_market='__unknown__' THEN v_unknown_market:=true; v_market:=NULL; END IF;
 v_source:=catalog.shipment_current_source_key();
 v_latest:=catalog.shipment_latest_success_snapshot(v_source);
 IF v_latest IS NOT NULL THEN
  SELECT sn.read_finished_at INTO v_latest_at
  FROM catalog.shipment_source_snapshot sn WHERE sn.id=v_latest;
 END IF;
 RETURN (
  WITH scoped AS (
   SELECT s.id AS shipment_id,s.ticket_no,s.purchase_order,s.waybills_text,s.market,s.status_class,
    s.dispatched_text,s.first_seen_at,
    i.id AS item_id,i.product_name_raw,i.shipped_quantity,i.received_quantity,i.receipt_basis,
    i.manual_shipped_quantity,i.product_id,i.association_status,i.sort_index,
    catalog.shipment_manual_quantity_conflict(i.id) AS manual_conflict
   FROM catalog.shipment s
   JOIN catalog.shipment_item i
     ON i.shipment_id=s.id AND i.last_seen_snapshot_id=s.last_seen_snapshot_id
   WHERE (v_latest IS NULL OR s.last_seen_snapshot_id=v_latest)
    AND (v_markets IS NULL OR s.market=ANY(v_markets))
    AND CASE WHEN v_unknown_market THEN s.market IS NULL
      ELSE (v_market IS NULL OR s.market=v_market) END
  )
  SELECT jsonb_build_object(
   'market',v_market,
   'unknownMarket',v_unknown_market,
   'latestReadAt',v_latest_at,
   'snapshotId',v_latest,
   'ticketCount',(SELECT count(DISTINCT x.shipment_id) FROM scoped x),
   'itemCount',(SELECT count(*) FROM scoped x),
   'items',(SELECT coalesce(jsonb_agg(jsonb_build_object(
     'itemId',x.item_id,
     'shipmentId',x.shipment_id,
     'ticketNo',x.ticket_no,
     'purchaseOrder',x.purchase_order,
     'waybillsText',x.waybills_text,
     'market',x.market,
     'statusClass',x.status_class,
     'productId',x.product_id,
     'productNameRaw',x.product_name_raw,
     'associationStatus',x.association_status,
     'shippedQuantity',x.shipped_quantity,
     'receivedQuantity',x.received_quantity,
     'receiptBasis',x.receipt_basis,
     'manualShippedQuantity',x.manual_shipped_quantity,
     'manualConflict',x.manual_conflict,
     'remainingQuantity',CASE WHEN x.manual_conflict OR x.received_quantity IS NULL
        OR x.received_quantity>x.shipped_quantity THEN NULL
       ELSE x.shipped_quantity-x.received_quantity END,
     'remainingState',CASE WHEN x.manual_conflict OR x.received_quantity IS NULL
        OR x.received_quantity>x.shipped_quantity THEN 'pending' ELSE 'known' END,
     'dispatchedText',x.dispatched_text,
     'firstSeenAt',x.first_seen_at)
     ORDER BY x.product_id NULLS LAST,x.ticket_no,x.sort_index,x.item_id),'[]'::jsonb)
    FROM scoped x)
  ));
END $$;

-- ---------------------------------------------------------------------------
-- 4. 操作记录「权限设置」分类（复用 inventory_audit，不写新业务数据）
-- ---------------------------------------------------------------------------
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
 WITH base AS (
  SELECT a.id,a.at,a.action,a.actor_id,a.entity_ref,a.detail,
   p.display_name AS actor_name,
   CASE WHEN a.entity_ref LIKE 'access_role:%' THEN
    (SELECT r.name FROM catalog.access_role r WHERE r.id=nullif(replace(a.entity_ref,'access_role:',''),'')::uuid)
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
    'beforeRoleName',(SELECT r.name FROM catalog.access_role r
      WHERE r.id=nullif(f.detail->'before'->>'roleId','')::uuid),
    'afterRoleName',(SELECT r.name FROM catalog.access_role r
      WHERE r.id=nullif(coalesce(f.detail->'after'->>'roleId',f.detail->>'roleId'),'')::uuid),
    'beforeIsActive',CASE WHEN jsonb_typeof(f.detail->'before')='boolean' THEN f.detail->'before'
      ELSE f.detail->'before'->'isActive' END,
    'afterIsActive',CASE WHEN jsonb_typeof(f.detail->'after')='boolean' THEN f.detail->'after'
      ELSE coalesce(f.detail->'after'->'isActive',f.detail->'isActive') END,
    -- 角色权限：before 可能来自新记录；旧记录没有 before，页面显示「历史未保存」。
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

-- ---------------------------------------------------------------------------
-- 5. 权限
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE catalog.inventory_mapping_suggestion FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;

REVOKE ALL ON FUNCTION catalog.require_inventory_suggest() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_my_inventory_suggestion_targets() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.search_inventory_suggestion_items(text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.submit_inventory_mapping_suggestion(uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_inventory_pending_suggestions() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.decide_inventory_mapping_suggestion(uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_shipment_market_summary_v2(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION catalog.require_inventory_suggest() TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_my_inventory_suggestion_targets() TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.search_inventory_suggestion_items(text,integer) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.submit_inventory_mapping_suggestion(uuid,text,uuid,text,text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_pending_suggestions() TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.decide_inventory_mapping_suggestion(uuid,text,uuid,text,text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_market_summary_v2(text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer) TO ice_p0_02_app_runner;

RESET ROLE;
