-- 069 手机号认证与国内供应链角色。既有账号可保留未绑定的手机号。
ALTER TABLE p0_02_auth."user"
 ADD COLUMN IF NOT EXISTS phone text CONSTRAINT auth_user_phone_format CHECK (phone ~ '^1[3-9][0-9]{9}$'),
 ADD COLUMN IF NOT EXISTS "phoneNumberVerified" boolean;
CREATE UNIQUE INDEX IF NOT EXISTS auth_user_phone_unique ON p0_02_auth."user"(phone);

ALTER TABLE public.profiles
 ADD COLUMN IF NOT EXISTS phone text CONSTRAINT profile_phone_format CHECK (phone ~ '^1[3-9][0-9]{9}$'),
 ADD COLUMN IF NOT EXISTS domestic_warehouse_code text;
CREATE UNIQUE INDEX IF NOT EXISTS profile_phone_unique ON public.profiles(phone);

GRANT UPDATE (phone) ON p0_02_auth."user" TO ice_p0_02_owner;

SET ROLE ice_p0_02_owner;

ALTER TABLE catalog.access_role
 ADD COLUMN IF NOT EXISTS can_view_procurement boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS can_view_domestic_dispatch boolean NOT NULL DEFAULT false;

ALTER TABLE catalog.access_role DROP CONSTRAINT IF EXISTS access_role_preset_key_check;
ALTER TABLE catalog.access_role ADD CONSTRAINT access_role_preset_key_check
 CHECK (preset_key IN ('lead','ops','buyer','finance','domestic_warehouse'));

ALTER TABLE catalog.access_role DROP CONSTRAINT IF EXISTS access_role_domestic_warehouse_menus;
ALTER TABLE catalog.access_role ADD CONSTRAINT access_role_domestic_warehouse_menus
 CHECK (preset_key IS DISTINCT FROM 'domestic_warehouse' OR (
  can_view_domestic_dispatch AND NOT (
   can_view_procurement OR can_view_inventory OR can_view_amount OR can_suggest_inventory_mapping
   OR can_view_domestic_inventory OR can_view_domestic_inventory_value OR can_view_shipment
   OR can_view_shipment_value OR can_view_catalog OR can_view_operations OR can_view_sync
  )
 ));

INSERT INTO catalog.access_role (
 preset_key,name,description,can_view_inventory,can_view_domestic_inventory,
 can_view_catalog,can_view_shipment,can_view_procurement,can_view_domestic_dispatch
) VALUES
 ('buyer','采购负责人','明新、大胡使用。',true,true,true,false,true,false),
 ('finance','财务','负责采购开票。',false,false,false,false,true,false),
 ('domestic_warehouse','外协国内仓','广州昕兰仓使用。',false,false,false,false,false,true)
ON CONFLICT (preset_key) WHERE preset_key IS NOT NULL DO NOTHING;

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
  'canViewProcurement',p_role.can_view_procurement,
  'canViewDomesticDispatch',p_role.can_view_domestic_dispatch,
  'presetKey',p_role.preset_key,'updatedAt',p_role.updated_at)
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
  WHEN 'procurement' THEN r.can_view_procurement
  WHEN 'domestic_dispatch' THEN r.can_view_domestic_dispatch AND
   (r.preset_key IS DISTINCT FROM 'domestic_warehouse' OR EXISTS(
    SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.domestic_warehouse_code IS NOT NULL))
  ELSE false
 END INTO v_allowed
 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
 WHERE a.profile_id=v_profile;
 IF v_allowed IS NOT TRUE THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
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
  'canViewProcurement',v_admin OR coalesce(v_role.can_view_procurement,false),
  'canViewDomesticDispatch',v_admin OR coalesce(v_role.can_view_domestic_dispatch AND
    (v_role.preset_key IS DISTINCT FROM 'domestic_warehouse' OR EXISTS(
     SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.domestic_warehouse_code IS NOT NULL)),false),
  'warehouseCount',cardinality(v_ids),'scopeEmpty',cardinality(v_ids)=0,'warehouses',v_wh,
  'canViewShipment',v_admin OR cardinality(v_markets)>0,'shipmentMarkets',to_jsonb(v_markets),
  'canViewShipmentValue',v_admin OR coalesce(v_role.can_view_shipment AND v_role.can_view_shipment_value,false));
END $$;

CREATE OR REPLACE FUNCTION catalog.save_access_role(
 p_role uuid,p_name text,p_description text,
 p_can_view_inventory boolean,p_can_view_amount boolean,
 p_can_suggest_inventory_mapping boolean,p_can_view_shipment_value boolean,
 p_can_view_domestic_inventory boolean,p_can_view_domestic_inventory_value boolean,
 p_can_view_shipment boolean,p_can_view_catalog boolean,p_can_view_operations boolean,p_can_view_sync boolean,
 p_can_view_procurement boolean,p_can_view_domestic_dispatch boolean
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
   can_view_domestic_inventory_value,can_view_shipment,can_view_catalog,can_view_operations,can_view_sync,
   can_view_procurement,can_view_domestic_dispatch,created_by)
  VALUES(v_name,v_desc,coalesce(p_can_view_inventory,true),coalesce(p_can_view_amount,false),
   coalesce(p_can_suggest_inventory_mapping,false),coalesce(p_can_view_shipment_value,false),
   coalesce(p_can_view_domestic_inventory,false),coalesce(p_can_view_domestic_inventory_value,false),
   coalesce(p_can_view_shipment,false),coalesce(p_can_view_catalog,false),coalesce(p_can_view_operations,false),
   coalesce(p_can_view_sync,false),coalesce(p_can_view_procurement,false),
   coalesce(p_can_view_domestic_dispatch,false),v_actor)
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
   can_view_sync=coalesce(p_can_view_sync,false),
   can_view_procurement=coalesce(p_can_view_procurement,false),
   can_view_domestic_dispatch=coalesce(p_can_view_domestic_dispatch,false),updated_at=now()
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

CREATE OR REPLACE FUNCTION catalog.delete_access_role(p_role uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid:=catalog.require_admin(); v_role catalog.access_role;
BEGIN
 SELECT * INTO v_role FROM catalog.access_role r WHERE r.id=p_role FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_role.preset_key IN ('buyer','finance','domestic_warehouse') THEN
  RAISE EXCEPTION 'ACCESS_ROLE_SCM_PRESET' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.account_access a WHERE a.access_role_id=p_role) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_IN_USE' USING ERRCODE='23503';
 END IF;
 DELETE FROM catalog.access_role WHERE id=p_role;
 PERFORM catalog.inventory_audit_write(v_actor,'access_role_deleted','access_role:'||p_role::text,
  jsonb_build_object('roleId',p_role,'name',v_role.name,'presetKey',v_role.preset_key,
   'before',catalog.access_role_json(v_role)));
 RETURN jsonb_build_object('ok',true,'roleId',p_role);
END $$;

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
   p.phone,p.domestic_warehouse_code,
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
      OR coalesce(b.email,'') ILIKE '%'||v_search||'%'
      OR coalesce(b.phone,'') ILIKE '%'||v_search||'%')
   AND (p_role IS NULL OR b.access_role_id=p_role)
   AND (v_status IS NULL OR (b.is_active=(v_status='active')))
 ), page AS (
  SELECT * FROM filtered ORDER BY is_active DESC,display_name,profile_id
   LIMIT v_limit OFFSET v_offset
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'profileId',f.profile_id,'displayName',f.display_name,'email',f.email,
  'phone',f.phone,'domesticWarehouseCode',f.domestic_warehouse_code,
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
  'phone',p.phone,'domesticWarehouseCode',p.domestic_warehouse_code,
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

CREATE OR REPLACE FUNCTION catalog.create_access_account(p_auth_user_id text,p_email text,
 p_display_name text,p_role uuid,p_warehouse_ids uuid[],p_is_active boolean,
 p_markets text[],p_phone text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_name text; v_profile uuid:=gen_random_uuid(); v_system_role uuid;
 v_ids uuid[]; v_markets text[]; v_warehouse text;
BEGIN
 v_actor:=catalog.require_admin();
 v_name:=nullif(btrim(coalesce(p_display_name,'')),'');
 IF v_name IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 IF length(v_name)>60 THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NAME_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF p_auth_user_id IS NULL OR length(btrim(p_auth_user_id))=0 THEN
  RAISE EXCEPTION 'ACCESS_ACCOUNT_AUTH_USER_REQUIRED' USING ERRCODE='22023'; END IF;
 IF p_phone IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_PHONE_INVALID' USING ERRCODE='22023'; END IF;
 IF p_role IS NOT NULL THEN
  SELECT CASE WHEN r.preset_key='domestic_warehouse' THEN 'xinlan' END INTO v_warehouse
  FROM catalog.access_role r WHERE r.id=p_role;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 END IF;
 SELECT r.id INTO v_system_role FROM public.role r WHERE r.name=CASE WHEN p_role IS NULL THEN 'admin' ELSE 'operator' END;
 IF v_system_role IS NULL THEN RAISE EXCEPTION 'ACCESS_SYSTEM_ROLE_MISSING' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM p0_02_meta.ice_auth_user_map m WHERE m.auth_user_id=p_auth_user_id) THEN
  RAISE EXCEPTION 'ACCESS_ACCOUNT_AUTH_USER_TAKEN' USING ERRCODE='22023'; END IF;
 v_ids:=ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_warehouse_ids,'{}'::uuid[])) x
  JOIN catalog.inventory_warehouse w ON w.id=x AND w.status='confirmed');
 v_markets:=catalog.access_market_list(p_markets);
 IF v_warehouse IS NOT NULL OR p_role IS NULL THEN v_ids:='{}'; v_markets:='{}'; END IF;
 UPDATE p0_02_auth."user" SET phone=p_phone WHERE id=p_auth_user_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_AUTH_USER_REQUIRED' USING ERRCODE='22023'; END IF;
 INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES(v_profile,coalesce(p_email,''),'{}'::jsonb);
 INSERT INTO public.profiles(id,display_name,role_id,is_active,phone,domestic_warehouse_code)
  VALUES(v_profile,v_name,v_system_role,coalesce(p_is_active,true),p_phone,v_warehouse);
 INSERT INTO p0_02_meta.ice_auth_user_map(auth_user_id,ice_user_id) VALUES(p_auth_user_id,v_profile);
 IF p_role IS NOT NULL THEN
  INSERT INTO catalog.account_access(profile_id,access_role_id,created_by,updated_by)
   VALUES(v_profile,p_role,v_actor,v_actor);
 END IF;
 INSERT INTO catalog.account_access_warehouse(profile_id,warehouse_id)
  SELECT v_profile,x FROM unnest(v_ids) x;
 INSERT INTO catalog.account_access_market(profile_id,market)
  SELECT v_profile,x FROM unnest(v_markets) x;
 PERFORM catalog.inventory_audit_write(v_actor,'access_account_created','access_account:'||v_profile::text,
  jsonb_build_object('profileId',v_profile,'displayName',v_name,'email',p_email,'roleId',p_role,
   'isActive',coalesce(p_is_active,true),'warehouseIds',to_jsonb(v_ids),'logisticsMarkets',to_jsonb(v_markets)));
 RETURN jsonb_build_object('ok',true,'profileId',v_profile);
END $$;

CREATE OR REPLACE FUNCTION catalog.update_access_account(p_profile uuid,p_display_name text,
 p_role uuid,p_is_active boolean,p_warehouse_ids uuid[],p_markets text[],p_phone text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_name text; v_ids uuid[]; v_markets text[]; v_before jsonb; v_system text;
 v_after_is_active boolean; v_warehouse text; v_phone text;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_profile IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT r.name,p.phone INTO v_system,v_phone FROM public.profiles p JOIN public.role r ON r.id=p.role_id WHERE p.id=p_profile;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_system='admin' AND p_role IS NOT NULL THEN
  RAISE EXCEPTION 'ACCESS_ADMIN_ACCOUNT_IMMUTABLE' USING ERRCODE='42501'; END IF;
 IF p_role IS NOT NULL THEN
  SELECT CASE WHEN r.preset_key='domestic_warehouse' THEN 'xinlan' END INTO v_warehouse
  FROM catalog.access_role r WHERE r.id=p_role;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 END IF;
 IF p_phone IS NULL AND v_phone IS NOT NULL THEN
  RAISE EXCEPTION 'ACCESS_ACCOUNT_PHONE_INVALID' USING ERRCODE='22023'; END IF;
 IF p_phone IS DISTINCT FROM v_phone THEN
  UPDATE p0_02_auth."user" u SET phone=p_phone
  FROM p0_02_meta.ice_auth_user_map m WHERE m.ice_user_id=p_profile AND u.id=m.auth_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_AUTH_USER_REQUIRED' USING ERRCODE='22023'; END IF;
 END IF;
 v_name:=nullif(btrim(coalesce(p_display_name,'')),'');
 IF v_name IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 IF length(v_name)>60 THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NAME_TOO_LONG' USING ERRCODE='22023'; END IF;
 v_ids:=ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_warehouse_ids,'{}'::uuid[])) x
  JOIN catalog.inventory_warehouse w ON w.id=x AND w.status='confirmed');
 v_markets:=catalog.access_market_list(p_markets);
 IF v_warehouse IS NOT NULL THEN v_ids:='{}'; v_markets:='{}'; END IF;
 SELECT jsonb_build_object('displayName',p.display_name,'isActive',p.is_active,
   'roleId',a.access_role_id,
   'warehouseIds',(SELECT coalesce(jsonb_agg(aw.warehouse_id ORDER BY aw.warehouse_id),'[]'::jsonb)
     FROM catalog.account_access_warehouse aw WHERE aw.profile_id=p.id),
   'logisticsMarkets',(SELECT coalesce(jsonb_agg(m.market ORDER BY m.market),'[]'::jsonb)
     FROM catalog.account_access_market m WHERE m.profile_id=p.id))
 INTO v_before FROM public.profiles p
 LEFT JOIN catalog.account_access a ON a.profile_id=p.id WHERE p.id=p_profile;
 UPDATE public.profiles p SET display_name=v_name,phone=p_phone,domestic_warehouse_code=v_warehouse,
   is_active=CASE WHEN v_system='admin' THEN p.is_active ELSE coalesce(p_is_active,p.is_active) END,
   role_id=CASE WHEN p_role IS NULL THEN (SELECT id FROM public.role WHERE name='admin') ELSE p.role_id END,
   updated_at=now() WHERE p.id=p_profile RETURNING p.is_active INTO v_after_is_active;
 IF p_role IS NULL THEN
  DELETE FROM catalog.account_access a WHERE a.profile_id=p_profile;
 ELSE
  INSERT INTO catalog.account_access(profile_id,access_role_id,created_by,updated_by)
   VALUES(p_profile,p_role,v_actor,v_actor)
   ON CONFLICT (profile_id) DO UPDATE SET access_role_id=EXCLUDED.access_role_id,
    updated_at=now(),updated_by=EXCLUDED.updated_by;
  DELETE FROM catalog.account_access_warehouse aw WHERE aw.profile_id=p_profile AND NOT (aw.warehouse_id=ANY(v_ids));
  INSERT INTO catalog.account_access_warehouse(profile_id,warehouse_id)
   SELECT p_profile,x FROM unnest(v_ids) x
   ON CONFLICT (profile_id,warehouse_id) DO NOTHING;
  DELETE FROM catalog.account_access_market m WHERE m.profile_id=p_profile AND NOT (m.market=ANY(v_markets));
  INSERT INTO catalog.account_access_market(profile_id,market)
   SELECT p_profile,x FROM unnest(v_markets) x
   ON CONFLICT (profile_id,market) DO NOTHING;
 END IF;
 PERFORM catalog.inventory_audit_write(v_actor,'access_account_updated','access_account:'||p_profile::text,
  jsonb_build_object('profileId',p_profile,'before',v_before,'after',
   jsonb_build_object('displayName',v_name,'isActive',v_after_is_active,'roleId',p_role,'phoneChanged',p_phone IS DISTINCT FROM v_phone,
    'warehouseIds',to_jsonb(v_ids),'logisticsMarkets',to_jsonb(v_markets))));
 RETURN jsonb_build_object('ok',true,'profileId',p_profile);
END $$;

CREATE OR REPLACE FUNCTION catalog.record_access_password_reset(p_profile uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_name text;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_profile IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT p.display_name INTO v_name
 FROM public.profiles p WHERE p.id=p_profile;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 PERFORM catalog.inventory_audit_write(v_actor,'access_account_password_reset',
  'access_account:'||p_profile::text,
  jsonb_build_object('profileId',p_profile,'displayName',v_name,'action','password_reset'));
 RETURN jsonb_build_object('ok',true,'profileId',p_profile,'at',now());
END $$;

REVOKE ALL ON FUNCTION catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_access_role(uuid,text,text,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean,boolean) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.create_access_account(text,text,text,uuid,uuid[],boolean,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.create_access_account(text,text,text,uuid,uuid[],boolean,text[],text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.update_access_account(uuid,text,uuid,boolean,uuid[],text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.update_access_account(uuid,text,uuid,boolean,uuid[],text[],text) TO ice_p0_02_app_runner;

RESET ROLE;
