-- Permissions v3 core.
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
GRANT DELETE ON public.profiles, auth.users TO ice_p0_02_owner;
GRANT SELECT (id,email) ON auth.users TO ice_p0_02_owner;
GRANT DELETE ON p0_02_auth."user" TO ice_p0_02_owner;

SET ROLE ice_p0_02_owner;

ALTER TABLE catalog.access_role
 ADD COLUMN IF NOT EXISTS role_type text NOT NULL DEFAULT 'internal' CHECK (role_type IN ('internal','domestic_warehouse','factory')),
 ADD COLUMN IF NOT EXISTS permissions text[] NOT NULL DEFAULT '{}',
 ADD COLUMN IF NOT EXISTS overseas_scope text NOT NULL DEFAULT 'assigned' CHECK (overseas_scope IN ('all','assigned')),
 ADD COLUMN IF NOT EXISTS logistics_scope text NOT NULL DEFAULT 'assigned' CHECK (logistics_scope IN ('all','assigned')),
 ADD COLUMN IF NOT EXISTS procurement_scope text NOT NULL DEFAULT 'assigned' CHECK (procurement_scope IN ('all','assigned','factory')),
 ADD COLUMN IF NOT EXISTS dispatch_scope text NOT NULL DEFAULT 'all' CHECK (dispatch_scope IN ('all','warehouse')),
 ADD COLUMN IF NOT EXISTS migrated_v3 boolean NOT NULL DEFAULT false;

ALTER TABLE catalog.access_role DROP CONSTRAINT IF EXISTS access_role_preset_key_check;
ALTER TABLE catalog.access_role ADD CONSTRAINT access_role_preset_key_check
 CHECK (preset_key IN ('lead','ops','buyer','finance','domestic_warehouse','factory'));
ALTER TABLE catalog.access_role DROP CONSTRAINT IF EXISTS access_role_domestic_warehouse_menus;

CREATE TABLE IF NOT EXISTS catalog.scm_domestic_warehouse (
 code text PRIMARY KEY, name text NOT NULL, is_active boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO catalog.scm_domestic_warehouse(code,name) VALUES ('xinlan','广州昕兰仓') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS catalog.access_role_warehouse (
 access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE,
 warehouse_id uuid NOT NULL REFERENCES catalog.inventory_warehouse(id) ON DELETE CASCADE,
 PRIMARY KEY (access_role_id,warehouse_id)
);

CREATE TABLE IF NOT EXISTS catalog.access_role_market (
 access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE,
 market text NOT NULL CHECK (btrim(market) <> ''),
 PRIMARY KEY (access_role_id,market)
);

CREATE TABLE IF NOT EXISTS catalog.access_role_domestic_warehouse (
 access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE,
 warehouse_code text NOT NULL REFERENCES catalog.scm_domestic_warehouse(code),
 PRIMARY KEY (access_role_id,warehouse_code)
);

CREATE TABLE IF NOT EXISTS catalog.access_role_factory (
 access_role_id uuid NOT NULL REFERENCES catalog.access_role(id) ON DELETE CASCADE,
 factory_name text NOT NULL CHECK (btrim(factory_name) <> ''),
 PRIMARY KEY (access_role_id,factory_name)
);
ALTER TABLE catalog.scm_domestic_warehouse ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.access_role_warehouse ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.access_role_market ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.access_role_domestic_warehouse ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.access_role_factory ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION catalog.validate_access_role_v3(
 p_role_type text, p_permissions text[], p_overseas_scope text, p_logistics_scope text,
 p_procurement_scope text, p_dispatch_scope text
) RETURNS void LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF (p_role_type IN ('internal','domestic_warehouse','factory')
  AND p_overseas_scope IN ('all','assigned') AND p_logistics_scope IN ('all','assigned')
  AND p_procurement_scope IN ('all','assigned','factory') AND p_dispatch_scope IN ('all','warehouse')
  AND (p_role_type='factory')=(p_procurement_scope='factory')
  AND (p_role_type='internal' OR (p_overseas_scope='assigned' AND p_logistics_scope='assigned'))
  AND (p_role_type<>'domestic_warehouse' OR p_dispatch_scope='warehouse')
  AND (p_role_type<>'factory' OR p_dispatch_scope='all')
  AND (p_role_type<>'domestic_warehouse' OR p_procurement_scope='assigned')) IS NOT TRUE
  OR EXISTS (
   SELECT 1 FROM unnest(p_permissions) AS requested(code)
   WHERE NOT EXISTS (
    SELECT 1 FROM (VALUES
     ('overview.view',NULL,ARRAY['internal']),
     ('catalog.view',NULL,ARRAY['internal','domestic_warehouse','factory']),
     ('catalog.view_cost','catalog.view',ARRAY['internal']),
     ('catalog.edit','catalog.view',ARRAY['internal']),
     ('procurement.view',NULL,ARRAY['internal','factory']),
     ('procurement.create','procurement.view',ARRAY['internal']),
     ('procurement.fill_date','procurement.view',ARRAY['internal','factory']),
     ('procurement.invoice','procurement.view',ARRAY['internal']),
     ('procurement.view_price','procurement.view',ARRAY['internal','factory']),
     ('inventory.domestic.view',NULL,ARRAY['internal']),
     ('inventory.domestic.value','inventory.domestic.view',ARRAY['internal']),
     ('inventory.overseas.view',NULL,ARRAY['internal']),
     ('inventory.overseas.value','inventory.overseas.view',ARRAY['internal']),
     ('inventory.overseas.suggest_mapping','inventory.overseas.view',ARRAY['internal']),
     ('inventory.overseas.confirm_mapping','inventory.overseas.view',ARRAY['internal']),
     ('dispatch.view',NULL,ARRAY['internal','domestic_warehouse']),
     ('dispatch.manage','dispatch.view',ARRAY['internal']),
     ('dispatch.warehouse_work','dispatch.view',ARRAY['internal','domestic_warehouse']),
     ('dispatch.confirm_outbound','dispatch.view',ARRAY['internal']),
     ('shipment.view',NULL,ARRAY['internal']),
     ('shipment.view_value','shipment.view',ARRAY['internal']),
     ('shipment.edit','shipment.view',ARRAY['internal']),
     ('operations.view_self',NULL,ARRAY['internal']),
     ('sync.view',NULL,ARRAY['internal'])
    ) AS rule(code, prerequisite, role_types)
    WHERE rule.code=requested.code AND p_role_type=ANY(rule.role_types)
      AND (rule.prerequisite IS NULL OR rule.prerequisite=ANY(p_permissions))
   )
  ) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_PERMISSION_FORBIDDEN' USING ERRCODE='22023';
 END IF;
END $$;

-- Existing profiles use actor-based RLS. The bootstrap role runs the upgrade across all profiles.
RESET ROLE;

DO $$
DECLARE source catalog.access_role; scope record; target uuid; scope_number integer; suffix text;
BEGIN
 FOR source IN SELECT * FROM catalog.access_role WHERE NOT migrated_v3 LOOP
  UPDATE catalog.access_role SET
   role_type=CASE WHEN source.preset_key='domestic_warehouse' THEN 'domestic_warehouse' ELSE 'internal' END,
   procurement_scope=CASE WHEN source.preset_key='finance' THEN 'all' ELSE 'assigned' END,
   dispatch_scope=CASE WHEN source.preset_key='domestic_warehouse' THEN 'warehouse' ELSE 'all' END,
   permissions=CASE WHEN source.preset_key='domestic_warehouse' THEN ARRAY['dispatch.view','dispatch.warehouse_work']
    ELSE array_remove(ARRAY['overview.view',
     CASE WHEN source.can_view_inventory THEN 'inventory.overseas.view' END,
     CASE WHEN source.can_view_amount THEN 'inventory.overseas.value' END,
     CASE WHEN source.can_suggest_inventory_mapping THEN 'inventory.overseas.suggest_mapping' END,
     CASE WHEN source.can_view_domestic_inventory THEN 'inventory.domestic.view' END,
     CASE WHEN source.can_view_domestic_inventory_value THEN 'inventory.domestic.value' END,
     CASE WHEN source.can_view_shipment THEN 'shipment.view' END,
     CASE WHEN source.can_view_shipment_value THEN 'shipment.view_value' END,
     CASE WHEN source.can_view_catalog THEN 'catalog.view' END,
     CASE WHEN source.can_view_operations THEN 'operations.view_self' END,
     CASE WHEN source.can_view_sync THEN 'sync.view' END,
     CASE WHEN source.can_view_procurement THEN 'procurement.view' END,
     CASE WHEN source.can_view_domestic_dispatch THEN 'dispatch.view' END,
     CASE WHEN source.preset_key='buyer' AND source.can_view_procurement THEN 'procurement.fill_date' END,
     CASE WHEN source.preset_key='finance' AND source.can_view_procurement THEN 'procurement.invoice' END,
     CASE WHEN source.preset_key='finance' AND source.can_view_procurement THEN 'procurement.view_price' END
    ],NULL) END,
   migrated_v3=true WHERE id=source.id RETURNING * INTO source;
  IF source.role_type='domestic_warehouse' THEN
   INSERT INTO catalog.access_role_domestic_warehouse VALUES (source.id,'xinlan') ON CONFLICT DO NOTHING;
   CONTINUE;
  END IF;
  scope_number:=0;
  FOR scope IN
   SELECT warehouses, markets, array_agg(profile_id) AS profiles
   FROM (
    SELECT a.profile_id,
     ARRAY(SELECT warehouse_id FROM catalog.account_access_warehouse WHERE profile_id=a.profile_id ORDER BY warehouse_id) AS warehouses,
     ARRAY(SELECT market FROM catalog.account_access_market WHERE profile_id=a.profile_id ORDER BY market) AS markets
    FROM catalog.account_access a JOIN public.profiles p ON p.id=a.profile_id
    WHERE a.access_role_id=source.id AND p.deleted_at IS NULL
   ) AS accounts GROUP BY warehouses,markets ORDER BY warehouses,markets
  LOOP
   IF scope_number=0 THEN target:=source.id;
   ELSE
    LOOP
     suffix:='（范围'||scope_number||'）';
     EXIT WHEN NOT EXISTS (SELECT 1 FROM catalog.access_role WHERE lower(name)=lower(left(source.name,20-length(suffix))||suffix));
     scope_number:=scope_number+1;
    END LOOP;
    INSERT INTO catalog.access_role(name,description,permissions,procurement_scope,migrated_v3,
     can_view_inventory, can_view_amount, can_suggest_inventory_mapping, can_view_domestic_inventory, can_view_domestic_inventory_value, can_view_shipment, can_view_shipment_value, can_view_catalog, can_view_operations, can_view_sync, can_view_procurement, can_view_domestic_dispatch)
    VALUES(left(source.name,20-length(suffix))||suffix,source.description,source.permissions,source.procurement_scope,true,
     source.can_view_inventory, source.can_view_amount, source.can_suggest_inventory_mapping, source.can_view_domestic_inventory, source.can_view_domestic_inventory_value, source.can_view_shipment, source.can_view_shipment_value, source.can_view_catalog, source.can_view_operations, source.can_view_sync, source.can_view_procurement, source.can_view_domestic_dispatch) RETURNING id INTO target;
    UPDATE catalog.account_access SET access_role_id=target WHERE profile_id=ANY(scope.profiles);
   END IF;
   INSERT INTO catalog.access_role_warehouse SELECT target,unnest(scope.warehouses);
   INSERT INTO catalog.access_role_market SELECT target,unnest(scope.markets);
   scope_number:=scope_number+1;
  END LOOP;
 END LOOP;
END $$;

SET ROLE ice_p0_02_owner;

INSERT INTO catalog.access_role(preset_key,name,role_type,procurement_scope,permissions,can_view_procurement,can_view_catalog,migrated_v3)
SELECT 'factory','源头工厂','factory','factory',ARRAY['procurement.view','procurement.fill_date','catalog.view'],true,true,true
WHERE NOT EXISTS (
 SELECT 1 FROM catalog.inventory_audit a
 WHERE a.action='access_role_deleted' AND a.detail->>'presetKey'='factory'
)
ON CONFLICT (preset_key) WHERE preset_key IS NOT NULL DO NOTHING;

CREATE OR REPLACE FUNCTION catalog.has_permission(p_code text) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS (
  SELECT 1 FROM public.profiles p
  LEFT JOIN catalog.account_access a ON a.profile_id=p.id
  LEFT JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE p.id=catalog.access_profile_id() AND p.is_active AND p.deleted_at IS NULL
   AND (catalog.is_admin() OR p_code=ANY(r.permissions))
 )
$$;

CREATE OR REPLACE FUNCTION catalog.require_permission(p_code text) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT catalog.has_permission(p_code) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 RETURN catalog.access_profile_id();
END $$;

CREATE OR REPLACE FUNCTION catalog.access_member_warehouse_ids() RETURNS uuid[]
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT coalesce((
  SELECT CASE WHEN r.overseas_scope='all' THEN ARRAY(SELECT id FROM catalog.inventory_warehouse WHERE status='confirmed' ORDER BY id) ELSE ARRAY(
   SELECT x.warehouse_id FROM catalog.access_role_warehouse x
   WHERE x.access_role_id=r.id ORDER BY x.warehouse_id
  ) END
  FROM public.profiles p JOIN catalog.account_access a ON a.profile_id=p.id
  JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE p.id=catalog.access_profile_id() AND p.is_active AND p.deleted_at IS NULL
  AND r.role_type='internal'
 ),'{}'::uuid[])
$$;

CREATE OR REPLACE FUNCTION catalog.access_member_markets() RETURNS text[]
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT coalesce((
  SELECT CASE WHEN r.logistics_scope='all' THEN ARRAY(SELECT DISTINCT market FROM catalog.shipment WHERE btrim(market)<>'' ORDER BY market) ELSE ARRAY(
   SELECT x.market FROM catalog.access_role_market x
   WHERE x.access_role_id=r.id ORDER BY x.market
  ) END
  FROM public.profiles p JOIN catalog.account_access a ON a.profile_id=p.id
  JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE p.id=catalog.access_profile_id() AND p.is_active AND p.deleted_at IS NULL
  AND r.role_type='internal'
 ),'{}'::text[])
$$;

CREATE OR REPLACE FUNCTION catalog.access_member_domestic_warehouses() RETURNS text[]
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT coalesce((
  SELECT ARRAY(
   SELECT x.warehouse_code FROM catalog.access_role_domestic_warehouse x
   WHERE x.access_role_id=r.id ORDER BY x.warehouse_code
  )
  FROM public.profiles p JOIN catalog.account_access a ON a.profile_id=p.id
  JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE p.id=catalog.access_profile_id() AND p.is_active AND p.deleted_at IS NULL

 ),'{}'::text[])
$$;

CREATE OR REPLACE FUNCTION catalog.access_member_factories() RETURNS text[]
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT coalesce((
  SELECT ARRAY(
   SELECT x.factory_name FROM catalog.access_role_factory x
   WHERE x.access_role_id=r.id ORDER BY x.factory_name
  )
  FROM public.profiles p JOIN catalog.account_access a ON a.profile_id=p.id
  JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE p.id=catalog.access_profile_id() AND p.is_active AND p.deleted_at IS NULL

 ),'{}'::text[])
$$;

CREATE OR REPLACE FUNCTION catalog.access_role_json(p_role catalog.access_role) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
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
  'presetKey',p_role.preset_key,'updatedAt',p_role.updated_at) || jsonb_build_object(
  'roleType',p_role.role_type,'permissions',p_role.permissions,
  'overseasScope',p_role.overseas_scope,'logisticsScope',p_role.logistics_scope,
  'procurementScope',p_role.procurement_scope,'dispatchScope',p_role.dispatch_scope,
  'warehouseIds',ARRAY(SELECT warehouse_id FROM catalog.access_role_warehouse WHERE access_role_id=p_role.id ORDER BY warehouse_id),
  'logisticsMarkets',ARRAY(SELECT market FROM catalog.access_role_market WHERE access_role_id=p_role.id ORDER BY market),
  'domesticWarehouses',ARRAY(SELECT warehouse_code FROM catalog.access_role_domestic_warehouse WHERE access_role_id=p_role.id ORDER BY warehouse_code),
  'factories',ARRAY(SELECT factory_name FROM catalog.access_role_factory WHERE access_role_id=p_role.id ORDER BY factory_name)
 )
$$;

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
 v_active:=EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.is_active AND p.deleted_at IS NULL);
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
    (v_role.dispatch_scope <> 'warehouse' OR EXISTS(
     SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.domestic_warehouse_code IS NOT NULL)),false),
  'warehouseCount',cardinality(v_ids),'scopeEmpty',cardinality(v_ids)=0,'warehouses',v_wh,
  'canViewShipment',v_admin OR cardinality(v_markets)>0,'shipmentMarkets',to_jsonb(v_markets),
  'canViewShipmentValue',v_admin OR coalesce(v_role.can_view_shipment AND v_role.can_view_shipment_value,false)) || jsonb_build_object(
  'roleType',v_role.role_type,'permissions',v_role.permissions,
  'overseasScope',v_role.overseas_scope,'logisticsScope',v_role.logistics_scope,
  'procurementScope',v_role.procurement_scope,'dispatchScope',v_role.dispatch_scope,
  'warehouseIds',ARRAY(SELECT warehouse_id FROM catalog.access_role_warehouse WHERE access_role_id=v_role.id ORDER BY warehouse_id),
  'logisticsMarkets',ARRAY(SELECT market FROM catalog.access_role_market WHERE access_role_id=v_role.id ORDER BY market),
  'domesticWarehouses',ARRAY(SELECT warehouse_code FROM catalog.access_role_domestic_warehouse WHERE access_role_id=v_role.id ORDER BY warehouse_code),
  'factories',ARRAY(SELECT factory_name FROM catalog.access_role_factory WHERE access_role_id=v_role.id ORDER BY factory_name)
 );
END $$;

CREATE OR REPLACE FUNCTION catalog.read_access_roles() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN jsonb_build_object('roles',coalesce((
  SELECT jsonb_agg(catalog.access_role_json(r) || jsonb_build_object('accountCount',(
   SELECT count(*) FROM catalog.account_access a JOIN public.profiles p ON p.id=a.profile_id
   WHERE a.access_role_id=r.id AND p.deleted_at IS NULL
  )) ORDER BY r.name,r.id) FROM catalog.access_role r
 ),'[]'::jsonb));
END $$;

CREATE OR REPLACE FUNCTION catalog.save_access_role_v3(
 p_role uuid,p_name text,p_description text,p_role_type text,p_permissions text[],
 p_overseas_scope text,p_logistics_scope text,p_procurement_scope text,p_dispatch_scope text,
 p_warehouse_ids uuid[],p_markets text[],p_domestic_warehouses text[],p_factories text[]
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_admin(); saved catalog.access_role; previous jsonb; after_role jsonb;
BEGIN
 p_name:=btrim(coalesce(p_name,''));
 p_description:=nullif(btrim(p_description),'');
 IF p_name='' THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 IF length(p_name)>20 THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF length(p_description)>200 THEN RAISE EXCEPTION 'ACCESS_ROLE_DESCRIPTION_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF lower(p_name) IN ('admin','管理员') THEN RAISE EXCEPTION 'ACCESS_ROLE_NAME_RESERVED' USING ERRCODE='22023'; END IF;
 p_permissions:=ARRAY(SELECT DISTINCT code FROM unnest(p_permissions) AS x(code) ORDER BY code);
 PERFORM catalog.validate_access_role_v3(p_role_type,p_permissions,p_overseas_scope,p_logistics_scope,p_procurement_scope,p_dispatch_scope);
 IF p_role IS NULL THEN
  INSERT INTO catalog.access_role(name,description,role_type,migrated_v3,created_by)
   VALUES(p_name,p_description,p_role_type,true,actor) RETURNING * INTO saved;
 ELSE
  SELECT * INTO saved FROM catalog.access_role WHERE id=p_role;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
  IF saved.role_type<>p_role_type THEN RAISE EXCEPTION 'ACCESS_ROLE_PERMISSION_FORBIDDEN' USING ERRCODE='22023'; END IF;
  previous:=catalog.access_role_json(saved);
 END IF;
 UPDATE catalog.access_role
 SET name=p_name,description=p_description,permissions=p_permissions,
  overseas_scope=p_overseas_scope,logistics_scope=p_logistics_scope,
  procurement_scope=p_procurement_scope,dispatch_scope=p_dispatch_scope,updated_at=now(),
  can_view_inventory='inventory.overseas.view'=ANY(p_permissions),
  can_view_amount='inventory.overseas.value'=ANY(p_permissions),
  can_suggest_inventory_mapping='inventory.overseas.suggest_mapping'=ANY(p_permissions),
  can_view_domestic_inventory='inventory.domestic.view'=ANY(p_permissions),
  can_view_domestic_inventory_value='inventory.domestic.value'=ANY(p_permissions),
  can_view_shipment='shipment.view'=ANY(p_permissions),
  can_view_shipment_value='shipment.view_value'=ANY(p_permissions),
  can_view_catalog='catalog.view'=ANY(p_permissions),
  can_view_operations='operations.view_self'=ANY(p_permissions),
  can_view_sync='sync.view'=ANY(p_permissions),
  can_view_procurement='procurement.view'=ANY(p_permissions),
  can_view_domestic_dispatch='dispatch.view'=ANY(p_permissions)
 WHERE id=saved.id RETURNING * INTO saved;

 DELETE FROM catalog.access_role_warehouse WHERE access_role_id=saved.id;
 IF p_overseas_scope='assigned' AND 'inventory.overseas.view'=ANY(p_permissions) THEN
  INSERT INTO catalog.access_role_warehouse
   SELECT saved.id,w.id FROM catalog.inventory_warehouse w WHERE w.id=ANY(p_warehouse_ids) AND w.status='confirmed';
 END IF;
 DELETE FROM catalog.access_role_market WHERE access_role_id=saved.id;
 IF p_logistics_scope='assigned' AND 'shipment.view'=ANY(p_permissions) THEN
  INSERT INTO catalog.access_role_market SELECT saved.id,unnest(catalog.access_market_list(p_markets));
 END IF;
 DELETE FROM catalog.access_role_domestic_warehouse WHERE access_role_id=saved.id;
 IF p_dispatch_scope='warehouse' AND 'dispatch.view'=ANY(p_permissions) THEN
  INSERT INTO catalog.access_role_domestic_warehouse SELECT DISTINCT saved.id,w.code
  FROM unnest(p_domestic_warehouses) AS requested(code)
  JOIN catalog.scm_domestic_warehouse w ON w.code=btrim(requested.code)
  WHERE btrim(coalesce(requested.code,''))<>'';
 END IF;
 DELETE FROM catalog.access_role_factory WHERE access_role_id=saved.id;
 IF p_procurement_scope='factory' AND p_permissions && ARRAY['procurement.view','catalog.view'] THEN
  INSERT INTO catalog.access_role_factory SELECT DISTINCT saved.id,btrim(x) FROM unnest(p_factories) x
   WHERE btrim(coalesce(x,''))<>'';
 END IF;
 UPDATE public.profiles p SET domestic_warehouse_code=(
  SELECT min(warehouse_code) FROM catalog.access_role_domestic_warehouse WHERE access_role_id=saved.id
 ) FROM catalog.account_access a WHERE a.profile_id=p.id AND a.access_role_id=saved.id;
 after_role:=catalog.access_role_json(saved);
 PERFORM catalog.inventory_audit_write(actor,CASE WHEN p_role IS NULL THEN 'access_role_created' ELSE 'access_role_updated' END,
  'access_role:'||saved.id,jsonb_build_object('roleId',saved.id,'name',saved.name,'before',previous,'after',after_role));
 RETURN jsonb_build_object('ok',true,'role',after_role);
END $$;

CREATE OR REPLACE FUNCTION catalog.create_access_account_v3(
 p_auth_user_id text,p_email text,p_display_name text,p_role uuid,p_phone text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
 result:=catalog.create_access_account(p_auth_user_id,p_email,p_display_name,p_role,'{}',true,'{}',p_phone);
 UPDATE public.profiles SET domestic_warehouse_code=(
  SELECT min(warehouse_code) FROM catalog.access_role_domestic_warehouse WHERE access_role_id=p_role
 ) WHERE id=(result->>'profileId')::uuid;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION catalog.update_access_account_v3(
 p_profile uuid,p_display_name text,p_role uuid,p_phone text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 actor uuid:=catalog.require_admin(); target public.profiles;
 system_role text; old_role uuid; warehouse text; display_name text;
BEGIN
 SELECT p.* INTO target FROM public.profiles p WHERE p.id=p_profile AND p.deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT name INTO system_role FROM public.role WHERE id=target.role_id;
 IF system_role='admin' AND p_role IS NOT NULL THEN
  RAISE EXCEPTION 'ACCESS_ADMIN_ACCOUNT_IMMUTABLE' USING ERRCODE='42501';
 END IF;
 IF p_role IS NOT NULL THEN
  SELECT (SELECT min(warehouse_code) FROM catalog.access_role_domestic_warehouse WHERE access_role_id=r.id)
  INTO warehouse FROM catalog.access_role r WHERE r.id=p_role;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 END IF;
 display_name:=nullif(btrim(p_display_name),'');
 IF display_name IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 IF length(display_name)>60 THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NAME_TOO_LONG' USING ERRCODE='22023'; END IF;
 IF p_phone IS NULL AND target.phone IS NOT NULL THEN
  RAISE EXCEPTION 'ACCESS_ACCOUNT_PHONE_INVALID' USING ERRCODE='22023';
 END IF;
 IF p_phone IS DISTINCT FROM target.phone THEN
  UPDATE p0_02_auth."user" u SET phone=p_phone
  FROM p0_02_meta.ice_auth_user_map m WHERE m.ice_user_id=p_profile AND u.id=m.auth_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_AUTH_USER_REQUIRED' USING ERRCODE='22023'; END IF;
 END IF;
 SELECT access_role_id INTO old_role FROM catalog.account_access WHERE profile_id=p_profile;
 UPDATE public.profiles SET display_name=btrim(p_display_name),phone=p_phone,domestic_warehouse_code=warehouse,
  role_id=CASE WHEN p_role IS NULL THEN (SELECT id FROM public.role WHERE name='admin') ELSE target.role_id END,
  updated_at=now() WHERE id=p_profile;
 IF p_role IS NULL THEN
  DELETE FROM catalog.account_access WHERE profile_id=p_profile;
 ELSE
  INSERT INTO catalog.account_access(profile_id,access_role_id,created_by,updated_by)
  VALUES(p_profile,p_role,actor,actor)
  ON CONFLICT (profile_id) DO UPDATE SET access_role_id=EXCLUDED.access_role_id,
   updated_at=now(),updated_by=EXCLUDED.updated_by;
 END IF;
 PERFORM catalog.inventory_audit_write(actor,'access_account_updated','access_account:'||p_profile,
  jsonb_build_object('profileId',p_profile,
   'before',jsonb_build_object('displayName',target.display_name,'isActive',target.is_active,'roleId',old_role),
   'after',jsonb_build_object('displayName',display_name,'isActive',target.is_active,'roleId',p_role,
    'phoneChanged',p_phone IS DISTINCT FROM target.phone)));
 RETURN jsonb_build_object('ok',true,'profileId',p_profile);
END $$;

CREATE OR REPLACE FUNCTION catalog.delete_access_account(p_profile uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_admin(); target public.profiles; auth_id text; mode text:='hard';
BEGIN
 SELECT * INTO target FROM public.profiles WHERE id=p_profile AND deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF actor=p_profile OR EXISTS (SELECT 1 FROM public.role WHERE id=target.role_id AND name='admin') THEN
  RAISE EXCEPTION 'ACCESS_ADMIN_ACCOUNT_IMMUTABLE' USING ERRCODE='42501';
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

CREATE OR REPLACE FUNCTION catalog.record_self_password_changed() RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.access_profile_id();
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=actor AND is_active AND deleted_at IS NULL) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 PERFORM catalog.inventory_audit_write(actor,'access_account_self_password_changed','access_account:'||actor,
  jsonb_build_object('profileId',actor));
 RETURN jsonb_build_object('ok',true);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_access_domestic_warehouse_options() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('code',code,'name',name,'isActive',is_active) ORDER BY name,code)
  FROM catalog.scm_domestic_warehouse),'[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.save_domestic_warehouse_option(p_code text,p_name text,p_is_active boolean) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 INSERT INTO catalog.scm_domestic_warehouse(code,name,is_active) VALUES(p_code,p_name,p_is_active)
 ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name,is_active=EXCLUDED.is_active;
 RETURN jsonb_build_object('code',p_code,'name',p_name,'isActive',p_is_active);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_access_factory_options() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN to_jsonb(ARRAY(
  SELECT factory_name FROM catalog.access_role_factory
  UNION SELECT btrim(factory_name) FROM catalog.scm_purchase_order WHERE btrim(factory_name)<>''
  ORDER BY 1
 ));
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
   ar.can_suggest_inventory_mapping,ar.can_view_shipment_value, catalog.access_role_json(ar) AS role_summary
  FROM public.profiles p
  JOIN public.role r ON r.id=p.role_id
  LEFT JOIN p0_02_meta.ice_auth_user_map m ON m.ice_user_id=p.id
  LEFT JOIN p0_02_auth.user u ON u.id=m.auth_user_id
  LEFT JOIN auth.users lu ON lu.id=p.id
  LEFT JOIN catalog.account_access a ON a.profile_id=p.id
  LEFT JOIN catalog.access_role ar ON ar.id=a.access_role_id
  WHERE p.deleted_at IS NULL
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
  'roleSummary',f.role_summary,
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
  'updatedAt',a.updated_at,'roleSummary',catalog.access_role_json(ar))
 INTO v_row
 FROM public.profiles p JOIN public.role r ON r.id=p.role_id
 LEFT JOIN p0_02_meta.ice_auth_user_map m ON m.ice_user_id=p.id
 LEFT JOIN p0_02_auth.user u ON u.id=m.auth_user_id
 LEFT JOIN auth.users lu ON lu.id=p.id
 LEFT JOIN catalog.account_access a ON a.profile_id=p.id
 LEFT JOIN catalog.access_role ar ON ar.id=a.access_role_id
 WHERE p.id=p_profile AND p.deleted_at IS NULL;
 IF v_row IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('warehouseId',w.id,'externalId',w.external_warehouse_id,
  'name',w.external_name,'market',w.market) ORDER BY w.external_warehouse_id),'[]'::jsonb)
 INTO v_wh FROM catalog.account_access_warehouse aw JOIN catalog.inventory_warehouse w ON w.id=aw.warehouse_id
 WHERE aw.profile_id=p_profile;
 SELECT coalesce(jsonb_agg(m.market ORDER BY m.market),'[]'::jsonb)
 INTO v_mk FROM catalog.account_access_market m WHERE m.profile_id=p_profile;
 RETURN v_row||jsonb_build_object('warehouses',v_wh,'logisticsMarkets',v_mk);
END $$;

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
  'objectKind','权限设置','objectTitle',coalesce(f.target_name,f.detail->>'displayName','未找到目标'),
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
    'permissionCodesAdded',ARRAY(
      SELECT jsonb_array_elements_text(coalesce(f.detail->'after'->'permissions','[]'::jsonb))
      EXCEPT SELECT jsonb_array_elements_text(coalesce(f.detail->'before'->'permissions','[]'::jsonb))
      ORDER BY 1),
    'permissionCodesRemoved',ARRAY(
      SELECT jsonb_array_elements_text(coalesce(f.detail->'before'->'permissions','[]'::jsonb))
      EXCEPT SELECT jsonb_array_elements_text(coalesce(f.detail->'after'->'permissions','[]'::jsonb))
      ORDER BY 1),
    'beforeDomesticWarehouses',ARRAY(
      SELECT coalesce(w.name,entry.code)
      FROM jsonb_array_elements_text(coalesce(f.detail->'before'->'domesticWarehouses','[]'::jsonb))
       WITH ORDINALITY AS entry(code,position)
      LEFT JOIN catalog.scm_domestic_warehouse w ON w.code=entry.code
      ORDER BY entry.position),
    'afterDomesticWarehouses',ARRAY(
      SELECT coalesce(w.name,entry.code)
      FROM jsonb_array_elements_text(coalesce(f.detail->'after'->'domesticWarehouses','[]'::jsonb))
       WITH ORDINALITY AS entry(code,position)
      LEFT JOIN catalog.scm_domestic_warehouse w ON w.code=entry.code
      ORDER BY entry.position),
    'beforeFactories',coalesce(f.detail->'before'->'factories','[]'::jsonb),
    'afterFactories',coalesce(f.detail->'after'->'factories','[]'::jsonb),
    'permissionBefore',jsonb_build_object(
      'canViewInventory',f.detail->'before'->'canViewInventory',
      'canViewAmount',f.detail->'before'->'canViewAmount',
      'canSuggestInventoryMapping',f.detail->'before'->'canSuggestInventoryMapping',
      'canViewShipmentValue',f.detail->'before'->'canViewShipmentValue'),
    'permissionAfter',jsonb_build_object(
      'canViewInventory',coalesce(f.detail->'after'->'canViewInventory',f.detail->'canViewInventory'),
      'canViewAmount',coalesce(f.detail->'after'->'canViewAmount',f.detail->'canViewAmount'),
      'canSuggestInventoryMapping',coalesce(f.detail->'after'->'canSuggestInventoryMapping',f.detail->'canSuggestInventoryMapping'),
      'canViewShipmentValue',coalesce(f.detail->'after'->'canViewShipmentValue',f.detail->'canViewShipmentValue'))))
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

REVOKE ALL ON FUNCTION catalog.validate_access_role_v3(text,text[],text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.validate_access_role_v3(text,text[],text,text,text,text) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.has_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.has_permission(text) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.require_permission(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.require_permission(text) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.access_member_warehouse_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.access_member_warehouse_ids() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.access_member_markets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.access_member_markets() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.access_member_domestic_warehouses() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.access_member_domestic_warehouses() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.access_member_factories() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.access_member_factories() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.access_role_json(catalog.access_role) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.access_role_json(catalog.access_role) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.read_my_inventory_access() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_my_inventory_access() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.read_access_roles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_access_roles() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.save_access_role_v3(uuid,text,text,text,text[],text,text,text,text,uuid[],text[],text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_access_role_v3(uuid,text,text,text,text[],text,text,text,text,uuid[],text[],text[],text[]) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.create_access_account_v3(text,text,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.create_access_account_v3(text,text,text,uuid,text) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.update_access_account_v3(uuid,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.update_access_account_v3(uuid,text,uuid,text) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.delete_access_account(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.delete_access_account(uuid) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.record_self_password_changed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.record_self_password_changed() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.read_access_domestic_warehouse_options() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_access_domestic_warehouse_options() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.save_domestic_warehouse_option(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_domestic_warehouse_option(text,text,boolean) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.read_access_factory_options() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_access_factory_options() TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.access_account_rows(text,uuid,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.access_account_rows(text,uuid,text,integer,integer) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.read_access_account(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_access_account(uuid) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_access_operation_records(uuid,timestamptz,timestamptz,text,integer,integer) TO ice_p0_02_app_runner;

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
  WHEN 'catalog' THEN r.role_type<>'factory' AND r.can_view_catalog
  WHEN 'operations' THEN r.can_view_operations
  WHEN 'sync' THEN r.can_view_sync
  WHEN 'procurement' THEN r.role_type<>'factory' AND r.can_view_procurement
  WHEN 'domestic_dispatch' THEN r.can_view_domestic_dispatch AND
   (r.dispatch_scope<>'warehouse' OR EXISTS(
    SELECT 1 FROM public.profiles p WHERE p.id=v_profile AND p.domestic_warehouse_code IS NOT NULL))
  ELSE false
 END INTO v_allowed
 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
 WHERE a.profile_id=v_profile;
 IF v_allowed IS NOT TRUE THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN v_profile;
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
DECLARE prior catalog.access_role; codes text[];
BEGIN
 PERFORM catalog.require_admin();
 SELECT * INTO prior FROM catalog.access_role WHERE id=p_role;
 codes:=ARRAY(
  SELECT code FROM (VALUES
   ('inventory.overseas.view',p_can_view_inventory),
   ('inventory.overseas.value',p_can_view_amount),
   ('inventory.overseas.suggest_mapping',p_can_suggest_inventory_mapping),
   ('inventory.domestic.view',p_can_view_domestic_inventory),
   ('inventory.domestic.value',p_can_view_domestic_inventory_value),
   ('shipment.view',p_can_view_shipment),
   ('shipment.view_value',p_can_view_shipment_value),
   ('catalog.view',p_can_view_catalog),
   ('operations.view_self',p_can_view_operations),
   ('sync.view',p_can_view_sync),
   ('procurement.view',p_can_view_procurement),
   ('dispatch.view',p_can_view_domestic_dispatch)
  ) AS selected(code, enabled) WHERE enabled
 );
 IF p_role IS NULL THEN
  codes:=codes || ARRAY['overview.view'];
 ELSE
  codes:=codes || ARRAY(
   SELECT code FROM unnest(prior.permissions) AS previous(code)
   WHERE NOT code=ANY(ARRAY[
    'inventory.overseas.view',
    'inventory.overseas.value',
    'inventory.overseas.suggest_mapping',
    'inventory.domestic.view',
    'inventory.domestic.value',
    'shipment.view',
    'shipment.view_value',
    'catalog.view',
    'operations.view_self',
    'sync.view',
    'procurement.view',
    'dispatch.view'
   ])
   AND (code NOT LIKE 'procurement.%' OR p_can_view_procurement)
   AND (code NOT LIKE 'dispatch.%' OR p_can_view_domestic_dispatch)
   AND (code NOT LIKE 'inventory.overseas.%' OR p_can_view_inventory)
   AND (code NOT LIKE 'catalog.%' OR p_can_view_catalog)
   AND (code NOT LIKE 'shipment.%' OR p_can_view_shipment)
  );
 END IF;
 RETURN catalog.save_access_role_v3(p_role,p_name,p_description,coalesce(prior.role_type,'internal'),codes,
  coalesce(prior.overseas_scope,'assigned'),coalesce(prior.logistics_scope,'assigned'),
  coalesce(prior.procurement_scope,'assigned'),coalesce(prior.dispatch_scope,'all'),
  ARRAY(SELECT warehouse_id FROM catalog.access_role_warehouse WHERE access_role_id=p_role),
  ARRAY(SELECT market FROM catalog.access_role_market WHERE access_role_id=p_role),
  ARRAY(SELECT warehouse_code FROM catalog.access_role_domestic_warehouse WHERE access_role_id=p_role),
  ARRAY(SELECT factory_name FROM catalog.access_role_factory WHERE access_role_id=p_role)
 );
END $$;

CREATE OR REPLACE FUNCTION catalog.update_access_account(p_profile uuid,p_display_name text,
 p_role uuid,p_is_active boolean,p_warehouse_ids uuid[],p_markets text[],p_phone text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_name text; v_ids uuid[]; v_markets text[]; v_before jsonb; v_system text;
 v_after_is_active boolean; v_warehouse text; v_phone text;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_profile IS NULL THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT r.name,p.phone INTO v_system,v_phone FROM public.profiles p JOIN public.role r ON r.id=p.role_id WHERE p.id=p_profile AND p.deleted_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ACCOUNT_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_system='admin' AND p_role IS NOT NULL THEN
  RAISE EXCEPTION 'ACCESS_ADMIN_ACCOUNT_IMMUTABLE' USING ERRCODE='42501'; END IF;
 IF p_role IS NOT NULL THEN
  SELECT (SELECT min(warehouse_code) FROM catalog.access_role_domestic_warehouse WHERE access_role_id=r.id) INTO v_warehouse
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
CREATE OR REPLACE FUNCTION catalog.delete_access_role(p_role uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid:=catalog.require_admin(); v_role catalog.access_role; v_before jsonb;
BEGIN
 SELECT * INTO v_role FROM catalog.access_role r WHERE r.id=p_role FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACCESS_ROLE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_role.preset_key IN ('buyer','finance','domestic_warehouse') THEN
  RAISE EXCEPTION 'ACCESS_ROLE_SCM_PRESET' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.account_access a WHERE a.access_role_id=p_role) THEN
  RAISE EXCEPTION 'ACCESS_ROLE_IN_USE' USING ERRCODE='23503';
 END IF;
 v_before:=catalog.access_role_json(v_role);
 DELETE FROM catalog.access_role WHERE id=p_role;
 PERFORM catalog.inventory_audit_write(v_actor,'access_role_deleted','access_role:'||p_role::text,
  jsonb_build_object('roleId',p_role,'name',v_role.name,'presetKey',v_role.preset_key,
   'before',v_before));
 RETURN jsonb_build_object('ok',true,'roleId',p_role);
END $$;

RESET ROLE;
