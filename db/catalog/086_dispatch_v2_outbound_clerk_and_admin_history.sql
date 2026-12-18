BEGIN;
SET LOCAL ROLE ice_p0_02_owner;

ALTER TABLE catalog.scm_dispatch_order
 ADD COLUMN outbound_reg_status text NOT NULL DEFAULT 'pending' CHECK (outbound_reg_status IN ('pending','done')),
 ADD COLUMN outbound_reg_no text,
 ADD COLUMN outbound_reg_at timestamptz,
 ADD COLUMN outbound_reg_by uuid REFERENCES public.profiles(id);

ALTER TABLE catalog.scm_dispatch_attachment DROP CONSTRAINT scm_dispatch_attachment_kind_check;
ALTER TABLE catalog.scm_dispatch_attachment ADD CHECK (kind IN
 ('head_mark','overseas_mark','product_label','extra_mark','delivery_slip','outbound_doc'));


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
     ('dispatch.confirm_outbound','dispatch.view',ARRAY['internal','domestic_warehouse']),
     ('dispatch.outbound_register','dispatch.view',ARRAY['internal']),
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

UPDATE catalog.access_role SET permissions=array_append(permissions,'dispatch.confirm_outbound')
 WHERE preset_key='domestic_warehouse' AND 'dispatch.view'=ANY(permissions)
 AND NOT ('dispatch.confirm_outbound'=ANY(permissions));

CREATE OR REPLACE FUNCTION catalog.scm_dispatch_read_options(p_warehouses text[]) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT jsonb_build_object(
  'capabilities',jsonb_build_object('canManage',catalog.has_permission('dispatch.manage'),'canWarehouseWork',catalog.has_permission('dispatch.warehouse_work'),
    'canOutboundRegister',catalog.has_permission('dispatch.outbound_register'),'isAdmin',catalog.is_admin(),
    'canConfirmOutbound',catalog.has_permission('dispatch.confirm_outbound')),
  'domesticWarehouses',coalesce((SELECT jsonb_agg(jsonb_build_object('code',w.code,'name',w.name,'isActive',w.is_active) ORDER BY w.name)
   FROM catalog.scm_domestic_warehouse w WHERE (w.is_active OR EXISTS (
    SELECT 1 FROM catalog.scm_dispatch_order existing WHERE existing.warehouse_code=w.code
   )) AND (p_warehouses IS NULL OR w.code=ANY(p_warehouses))),'[]'::jsonb)
 )
$$;

CREATE OR REPLACE FUNCTION catalog.dispatch_snapshot(p_order uuid) RETURNS jsonb
 LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object(
  'order',to_jsonb(o)-ARRAY['stage','current_version','warehouse_ack_version','updated_at','synced_shipment_id'],
  'items',coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.line_no) FROM catalog.scm_dispatch_order_item i WHERE i.order_id=o.id),'[]'),
  'attachments',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at,a.id)
   FROM catalog.scm_dispatch_attachment a WHERE a.order_id=o.id),'[]'))
 FROM catalog.scm_dispatch_order o WHERE o.id=p_order
$$;

CREATE OR REPLACE FUNCTION catalog.dispatch_record_revision(p_order uuid,p_actor uuid,p_before jsonb,p_summary text)
 RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE v_after jsonb:=catalog.dispatch_snapshot(p_order); v_diffs jsonb; v_version integer;
BEGIN
 WITH old_items AS (SELECT i->>'id' AS id,i FROM jsonb_array_elements(p_before->'items') i),
 new_items AS (SELECT i->>'id' AS id,i FROM jsonb_array_elements(v_after->'items') i),
 pairs AS (
  SELECT 'order' AS target,p_before->'order' AS old_value,v_after->'order' AS new_value
  UNION ALL
  SELECT coalesce(o.id,n.id),o.i,n.i FROM old_items o FULL JOIN new_items n USING(id)
 ), fields AS (
  SELECT p.target,f.key AS field,f.old_value,f.new_value
  FROM pairs p CROSS JOIN LATERAL (
   SELECT * FROM jsonb_each(p.old_value) o FULL JOIN jsonb_each(p.new_value) n USING(key)
  ) AS f(key,old_value,new_value)
  WHERE f.key NOT IN ('id','order_id','created_by','created_at')
    AND (p_summary <> '运营修改' OR f.key NOT IN ('actual_override','plate_no','pallets','purchase_inbound_no','logistics_no','actual_ship_date','outbound_reg_status','outbound_reg_no','outbound_reg_at','outbound_reg_by'))
  UNION ALL
  SELECT 'order',k.kind,
   (SELECT jsonb_agg(jsonb_build_object('id',a->'id','name',a->'file_name')) FROM jsonb_array_elements(p_before->'attachments') a WHERE a->>'kind'=k.kind),
   (SELECT jsonb_agg(jsonb_build_object('id',a->'id','name',a->'file_name')) FROM jsonb_array_elements(v_after->'attachments') a WHERE a->>'kind'=k.kind)
  FROM unnest(ARRAY['head_mark','overseas_mark','product_label','extra_mark','delivery_slip','outbound_doc']) k(kind)
  WHERE p_summary <> '运营修改' OR k.kind NOT IN ('delivery_slip','outbound_doc')
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('target',target,'field',field,'old',old_value,'new',new_value)
  ORDER BY target,field),'[]') INTO v_diffs FROM fields WHERE coalesce(nullif(old_value,'""'::jsonb),'null'::jsonb)
  IS DISTINCT FROM coalesce(nullif(new_value,'""'::jsonb),'null'::jsonb)
  AND NOT (field='outbound_reg_status' AND old_value IS NULL AND new_value='"pending"'::jsonb)
  AND NOT (field='hold_status' AND old_value IS NULL AND new_value IS NOT DISTINCT FROM '"normal"'::jsonb);
 IF p_summary='运营修改' AND v_diffs='[]'::jsonb THEN RETURN; END IF;
 UPDATE catalog.scm_dispatch_order SET current_version=current_version+CASE WHEN p_before IS NULL THEN 0 ELSE 1 END,
  updated_at=now() WHERE id=p_order RETURNING current_version INTO v_version;
 INSERT INTO catalog.scm_dispatch_revision(order_id,version,actor_id,summary,diffs_json,snapshot_json)
 VALUES(p_order,v_version,p_actor,p_summary,CASE WHEN p_before IS NULL THEN '[]' ELSE v_diffs END,v_after);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch_active() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
 v_can_manage boolean:=catalog.has_permission('dispatch.manage');
BEGIN
 RETURN jsonb_build_object('warehouse',v_warehouses[1],'isAdmin',catalog.is_admin(),
  'overseasWarehouseMarks',catalog.read_overseas_warehouse_marks(),
  'overseasWarehouses',CASE WHEN v_can_manage THEN coalesce((
   SELECT jsonb_agg(DISTINCT jsonb_build_object('country',w.market,'name',w.external_name))
   FROM catalog.inventory_warehouse w WHERE w.status='confirmed' AND w.market IS NOT NULL
  ),'[]') ELSE '[]' END,
  'routes',CASE WHEN v_can_manage THEN coalesce((SELECT jsonb_agg(r ORDER BY country,carrier,channel,site)
    FROM catalog.scm_dispatch_route r),'[]') ELSE '[]' END,
  'orders', coalesce((SELECT jsonb_agg(
   to_jsonb(o)||jsonb_build_object(
   'items',coalesce((SELECT jsonb_agg(to_jsonb(i)||jsonb_build_object('name',r.name_cn,'ice_code',c.ice_code,
      'carton_weight',CASE WHEN r.fields->'cartonWeight'->>'state'='observed'
       AND btrim(r.fields->'cartonWeight'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonWeight'->>'raw')::numeric,0) END,
      'carton_volume',CASE WHEN r.fields->'cartonVolume'->>'state'='observed'
       AND btrim(r.fields->'cartonVolume'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonVolume'->>'raw')::numeric,0) END) ORDER BY line_no)
     FROM catalog.scm_dispatch_order_item i
     JOIN catalog.item_current ic ON ic.item_id=i.product_item_id
     JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
     LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id WHERE i.order_id=o.id),'[]'),
   'attachments',coalesce((SELECT jsonb_agg(to_jsonb(a)-'storage_path' ORDER BY a.created_at,a.id)
     FROM catalog.scm_dispatch_attachment a WHERE a.order_id=o.id),'[]'),
   'revisions',coalesce((SELECT jsonb_agg((to_jsonb(v)-'snapshot_json')||jsonb_build_object('actor',p.display_name) ORDER BY v.version DESC)
     FROM catalog.scm_dispatch_revision v JOIN public.profiles p ON p.id=v.actor_id WHERE v.order_id=o.id),'[]'))
   ORDER BY o.created_at DESC, o.id) FROM catalog.scm_dispatch_order o
   WHERE o.stage IN ('pending','warehouse')
     AND (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses))), '[]'::jsonb),
  'archivedCount', (SELECT count(*) FROM catalog.scm_dispatch_order o WHERE o.stage = 'archived'
    AND (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses)))) || catalog.scm_dispatch_read_options(v_warehouses);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
 v_can_manage boolean:=catalog.has_permission('dispatch.manage');
BEGIN
 RETURN jsonb_build_object('warehouse',v_warehouses[1],'isAdmin',catalog.is_admin(),
  'overseasWarehouseMarks',catalog.read_overseas_warehouse_marks(),
  'overseasWarehouses',CASE WHEN v_can_manage THEN coalesce((
   SELECT jsonb_agg(DISTINCT jsonb_build_object('country',w.market,'name',w.external_name))
   FROM catalog.inventory_warehouse w WHERE w.status='confirmed' AND w.market IS NOT NULL
  ),'[]') ELSE '[]' END,
  'routes',CASE WHEN v_can_manage THEN coalesce((SELECT jsonb_agg(r ORDER BY country,carrier,channel,site)
    FROM catalog.scm_dispatch_route r),'[]') ELSE '[]' END,
  'orders',coalesce((SELECT jsonb_agg(to_jsonb(o)||jsonb_build_object(
   'items',coalesce((SELECT jsonb_agg(to_jsonb(i)||jsonb_build_object('name',r.name_cn,'ice_code',c.ice_code,
      'carton_weight',CASE WHEN r.fields->'cartonWeight'->>'state'='observed'
       AND btrim(r.fields->'cartonWeight'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonWeight'->>'raw')::numeric,0) END,
      'carton_volume',CASE WHEN r.fields->'cartonVolume'->>'state'='observed'
       AND btrim(r.fields->'cartonVolume'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonVolume'->>'raw')::numeric,0) END) ORDER BY line_no)
     FROM catalog.scm_dispatch_order_item i
     JOIN catalog.item_current ic ON ic.item_id=i.product_item_id
     JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
     LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id WHERE i.order_id=o.id),'[]'),
   'attachments',coalesce((SELECT jsonb_agg(to_jsonb(a)-'storage_path' ORDER BY a.created_at,a.id)
     FROM catalog.scm_dispatch_attachment a WHERE a.order_id=o.id),'[]'),
   'revisions',coalesce((SELECT jsonb_agg((to_jsonb(v)-'snapshot_json')||jsonb_build_object('actor',p.display_name) ORDER BY v.version DESC)
     FROM catalog.scm_dispatch_revision v JOIN public.profiles p ON p.id=v.actor_id WHERE v.order_id=o.id),'[]'))
   ORDER BY o.created_at DESC,o.id) FROM catalog.scm_dispatch_order o
   WHERE (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses))),'[]')) || catalog.scm_dispatch_read_options(v_warehouses);
END $$;

DROP FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid);

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch_archived_page(
  p_search text DEFAULT NULL, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_order_id uuid DEFAULT NULL, p_outbound_status text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
  v_search text := nullif(lower(btrim(p_search)), '');
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
BEGIN
  RETURN (
    WITH matching AS NOT MATERIALIZED (
      SELECT o.id, o.created_at, o.outbound_reg_status FROM catalog.scm_dispatch_order o
      WHERE o.stage = 'archived' AND (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses))
        AND (v_search IS NULL OR strpos(lower(o.ticket_no), v_search) > 0
          OR strpos(lower(o.contract_no), v_search) > 0 OR strpos(lower(o.carrier), v_search) > 0
          OR strpos(lower(o.country), v_search) > 0 OR strpos(lower(o.logistics_no), v_search) > 0
          OR EXISTS (
            SELECT 1 FROM catalog.scm_dispatch_order_item i
            JOIN catalog.item_current ic ON ic.item_id = i.product_item_id
            JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
            LEFT JOIN catalog.catalog_item_code c ON c.item_id = ic.item_id
            WHERE i.order_id = o.id
              AND (strpos(lower(c.ice_code), v_search) > 0 OR strpos(lower(r.name_cn), v_search) > 0)
          ))
    ), filtered AS (
      SELECT * FROM matching WHERE coalesce(p_outbound_status,'all')='all' OR outbound_reg_status=p_outbound_status
    ), page AS (
      SELECT id FROM filtered ORDER BY created_at DESC, id LIMIT v_limit OFFSET v_offset
    ), target AS (
      SELECT o.id FROM catalog.scm_dispatch_order o
      WHERE o.id = p_order_id AND o.stage = 'archived'
        AND (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses))
    ), selected AS (
      SELECT id FROM page UNION SELECT id FROM target
    ), details AS (
      SELECT o.id, o.created_at, to_jsonb(o)||jsonb_build_object(
   'items',coalesce((SELECT jsonb_agg(to_jsonb(i)||jsonb_build_object('name',r.name_cn,'ice_code',c.ice_code,
      'carton_weight',CASE WHEN r.fields->'cartonWeight'->>'state'='observed'
       AND btrim(r.fields->'cartonWeight'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonWeight'->>'raw')::numeric,0) END,
      'carton_volume',CASE WHEN r.fields->'cartonVolume'->>'state'='observed'
       AND btrim(r.fields->'cartonVolume'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonVolume'->>'raw')::numeric,0) END) ORDER BY line_no)
     FROM catalog.scm_dispatch_order_item i
     JOIN catalog.item_current ic ON ic.item_id=i.product_item_id
     JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
     LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id WHERE i.order_id=o.id),'[]'),
   'attachments',coalesce((SELECT jsonb_agg(to_jsonb(a)-'storage_path' ORDER BY a.created_at,a.id)
     FROM catalog.scm_dispatch_attachment a WHERE a.order_id=o.id),'[]'),
   'revisions',coalesce((SELECT jsonb_agg((to_jsonb(v)-'snapshot_json')||jsonb_build_object('actor',p.display_name) ORDER BY v.version DESC)
     FROM catalog.scm_dispatch_revision v JOIN public.profiles p ON p.id=v.actor_id WHERE v.order_id=o.id),'[]')) AS data
      FROM selected s JOIN catalog.scm_dispatch_order o USING (id)
    )
    SELECT jsonb_build_object(
      'pendingOutboundCount', (SELECT count(*) FROM matching WHERE outbound_reg_status='pending'),
      'doneOutboundCount', (SELECT count(*) FROM matching WHERE outbound_reg_status='done'),
      'total', (SELECT count(*) FROM filtered), 'limit', v_limit, 'offset', v_offset,
      'orders', coalesce((SELECT jsonb_agg(d.data ORDER BY d.created_at DESC, d.id)
        FROM page p JOIN details d USING (id)), '[]'::jsonb),
      'targetOrder', (SELECT d.data FROM target t JOIN details d USING (id))
    )
  ) || catalog.scm_dispatch_read_options(v_warehouses);
END $$;

REVOKE ALL ON FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid,text) TO ice_p0_02_app_runner;

CREATE OR REPLACE FUNCTION catalog.domestic_dispatch_attachment(p_intent text,p_id uuid,p_order uuid,p_kind text,p_data jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
 o catalog.scm_dispatch_order;
 a catalog.scm_dispatch_attachment;
 v_before jsonb;
BEGIN
 IF p_intent IN ('read','remove') OR (p_intent='check' AND p_id IS NOT NULL) THEN
  SELECT * INTO a FROM catalog.scm_dispatch_attachment WHERE id=p_id;
  IF NOT FOUND THEN RAISE EXCEPTION '附件不存在' USING ERRCODE='42501'; END IF;
  p_order:=a.order_id; p_kind:=a.kind;
 END IF;
 SELECT * INTO o FROM catalog.scm_dispatch_order WHERE id=p_order;
 IF NOT FOUND OR (v_warehouses IS NOT NULL AND NOT (o.warehouse_code=ANY(v_warehouses))) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF p_intent='read' THEN
  RETURN to_jsonb(a)||jsonb_build_object('stage',o.stage,'warehouse_code',o.warehouse_code);
 END IF;
 IF p_kind='outbound_doc' THEN
  PERFORM catalog.require_permission('dispatch.outbound_register');
  IF o.stage NOT IN ('warehouse','archived') THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 ELSIF o.stage='archived' THEN
  IF NOT catalog.is_admin() THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 ELSIF p_kind='delivery_slip' THEN
  IF o.stage<>'warehouse' OR NOT (catalog.has_permission('dispatch.warehouse_work') OR catalog.has_permission('dispatch.confirm_outbound')) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 ELSE
  PERFORM catalog.require_permission('dispatch.manage');
 END IF;
 IF p_intent='check' THEN
  RETURN coalesce(to_jsonb(a),'{}')||jsonb_build_object('stage',o.stage,'warehouse_code',o.warehouse_code);
 END IF;
 IF o.stage='archived' OR (o.stage='warehouse' AND p_kind<>'delivery_slip') THEN v_before:=catalog.dispatch_snapshot(p_order); END IF;
 IF p_intent='add' THEN
  INSERT INTO catalog.scm_dispatch_attachment(id,order_id,kind,file_name,storage_path,size_bytes,sha256,uploaded_by)
  VALUES(p_id,p_order,p_kind,p_data->>'file_name',p_data->>'storage_path',(p_data->>'size_bytes')::integer,
   p_data->>'sha256',v_actor) RETURNING * INTO a;
 ELSIF p_intent='remove' THEN
  DELETE FROM catalog.scm_dispatch_attachment WHERE id=p_id;
 ELSE
  RAISE EXCEPTION '附件操作无效' USING ERRCODE='22023';
 END IF;
 IF v_before IS NOT NULL THEN
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,CASE p_kind
   WHEN 'outbound_doc' THEN '更新出库登记图片' WHEN 'delivery_slip' THEN '更新送货单'
   ELSE '更新箱唛与标签' END);
 END IF;
 RETURN to_jsonb(a)||jsonb_build_object('retained',p_intent='remove' AND EXISTS (
  SELECT 1 FROM catalog.scm_dispatch_revision v
  CROSS JOIN LATERAL jsonb_array_elements(v.snapshot_json->'attachments') f
  WHERE v.order_id=p_order AND f->>'id'=p_id::text
 ));
END $$;

CREATE OR REPLACE FUNCTION catalog.save_domestic_dispatch(p_intent text,p_order uuid,p_data jsonb) RETURNS uuid
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
 o catalog.scm_dispatch_order;
 d catalog.scm_dispatch_order;
 v_route catalog.scm_dispatch_route;
 v_before jsonb;
 v_restore jsonb;
 v_snapshot uuid;
 v_shipment uuid;
 v_lines integer;
 v_can_manage boolean:=catalog.has_permission('dispatch.manage');
 v_can_ship boolean:=catalog.has_permission('dispatch.warehouse_work') OR catalog.has_permission('dispatch.confirm_outbound');
BEGIN
 CASE
  WHEN p_intent IN ('create','send','return','restore','toggle_hold') THEN PERFORM catalog.require_permission('dispatch.manage');
  WHEN p_intent='outbound_register' THEN PERFORM catalog.require_permission('dispatch.outbound_register');
  WHEN p_intent='admin_edit_archived' THEN
   IF NOT catalog.is_admin() THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
  WHEN p_intent='ack' THEN PERFORM catalog.require_permission('dispatch.warehouse_work');
  WHEN p_intent='archive' THEN PERFORM catalog.require_permission('dispatch.confirm_outbound');
  WHEN p_intent IN ('save','warehouse') THEN
   IF NOT (v_can_ship OR (p_intent='save' AND v_can_manage)) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
   END IF;
  ELSE RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023';
 END CASE;

 IF p_intent='create' THEN
  p_order:=gen_random_uuid();
 ELSE
  SELECT * INTO o FROM catalog.scm_dispatch_order WHERE id=p_order;
  IF NOT FOUND OR (o.stage='archived' AND p_intent NOT IN ('outbound_register','admin_edit_archived')) OR (v_warehouses IS NOT NULL AND NOT (o.warehouse_code=ANY(v_warehouses))) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 END IF;

 IF p_intent='admin_edit_archived' AND o.stage<>'archived' THEN
  RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023';
 END IF;
 IF p_intent='outbound_register' THEN
  IF o.stage NOT IN ('warehouse','archived') THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,p_data);
  d.outbound_reg_no:=nullif(btrim(d.outbound_reg_no),'');
  IF (o.outbound_reg_status,o.outbound_reg_no) IS DISTINCT FROM (d.outbound_reg_status,d.outbound_reg_no) THEN
   v_before:=catalog.dispatch_snapshot(p_order);
   UPDATE catalog.scm_dispatch_order SET outbound_reg_status=d.outbound_reg_status,outbound_reg_no=d.outbound_reg_no,
    outbound_reg_at=CASE WHEN d.outbound_reg_status='done' THEN coalesce(o.outbound_reg_at,now()) END,
    outbound_reg_by=CASE WHEN d.outbound_reg_status='done' THEN coalesce(o.outbound_reg_by,v_actor) END WHERE id=p_order;
   PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,CASE
    WHEN o.outbound_reg_status='done' AND d.outbound_reg_status='pending' THEN '退回未出库'
    WHEN o.outbound_reg_status='pending' AND d.outbound_reg_status='done' THEN '登记出库资料'
    ELSE '修改出库资料' END);
  END IF;
  RETURN p_order;
 END IF;

 IF p_intent='send' AND o.stage<>'pending' THEN
  RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023';
 END IF;

 IF p_intent='toggle_hold' THEN
  IF o.stage<>'warehouse' THEN RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023'; END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,p_data);
  d.hold_reason:=CASE WHEN d.hold_status='abnormal' THEN nullif(btrim(d.hold_reason),'') END;
  IF (o.hold_status,o.hold_reason) IS DISTINCT FROM (d.hold_status,d.hold_reason) THEN
   v_before:=catalog.dispatch_snapshot(p_order);
   UPDATE catalog.scm_dispatch_order SET hold_status=d.hold_status,hold_reason=d.hold_reason WHERE id=p_order;
   PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,
    CASE WHEN d.hold_status='normal' THEN '恢复正常可发'
     ELSE concat_ws('：','标记异常暂停',d.hold_reason) END);
  END IF;
  RETURN p_order;
 END IF;

 IF p_intent IN ('ack','warehouse','archive') OR (p_intent='save' AND (NOT v_can_manage OR NOT (p_data ? 'plan_date'))) THEN
  IF o.stage<>'warehouse' OR (p_intent='save' AND NOT v_can_ship) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  IF p_intent='ack' THEN
   UPDATE catalog.scm_dispatch_order SET warehouse_ack_version=current_version,updated_at=now() WHERE id=p_order;
   RETURN p_order;
  END IF;
  IF p_intent='archive' AND o.hold_status='abnormal' THEN
   RAISE EXCEPTION '该单当前为异常暂停状态，请先恢复正常可发后再出库' USING ERRCODE='22023';
  END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,p_data);
  d.actual_ship_date:=CASE WHEN p_intent='archive' THEN (now() AT TIME ZONE 'Asia/Shanghai')::date ELSE o.actual_ship_date END;
  UPDATE catalog.scm_dispatch_order SET plate_no=d.plate_no,pallets=d.pallets,
   purchase_inbound_no=d.purchase_inbound_no,logistics_no=d.logistics_no,
   actual_ship_date=d.actual_ship_date,updated_at=now() WHERE id=p_order;
  UPDATE catalog.scm_dispatch_order_item i SET actual_override=a.actual_override
   FROM jsonb_to_recordset(p_data->'items') a(id uuid,actual_override integer)
   WHERE i.order_id=p_order AND i.id=a.id;
  IF p_intent<>'archive' THEN RETURN p_order; END IF;

  SELECT count(*) INTO v_lines FROM catalog.scm_dispatch_order_item
   WHERE order_id=p_order AND coalesce(actual_override,boxes*pack)>0;
  IF v_lines=0 THEN RAISE EXCEPTION '本票至少需要一款商品有实发件数' USING ERRCODE='22023'; END IF;
  INSERT INTO catalog.shipment_source_snapshot(source_key,read_started_at,read_finished_at,status,ticket_count,item_count,read_by)
   VALUES('domestic_dispatch',now(),now(),'success',1,v_lines,v_actor) RETURNING id INTO v_snapshot;
  INSERT INTO catalog.shipment(source_key,ticket_key,ticket_no,market,customs_method,waybills_text,purchase_order,
   dispatched_text,status_class,received_basis,source_row_start,source_row_end,first_seen_snapshot_id,last_seen_snapshot_id)
   VALUES('domestic_dispatch',o.ticket_no,o.ticket_no,o.country,o.clearance,nullif(d.logistics_no,''),d.purchase_inbound_no,
    d.actual_ship_date::text,'in_transit','status_in_transit_zero',1,v_lines,v_snapshot,v_snapshot)
   RETURNING id INTO v_shipment;
  INSERT INTO catalog.shipment_item(shipment_id,source_key,item_key,product_name_raw,product_name_norm,shipped_quantity,
    received_quantity,receipt_basis,source_received_quantity,source_receipt_basis,source_note,product_id,source_sku,
    association_status,association_method,sort_index,last_seen_snapshot_id)
   SELECT v_shipment,'domestic_dispatch',i.id::text,r.name_cn,lower(btrim(r.name_cn)),coalesce(i.actual_override,i.boxes*i.pack),
    0,'status_in_transit_zero',0,'status_in_transit_zero',nullif(i.note,''),i.product_item_id,c.ice_code,
    'auto','domestic_dispatch',i.line_no,v_snapshot
   FROM catalog.scm_dispatch_order_item i JOIN catalog.item_current ic ON ic.item_id=i.product_item_id
   JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
   LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id
   WHERE i.order_id=p_order AND coalesce(i.actual_override,i.boxes*i.pack)>0;
  UPDATE catalog.scm_dispatch_order SET stage='archived',synced_shipment_id=v_shipment WHERE id=p_order;
  RETURN p_order;
 END IF;

 IF p_intent='return' AND o.stage='warehouse' THEN
  UPDATE catalog.scm_dispatch_order SET stage='pending',warehouse_ack_version=NULL,updated_at=now() WHERE id=p_order;
  RETURN p_order;
 END IF;
 IF p_intent='restore' AND o.stage='warehouse' THEN
  SELECT snapshot_json INTO v_restore FROM catalog.scm_dispatch_revision WHERE order_id=p_order AND version=(p_data->>'version')::integer;
  IF NOT FOUND THEN RAISE EXCEPTION '版本不存在' USING ERRCODE='22023'; END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,v_restore->'order');
 ELSIF p_intent IN ('create','save','send','admin_edit_archived') THEN
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,p_data);
  SELECT * INTO v_route FROM catalog.scm_dispatch_route WHERE id=(p_data->>'route_id')::uuid AND enabled;
  IF NOT FOUND AND (p_intent='create' OR p_data->>'route_id' IS NOT NULL) THEN
   RAISE EXCEPTION '请选择启用中的货代路线' USING ERRCODE='22023';
  END IF;
  d.country:=coalesce(v_route.country,o.country); d.carrier:=coalesce(v_route.carrier,o.carrier);
  d.clearance:=coalesce(v_route.clearance,o.clearance); d.channel:=coalesce(v_route.channel,o.channel);
  d.site:=coalesce(v_route.site,o.site);
  d.address:=coalesce(nullif(d.address,''),v_route.address,o.address);
  IF p_data ? 'overseas_warehouse' THEN
   IF d.overseas_warehouse IS NOT NULL
    AND (d.country,d.overseas_warehouse) IS DISTINCT FROM (o.country,o.overseas_warehouse)
    AND NOT EXISTS (SELECT 1 FROM catalog.scm_dispatch_route r
     WHERE r.country=d.country AND r.overseas_warehouse=d.overseas_warehouse)
    AND NOT EXISTS (SELECT 1 FROM catalog.inventory_warehouse w
     WHERE w.status='confirmed' AND w.external_name=d.overseas_warehouse
      AND (upper(w.market)=upper(d.country) OR CASE upper(w.market)
       WHEN 'PH' THEN '菲律宾' WHEN 'TH' THEN '泰国' WHEN 'VN' THEN '越南'
       WHEN 'MY' THEN '马来西亚' WHEN 'ID' THEN '印度尼西亚' WHEN 'SG' THEN '新加坡'
       WHEN 'KH' THEN '柬埔寨' END=d.country)) THEN
    RAISE EXCEPTION '请选择该国家对应的海外仓' USING ERRCODE='22023';
   END IF;
  ELSE
   d.overseas_warehouse:=CASE WHEN v_route.id IS NULL THEN o.overseas_warehouse ELSE v_route.overseas_warehouse END;
  END IF;
  d.inbound_system:=CASE WHEN v_route.id IS NULL THEN o.inbound_system ELSE v_route.inbound_system END;
  d.head_mark_text:=coalesce(d.head_mark_text,v_route.mark_rule_json->>'text');
  IF p_intent='create' OR NOT (p_data ? 'overseas_mark_text') THEN
   SELECT m.mark_text INTO d.overseas_mark_text FROM catalog.scm_overseas_warehouse_mark m
    WHERE m.overseas_warehouse=d.overseas_warehouse
     AND m.country IN (d.country,CASE upper(d.country)
      WHEN 'PH' THEN '菲律宾' WHEN 'TH' THEN '泰国' WHEN 'VN' THEN '越南'
      WHEN 'MY' THEN '马来西亚' WHEN 'ID' THEN '印度尼西亚' WHEN 'SG' THEN '新加坡'
      WHEN 'KH' THEN '柬埔寨' END)
    ORDER BY (m.country=d.country) DESC LIMIT 1;
  END IF;
 ELSE
  RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023';
 END IF;

 d.hold_status:=coalesce(d.hold_status,o.hold_status,'normal');
 d.hold_reason:=CASE WHEN d.hold_status='abnormal' THEN
  CASE WHEN p_intent='restore' OR p_data ? 'hold_reason' THEN nullif(btrim(d.hold_reason),'') ELSE o.hold_reason END
 END;
 IF p_intent<>'create' THEN v_before:=catalog.dispatch_snapshot(p_order); END IF;
 IF p_intent='create' THEN
  d.warehouse_code:=coalesce(nullif(btrim(d.warehouse_code),''),'xinlan');
  IF v_warehouses IS NOT NULL AND NOT (d.warehouse_code=ANY(v_warehouses)) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM catalog.scm_domestic_warehouse w WHERE w.code=d.warehouse_code AND w.is_active) THEN
   RAISE EXCEPTION '请选择启用中的国内仓' USING ERRCODE='22023';
  END IF;
  INSERT INTO catalog.scm_dispatch_order(id,ticket_no,plan_date,urgency,country,carrier,clearance,channel,cargo,
   site,address,overseas_warehouse,inbound_system,head_mark_text,overseas_mark_text,warehouse_code,created_by,contract_no,logistics_no,hold_status,hold_reason)
  VALUES(p_order,'DD-'||to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYYMMDD')||'-'||upper(replace(p_order::text,'-','')),
   d.plan_date,d.urgency,d.country,d.carrier,d.clearance,d.channel,d.cargo,d.site,d.address,d.overseas_warehouse,
   d.inbound_system,d.head_mark_text,d.overseas_mark_text,d.warehouse_code,v_actor,
   nullif(d.contract_no,''),d.logistics_no,d.hold_status,d.hold_reason);
 ELSE
  UPDATE catalog.scm_dispatch_order SET plan_date=d.plan_date,urgency=d.urgency,country=d.country,
   carrier=d.carrier,clearance=d.clearance,channel=d.channel,cargo=d.cargo,site=d.site,address=d.address,
   overseas_warehouse=d.overseas_warehouse,inbound_system=d.inbound_system,
   head_mark_text=d.head_mark_text,overseas_mark_text=d.overseas_mark_text,product_label_note=d.product_label_note,
   extra_mark_note=d.extra_mark_note,
   contract_no=CASE WHEN p_intent='restore' AND v_restore->'order' ? 'contract_no' OR p_data ? 'contract_no'
    THEN nullif(d.contract_no,'') ELSE o.contract_no END,
   logistics_no=CASE WHEN p_data ? 'logistics_no' THEN d.logistics_no ELSE o.logistics_no END,
   hold_status=d.hold_status,hold_reason=d.hold_reason,updated_at=now() WHERE id=p_order;
 END IF;
 DELETE FROM catalog.scm_dispatch_order_item WHERE order_id=p_order;
 INSERT INTO catalog.scm_dispatch_order_item(id,order_id,line_no,product_item_id,boxes,pack,actual_override,label,note)
 SELECT i.id,p_order,i.line_no,i.product_item_id,i.boxes,i.pack,
  CASE WHEN p_intent IN ('restore','admin_edit_archived') OR (p_intent='save' AND o.stage='warehouse' AND v_can_ship AND p_data ? 'plate_no')
   THEN i.actual_override ELSE
   (SELECT (a->>'actual_override')::integer FROM jsonb_array_elements(v_before->'items') a WHERE a->>'id'=i.id::text)
  END,i.label,i.note
 FROM jsonb_populate_recordset(NULL::catalog.scm_dispatch_order_item,coalesce(v_restore->'items',p_data->'items')) i;
 IF p_intent='restore' THEN
  DELETE FROM catalog.scm_dispatch_attachment WHERE order_id=p_order AND kind IN ('head_mark','overseas_mark','product_label','extra_mark');
  INSERT INTO catalog.scm_dispatch_attachment
   SELECT * FROM jsonb_populate_recordset(NULL::catalog.scm_dispatch_attachment,v_restore->'attachments')
   WHERE kind IN ('head_mark','overseas_mark','product_label','extra_mark');
 END IF;
 IF p_intent='save' AND o.stage='warehouse' AND v_can_ship AND p_data ? 'plate_no' THEN
  UPDATE catalog.scm_dispatch_order SET plate_no=d.plate_no,pallets=d.pallets,
   purchase_inbound_no=d.purchase_inbound_no WHERE id=p_order;
 END IF;
 IF p_intent='admin_edit_archived' THEN
  UPDATE catalog.scm_dispatch_order SET plate_no=d.plate_no,pallets=d.pallets,
   purchase_inbound_no=d.purchase_inbound_no,actual_ship_date=d.actual_ship_date,
   outbound_reg_status=d.outbound_reg_status,outbound_reg_no=nullif(btrim(d.outbound_reg_no),''),
   outbound_reg_at=CASE WHEN d.outbound_reg_status='done' THEN coalesce(o.outbound_reg_at,now()) END,
   outbound_reg_by=CASE WHEN d.outbound_reg_status='done' THEN coalesce(o.outbound_reg_by,v_actor) END
   WHERE id=p_order;
  UPDATE catalog.shipment SET market=d.country,customs_method=d.clearance,
   waybills_text=nullif(d.logistics_no,''),purchase_order=d.purchase_inbound_no,dispatched_text=d.actual_ship_date::text
   WHERE id=o.synced_shipment_id AND source_key='domestic_dispatch'
   RETURNING id,last_seen_snapshot_id INTO v_shipment,v_snapshot;
  IF v_shipment IS NOT NULL THEN
   IF EXISTS (
    SELECT 1 FROM catalog.shipment_item si
    WHERE si.shipment_id=v_shipment AND si.source_key='domestic_dispatch'
     AND NOT EXISTS (SELECT 1 FROM catalog.scm_dispatch_order_item i WHERE i.order_id=p_order AND i.id::text=si.item_key
       AND coalesce(i.actual_override,i.boxes*i.pack)>0)
     AND (EXISTS (SELECT 1 FROM catalog.shipment_item_revision r WHERE r.shipment_item_id=si.id)
       OR EXISTS (SELECT 1 FROM catalog.shipment_item_association_revision r WHERE r.item_id=si.id)
       OR EXISTS (SELECT 1 FROM catalog.shipment_item_manual_revision r WHERE r.item_id=si.id))
   ) THEN
    RAISE EXCEPTION '该商品已在「物流在途」产生人工修订记录，无法移除或将实发件数改为零' USING ERRCODE='22023';
   END IF;
   DELETE FROM catalog.shipment_item si WHERE si.shipment_id=v_shipment AND si.source_key='domestic_dispatch'
    AND NOT EXISTS (SELECT 1 FROM catalog.scm_dispatch_order_item i WHERE i.order_id=p_order AND i.id::text=si.item_key
      AND coalesce(i.actual_override,i.boxes*i.pack)>0);
   INSERT INTO catalog.shipment_item(shipment_id,source_key,item_key,product_name_raw,product_name_norm,shipped_quantity,
    received_quantity,receipt_basis,source_received_quantity,source_receipt_basis,source_note,product_id,source_sku,
    association_status,association_method,sort_index,last_seen_snapshot_id)
   SELECT v_shipment,'domestic_dispatch',i.id::text,r.name_cn,lower(btrim(r.name_cn)),coalesce(i.actual_override,i.boxes*i.pack),
    0,'status_in_transit_zero',0,'status_in_transit_zero',nullif(i.note,''),i.product_item_id,c.ice_code,
    'auto','domestic_dispatch',i.line_no,v_snapshot
   FROM catalog.scm_dispatch_order_item i JOIN catalog.item_current ic ON ic.item_id=i.product_item_id
   JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
   LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id
   WHERE i.order_id=p_order AND coalesce(i.actual_override,i.boxes*i.pack)>0
   ON CONFLICT (shipment_id,item_key) DO UPDATE SET
    shipped_quantity=excluded.shipped_quantity,source_note=excluded.source_note,
    product_id=excluded.product_id,source_sku=excluded.source_sku,
    product_name_raw=excluded.product_name_raw,product_name_norm=excluded.product_name_norm,
    sort_index=excluded.sort_index;
  END IF;
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,'管理员修改历史单');
  RETURN p_order;
 END IF;
 IF p_intent='send' THEN
  SELECT snapshot_json INTO v_before FROM catalog.scm_dispatch_revision WHERE order_id=p_order AND version=o.current_version;
  UPDATE catalog.scm_dispatch_order SET stage='warehouse',updated_at=now(),
   warehouse_ack_version=CASE WHEN v_before IS NULL THEN current_version END WHERE id=p_order;
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,'下发仓库');
 ELSIF o.stage='warehouse' THEN
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,
   CASE WHEN p_intent='restore' THEN '回档至 v'||(p_data->>'version') ELSE '运营修改' END);
 END IF;
 RETURN p_order;
END $$;

CREATE OR REPLACE FUNCTION catalog.delete_domestic_dispatch(p_order uuid) RETURNS text[]
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_shipment uuid;
 v_paths text[];
BEGIN
 IF NOT catalog.is_admin() THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 SELECT s.id INTO v_shipment FROM catalog.scm_dispatch_order o LEFT JOIN catalog.shipment s
  ON s.id=o.synced_shipment_id AND s.source_key='domestic_dispatch' WHERE o.id=p_order;
 IF NOT FOUND THEN RAISE EXCEPTION '订单不存在' USING ERRCODE='22023'; END IF;
 IF EXISTS (SELECT 1 FROM catalog.shipment_revision r WHERE r.shipment_id=v_shipment)
  OR EXISTS (SELECT 1 FROM catalog.shipment_item i WHERE i.shipment_id=v_shipment AND (
   EXISTS (SELECT 1 FROM catalog.shipment_item_revision r WHERE r.shipment_item_id=i.id)
   OR EXISTS (SELECT 1 FROM catalog.shipment_item_association_revision r WHERE r.item_id=i.id)
   OR EXISTS (SELECT 1 FROM catalog.shipment_item_manual_revision r WHERE r.item_id=i.id)
  )) THEN
  RAISE EXCEPTION '该单已在「物流在途」产生人工修订记录，无法直接删除' USING ERRCODE='22023';
 END IF;
 SELECT ARRAY(
  SELECT storage_path FROM catalog.scm_dispatch_attachment WHERE order_id=p_order
  UNION
  SELECT a->>'storage_path' FROM catalog.scm_dispatch_revision v
   CROSS JOIN LATERAL jsonb_array_elements(v.snapshot_json->'attachments') a
   WHERE v.order_id=p_order
 ) INTO v_paths;
 DELETE FROM catalog.scm_dispatch_attachment WHERE order_id=p_order;
 DELETE FROM catalog.scm_dispatch_revision WHERE order_id=p_order;
 DELETE FROM catalog.scm_dispatch_order_item WHERE order_id=p_order;
 DELETE FROM catalog.scm_dispatch_order WHERE id=p_order;
 DELETE FROM catalog.shipment_item WHERE shipment_id=v_shipment AND source_key='domestic_dispatch';
 DELETE FROM catalog.shipment WHERE id=v_shipment AND source_key='domestic_dispatch';
 RETURN v_paths;
END $$;

REVOKE ALL ON FUNCTION catalog.delete_domestic_dispatch(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.delete_domestic_dispatch(uuid) TO ice_p0_02_app_runner;

COMMIT;
