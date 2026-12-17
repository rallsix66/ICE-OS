BEGIN;
SET LOCAL ROLE ice_p0_02_owner;

ALTER TABLE catalog.scm_dispatch_order
 ADD COLUMN IF NOT EXISTS contract_no text,
 ADD COLUMN IF NOT EXISTS hold_status text NOT NULL DEFAULT 'normal' CHECK (hold_status IN ('normal','abnormal')),
 ADD COLUMN IF NOT EXISTS hold_reason text;

CREATE TABLE IF NOT EXISTS catalog.scm_overseas_warehouse_mark (
 country text NOT NULL,
 overseas_warehouse text NOT NULL,
 mark_text text NOT NULL DEFAULT '',
 updated_by uuid REFERENCES public.profiles(id),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (country,overseas_warehouse)
);
ALTER TABLE catalog.scm_overseas_warehouse_mark ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON catalog.scm_overseas_warehouse_mark FROM PUBLIC, ice_p0_02_app_runner;

CREATE OR REPLACE FUNCTION catalog.read_overseas_warehouse_marks() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('dispatch.view');
 RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
  'country',country,'overseas_warehouse',overseas_warehouse,'mark_text',mark_text
 ) ORDER BY country,overseas_warehouse) FROM catalog.scm_overseas_warehouse_mark),'[]');
END $$;

CREATE OR REPLACE FUNCTION catalog.save_overseas_warehouse_mark(p_country text,p_warehouse text,p_mark_text text) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid:=catalog.require_permission('dispatch.manage');
BEGIN
 INSERT INTO catalog.scm_overseas_warehouse_mark(country,overseas_warehouse,mark_text,updated_by)
 VALUES(p_country,p_warehouse,p_mark_text,v_actor)
 ON CONFLICT (country,overseas_warehouse) DO UPDATE
 SET mark_text=excluded.mark_text,updated_by=excluded.updated_by,updated_at=now();
END $$;

REVOKE ALL ON FUNCTION catalog.read_overseas_warehouse_marks(),
 catalog.save_overseas_warehouse_mark(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_overseas_warehouse_marks(),
 catalog.save_overseas_warehouse_mark(text,text,text) TO ice_p0_02_app_runner;

-- The order row in the snapshot and read payloads includes the three new columns.
CREATE OR REPLACE FUNCTION catalog.dispatch_snapshot(p_order uuid) RETURNS jsonb
 LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object(
  'order',to_jsonb(o)-ARRAY['stage','current_version','warehouse_ack_version','updated_at','synced_shipment_id'],
  'items',coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.line_no) FROM catalog.scm_dispatch_order_item i WHERE i.order_id=o.id),'[]'),
  'attachments',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at,a.id)
   FROM catalog.scm_dispatch_attachment a WHERE a.order_id=o.id AND a.kind<>'delivery_slip'),'[]'))
 FROM catalog.scm_dispatch_order o WHERE o.id=p_order
$$;

-- Compare the ticket and each stable line id, so reordering and product additions are visible.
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
    AND (p_summary <> '运营修改' OR f.key NOT IN ('actual_override','plate_no','pallets','purchase_inbound_no','logistics_no','actual_ship_date'))
  UNION ALL
  SELECT 'order',k.kind,
   (SELECT jsonb_agg(jsonb_build_object('id',a->'id','name',a->'file_name')) FROM jsonb_array_elements(p_before->'attachments') a WHERE a->>'kind'=k.kind),
   (SELECT jsonb_agg(jsonb_build_object('id',a->'id','name',a->'file_name')) FROM jsonb_array_elements(v_after->'attachments') a WHERE a->>'kind'=k.kind)
  FROM unnest(ARRAY['head_mark','overseas_mark','product_label','extra_mark']) k(kind)
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('target',target,'field',field,'old',old_value,'new',new_value)
  ORDER BY target,field),'[]') INTO v_diffs FROM fields WHERE coalesce(nullif(old_value,'""'::jsonb),'null'::jsonb)
  IS DISTINCT FROM coalesce(nullif(new_value,'""'::jsonb),'null'::jsonb)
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
     AND (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses))
     AND (v_can_manage OR o.stage='warehouse')), '[]'::jsonb),
  'archivedCount', (SELECT count(*) FROM catalog.scm_dispatch_order o WHERE o.stage = 'archived'
    AND (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses)))) || catalog.scm_dispatch_read_options(v_warehouses);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch_archived_page(
  p_search text DEFAULT NULL, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_order_id uuid DEFAULT NULL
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
      SELECT o.id, o.created_at FROM catalog.scm_dispatch_order o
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
    ), page AS (
      SELECT id FROM matching ORDER BY created_at DESC, id LIMIT v_limit OFFSET v_offset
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
      'total', (SELECT count(*) FROM matching), 'limit', v_limit, 'offset', v_offset,
      'orders', coalesce((SELECT jsonb_agg(d.data ORDER BY d.created_at DESC, d.id)
        FROM page p JOIN details d USING (id)), '[]'::jsonb),
      'targetOrder', (SELECT d.data FROM target t JOIN details d USING (id))
    )
  ) || catalog.scm_dispatch_read_options(v_warehouses);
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
   WHERE (v_warehouses IS NULL OR o.warehouse_code=ANY(v_warehouses))
    AND (v_can_manage OR o.stage IN ('warehouse','archived'))),'[]')) || catalog.scm_dispatch_read_options(v_warehouses);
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
  IF NOT FOUND OR o.stage='archived' OR (v_warehouses IS NOT NULL AND NOT (o.warehouse_code=ANY(v_warehouses))) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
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
 ELSIF p_intent IN ('create','save','send') THEN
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
  CASE WHEN p_intent='restore' OR (p_intent='save' AND o.stage='warehouse' AND v_can_ship AND p_data ? 'plate_no')
   THEN i.actual_override ELSE
   (SELECT (a->>'actual_override')::integer FROM jsonb_array_elements(v_before->'items') a WHERE a->>'id'=i.id::text)
  END,i.label,i.note
 FROM jsonb_populate_recordset(NULL::catalog.scm_dispatch_order_item,coalesce(v_restore->'items',p_data->'items')) i;
 IF p_intent='restore' THEN
  DELETE FROM catalog.scm_dispatch_attachment WHERE order_id=p_order AND kind<>'delivery_slip';
  INSERT INTO catalog.scm_dispatch_attachment
   SELECT * FROM jsonb_populate_recordset(NULL::catalog.scm_dispatch_attachment,v_restore->'attachments');
 END IF;
 IF p_intent='save' AND o.stage='warehouse' AND v_can_ship AND p_data ? 'plate_no' THEN
  UPDATE catalog.scm_dispatch_order SET plate_no=d.plate_no,pallets=d.pallets,
   purchase_inbound_no=d.purchase_inbound_no WHERE id=p_order;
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

COMMIT;
