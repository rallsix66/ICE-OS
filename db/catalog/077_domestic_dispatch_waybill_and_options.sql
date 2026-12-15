SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.save_domestic_dispatch(p_intent text,p_order uuid,p_data jsonb) RETURNS uuid
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid:=catalog.require_menu_read('domestic_dispatch');
 v_warehouse text:=catalog.dispatch_warehouse();
 o catalog.scm_dispatch_order;
 d catalog.scm_dispatch_order;
 v_route catalog.scm_dispatch_route;
 v_before jsonb;
 v_restore jsonb;
 v_snapshot uuid;
 v_shipment uuid;
 v_lines integer;
BEGIN
 IF p_intent='create' THEN
  IF v_warehouse IS NOT NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
  p_order:=gen_random_uuid();
 ELSE
  SELECT * INTO o FROM catalog.scm_dispatch_order WHERE id=p_order;
  IF NOT FOUND OR (o.stage='archived' AND p_intent<>'waybill') OR (v_warehouse IS NOT NULL AND
     (o.stage<>'warehouse' OR o.warehouse_code<>v_warehouse)) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 END IF;

 IF p_intent='waybill' THEN
  IF NOT catalog.is_admin() OR o.stage<>'archived' OR o.synced_shipment_id IS NULL THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  UPDATE catalog.scm_dispatch_order SET logistics_no=p_data->>'logistics_no',updated_at=now() WHERE id=p_order;
  UPDATE catalog.shipment SET waybills_text=p_data->>'logistics_no' WHERE id=o.synced_shipment_id;
  RETURN p_order;
 END IF;

 IF p_intent IN ('ack','warehouse','archive') THEN
  IF o.stage<>'warehouse' OR (p_intent='ack' AND v_warehouse IS NULL)
   OR (p_intent='warehouse' AND v_warehouse IS NULL AND NOT catalog.is_admin())
   OR (p_intent='archive' AND NOT catalog.is_admin()) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  IF p_intent='ack' THEN
   UPDATE catalog.scm_dispatch_order SET warehouse_ack_version=current_version,updated_at=now() WHERE id=p_order;
   RETURN p_order;
  END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,p_data);
  d.actual_ship_date:=CASE WHEN p_intent='archive' THEN (now() AT TIME ZONE 'Asia/Shanghai')::date ELSE o.actual_ship_date END;
  UPDATE catalog.scm_dispatch_order SET plate_no=d.plate_no,pallets=d.pallets,
   purchase_inbound_no=d.purchase_inbound_no,logistics_no=d.logistics_no,
   actual_ship_date=d.actual_ship_date,updated_at=now() WHERE id=p_order;
  UPDATE catalog.scm_dispatch_order_item i SET actual_override=a.actual_override
   FROM jsonb_to_recordset(p_data->'items') a(id uuid,actual_override integer)
   WHERE i.order_id=p_order AND i.id=a.id;
  IF p_intent='warehouse' THEN RETURN p_order; END IF;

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

 IF v_warehouse IS NOT NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF p_intent='return' AND o.stage='warehouse' THEN
  UPDATE catalog.scm_dispatch_order SET stage='pending',warehouse_ack_version=NULL,updated_at=now() WHERE id=p_order;
  RETURN p_order;
 END IF;
 IF p_intent='send' AND o.stage='pending' THEN
  SELECT snapshot_json INTO v_before FROM catalog.scm_dispatch_revision WHERE order_id=p_order AND version=o.current_version;
  UPDATE catalog.scm_dispatch_order SET stage='warehouse',updated_at=now(),
   warehouse_ack_version=CASE WHEN v_before IS NULL THEN current_version END WHERE id=p_order;
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,'下发仓库');
  RETURN p_order;
 END IF;

 IF p_intent='restore' AND o.stage='warehouse' THEN
  SELECT snapshot_json INTO v_restore FROM catalog.scm_dispatch_revision WHERE order_id=p_order AND version=(p_data->>'version')::integer;
  IF NOT FOUND THEN RAISE EXCEPTION '版本不存在' USING ERRCODE='22023'; END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,v_restore->'order');
 ELSIF p_intent IN ('create','save') THEN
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
 ELSE
  RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023';
 END IF;

 IF p_intent<>'create' THEN v_before:=catalog.dispatch_snapshot(p_order); END IF;
 IF p_intent='create' THEN
  INSERT INTO catalog.scm_dispatch_order(id,ticket_no,plan_date,urgency,country,carrier,clearance,channel,cargo,
   site,address,overseas_warehouse,inbound_system,head_mark_text,created_by)
  VALUES(p_order,'DD-'||to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYYMMDD')||'-'||upper(replace(p_order::text,'-','')),
   d.plan_date,d.urgency,d.country,d.carrier,d.clearance,d.channel,d.cargo,d.site,d.address,d.overseas_warehouse,
   d.inbound_system,d.head_mark_text,v_actor);
 ELSE
  UPDATE catalog.scm_dispatch_order SET plan_date=d.plan_date,urgency=d.urgency,country=d.country,
   carrier=d.carrier,clearance=d.clearance,channel=d.channel,cargo=d.cargo,site=d.site,address=d.address,
   overseas_warehouse=d.overseas_warehouse,inbound_system=d.inbound_system,
   head_mark_text=d.head_mark_text,overseas_mark_text=d.overseas_mark_text,product_label_note=d.product_label_note,
   extra_mark_note=d.extra_mark_note,updated_at=now() WHERE id=p_order;
 END IF;
 DELETE FROM catalog.scm_dispatch_order_item WHERE order_id=p_order;
 INSERT INTO catalog.scm_dispatch_order_item(id,order_id,line_no,product_item_id,boxes,pack,actual_override,label,note)
 SELECT i.id,p_order,i.line_no,i.product_item_id,i.boxes,i.pack,
  CASE WHEN p_intent='restore' THEN i.actual_override ELSE
   (SELECT (a->>'actual_override')::integer FROM jsonb_array_elements(v_before->'items') a WHERE a->>'id'=i.id::text)
  END,i.label,i.note
 FROM jsonb_populate_recordset(NULL::catalog.scm_dispatch_order_item,coalesce(v_restore->'items',p_data->'items')) i;
 IF p_intent='restore' THEN
  DELETE FROM catalog.scm_dispatch_attachment WHERE order_id=p_order AND kind<>'delivery_slip';
  INSERT INTO catalog.scm_dispatch_attachment
   SELECT * FROM jsonb_populate_recordset(NULL::catalog.scm_dispatch_attachment,v_restore->'attachments');
 END IF;
 IF o.stage='warehouse' THEN
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,
   CASE WHEN p_intent='restore' THEN '回档至 v'||(p_data->>'version') ELSE '运营修改' END);
 END IF;
 RETURN p_order;
END $$;

CREATE TABLE catalog.scm_dispatch_route_option (
 field text NOT NULL CHECK (field IN ('country','carrier','channel')),
 value text NOT NULL CHECK (btrim(value) <> '' AND length(value) <= 1000),
 enabled boolean NOT NULL,
 PRIMARY KEY(field,value)
);
REVOKE ALL ON catalog.scm_dispatch_route_option FROM PUBLIC;

CREATE FUNCTION catalog.read_dispatch_route_options() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF catalog.dispatch_warehouse() IS NOT NULL THEN RETURN '[]'; END IF;
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM catalog.scm_dispatch_route_option o),'[]');
END $$;

CREATE FUNCTION catalog.set_dispatch_route_option(p_field text,p_value text,p_enabled boolean) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF catalog.dispatch_warehouse() IS NOT NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 INSERT INTO catalog.scm_dispatch_route_option(field,value,enabled) VALUES(p_field,p_value,p_enabled)
 ON CONFLICT(field,value) DO UPDATE SET enabled=excluded.enabled;
END $$;

REVOKE ALL ON FUNCTION catalog.read_dispatch_route_options(),catalog.set_dispatch_route_option(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_dispatch_route_options(),catalog.set_dispatch_route_option(text,text,boolean) TO ice_p0_02_app_runner;

RESET ROLE;
