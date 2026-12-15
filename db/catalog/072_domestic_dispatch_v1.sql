SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_route (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 country text NOT NULL, carrier text NOT NULL, clearance text NOT NULL CHECK (clearance IN ('双清','正报')),
 channel text NOT NULL, site text NOT NULL, address text NOT NULL,
 overseas_warehouse text, inbound_system text, mark_rule_json jsonb NOT NULL DEFAULT '{}',
 enabled boolean NOT NULL DEFAULT true,
 UNIQUE(country,carrier,clearance,channel,site)
);

CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_order (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 ticket_no text NOT NULL UNIQUE, stage text NOT NULL DEFAULT 'pending' CHECK (stage IN ('pending','warehouse','archived')),
 warehouse_code text NOT NULL DEFAULT 'xinlan', plan_date date NOT NULL, urgency text NOT NULL,
 country text NOT NULL, carrier text NOT NULL, clearance text NOT NULL, channel text NOT NULL,
 cargo text NOT NULL, site text NOT NULL, address text NOT NULL, overseas_warehouse text, inbound_system text,
 purchase_inbound_no text, logistics_no text, head_mark_text text, overseas_mark_text text,
 product_label_note text, extra_mark_note text, plate_no text, pallets integer CHECK (pallets >= 0),
 actual_ship_date date, current_version integer NOT NULL DEFAULT 1, warehouse_ack_version integer,
 synced_shipment_id uuid REFERENCES catalog.shipment(id),
 created_by uuid NOT NULL REFERENCES public.profiles(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_order_item (
 id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES catalog.scm_dispatch_order(id),
 line_no integer NOT NULL, product_item_id uuid NOT NULL REFERENCES catalog.catalog_item(id),
 boxes integer NOT NULL CHECK (boxes > 0), pack integer NOT NULL CHECK (pack > 0),
 actual_override integer CHECK (actual_override >= 0), label text NOT NULL, note text NOT NULL,
 CHECK (boxes::bigint * pack <= 2147483647)
);

CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_revision (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES catalog.scm_dispatch_order(id),
 version integer NOT NULL, actor_id uuid NOT NULL REFERENCES public.profiles(id),
 summary text NOT NULL, diffs_json jsonb NOT NULL, snapshot_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(order_id,version)
);

CREATE TABLE IF NOT EXISTS catalog.scm_dispatch_attachment (
 id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES catalog.scm_dispatch_order(id),
 kind text NOT NULL CHECK (kind IN ('head_mark','overseas_mark','product_label','extra_mark','delivery_slip')),
 file_name text NOT NULL, storage_path text NOT NULL, size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 20971520),
 sha256 text NOT NULL, uploaded_by uuid NOT NULL REFERENCES public.profiles(id),
 created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON catalog.scm_dispatch_route,catalog.scm_dispatch_order,catalog.scm_dispatch_order_item,
 catalog.scm_dispatch_revision,catalog.scm_dispatch_attachment FROM PUBLIC, ice_p0_02_app_runner;
ALTER TABLE catalog.scm_dispatch_route ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_dispatch_order ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_dispatch_order_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_dispatch_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_dispatch_attachment ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION catalog.dispatch_warehouse() RETURNS text
 LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE v_actor uuid:=catalog.require_menu_read('domestic_dispatch');
BEGIN
 RETURN (SELECT p.domestic_warehouse_code FROM public.profiles p WHERE p.id=v_actor);
END
$$;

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
  UNION ALL
  SELECT 'order',k.kind,
   (SELECT jsonb_agg(jsonb_build_object('id',a->'id','name',a->'file_name')) FROM jsonb_array_elements(p_before->'attachments') a WHERE a->>'kind'=k.kind),
   (SELECT jsonb_agg(jsonb_build_object('id',a->'id','name',a->'file_name')) FROM jsonb_array_elements(v_after->'attachments') a WHERE a->>'kind'=k.kind)
  FROM unnest(ARRAY['head_mark','overseas_mark','product_label','extra_mark']) k(kind)
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object('target',target,'field',field,'old',old_value,'new',new_value)
  ORDER BY target,field),'[]') INTO v_diffs FROM fields WHERE old_value IS DISTINCT FROM new_value;
 UPDATE catalog.scm_dispatch_order SET current_version=current_version+CASE WHEN p_before IS NULL THEN 0 ELSE 1 END,
  updated_at=now() WHERE id=p_order RETURNING current_version INTO v_version;
 INSERT INTO catalog.scm_dispatch_revision(order_id,version,actor_id,summary,diffs_json,snapshot_json)
 VALUES(p_order,v_version,p_actor,p_summary,CASE WHEN p_before IS NULL THEN '[]' ELSE v_diffs END,v_after);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_warehouse text:=catalog.dispatch_warehouse();
BEGIN
 RETURN jsonb_build_object('warehouse',v_warehouse,
  'routes',CASE WHEN v_warehouse IS NULL THEN coalesce((SELECT jsonb_agg(r ORDER BY country,carrier,channel,site)
    FROM catalog.scm_dispatch_route r),'[]') ELSE '[]' END,
  'orders',coalesce((SELECT jsonb_agg(to_jsonb(o)||jsonb_build_object(
   'items',coalesce((SELECT jsonb_agg(to_jsonb(i)||jsonb_build_object('name',r.name_cn,'ice_code',c.ice_code) ORDER BY line_no)
     FROM catalog.scm_dispatch_order_item i
     JOIN catalog.item_current ic ON ic.item_id=i.product_item_id
     JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
     LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id WHERE i.order_id=o.id),'[]'),
   'attachments',coalesce((SELECT jsonb_agg(to_jsonb(a)-'storage_path' ORDER BY a.created_at,a.id)
     FROM catalog.scm_dispatch_attachment a WHERE a.order_id=o.id),'[]'),
   'revisions',coalesce((SELECT jsonb_agg((to_jsonb(v)-'snapshot_json')||jsonb_build_object('actor',p.display_name) ORDER BY v.version DESC)
     FROM catalog.scm_dispatch_revision v JOIN public.profiles p ON p.id=v.actor_id WHERE v.order_id=o.id),'[]'))
   ORDER BY o.created_at DESC,o.id) FROM catalog.scm_dispatch_order o
   WHERE v_warehouse IS NULL OR (o.warehouse_code=v_warehouse AND o.stage IN ('warehouse','archived'))),'[]'));
END $$;

CREATE OR REPLACE FUNCTION catalog.search_domestic_dispatch_products(p_search text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF catalog.dispatch_warehouse() IS NOT NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN coalesce((SELECT jsonb_agg(q ORDER BY q.ice_code,q.name,q.product_item_id) FROM (
  SELECT ic.item_id AS product_item_id,c.ice_code,r.name_cn AS name,
   r.fields->'specification'->>'raw' AS specification,r.fields->'barcode'->>'raw' AS barcode,
   CASE WHEN btrim(r.fields->'cartonQuantity'->>'raw') ~ '^[1-9][0-9]{0,8}$'
    THEN (r.fields->'cartonQuantity'->>'raw')::integer END AS pack
  FROM catalog.item_current ic JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  LEFT JOIN catalog.catalog_item_code c ON c.item_id=ic.item_id
  WHERE strpos(lower(concat_ws(' ',c.ice_code,r.name_cn,r.fields->'englishName'->>'raw',
   r.fields->'specification'->>'raw',r.fields->'barcode'->>'raw')),lower(p_search))>0
  ORDER BY c.ice_code,r.name_cn,ic.item_id LIMIT 50
 ) q),'[]');
END $$;

CREATE OR REPLACE FUNCTION catalog.save_domestic_dispatch_route(p_data jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r catalog.scm_dispatch_route:=jsonb_populate_record(NULL::catalog.scm_dispatch_route,p_data);
BEGIN
 IF catalog.dispatch_warehouse() IS NOT NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 INSERT INTO catalog.scm_dispatch_route VALUES(coalesce(r.id,gen_random_uuid()),r.country,r.carrier,r.clearance,
  r.channel,r.site,r.address,r.overseas_warehouse,r.inbound_system,r.mark_rule_json,r.enabled)
 ON CONFLICT (id) DO UPDATE SET country=r.country,carrier=r.carrier,clearance=r.clearance,channel=r.channel,site=r.site,
  address=r.address,overseas_warehouse=r.overseas_warehouse,inbound_system=r.inbound_system,
  mark_rule_json=r.mark_rule_json,enabled=r.enabled;
END $$;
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
  IF NOT FOUND OR o.stage='archived' OR (v_warehouse IS NOT NULL AND
     (o.stage<>'warehouse' OR o.warehouse_code<>v_warehouse)) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 END IF;

 IF p_intent IN ('ack','warehouse','archive') THEN
  IF v_warehouse IS NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
  IF p_intent='ack' THEN
   UPDATE catalog.scm_dispatch_order SET warehouse_ack_version=current_version,updated_at=now() WHERE id=p_order;
   RETURN p_order;
  END IF;
  d:=jsonb_populate_record(NULL::catalog.scm_dispatch_order,p_data);
  UPDATE catalog.scm_dispatch_order SET plate_no=d.plate_no,pallets=d.pallets,
   purchase_inbound_no=d.purchase_inbound_no,logistics_no=d.logistics_no,
   actual_ship_date=d.actual_ship_date,updated_at=now() WHERE id=p_order;
  UPDATE catalog.scm_dispatch_order_item i SET actual_override=a.actual_override
   FROM jsonb_to_recordset(p_data->'items') a(id uuid,actual_override integer)
   WHERE i.order_id=p_order AND i.id=a.id;
  IF p_intent='warehouse' THEN RETURN p_order; END IF;

  IF d.actual_ship_date IS NULL OR nullif(d.logistics_no,'') IS NULL THEN
   RAISE EXCEPTION '请填写物流单号和实际出库日期' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO v_lines FROM catalog.scm_dispatch_order_item
   WHERE order_id=p_order AND coalesce(actual_override,boxes*pack)>0;
  IF v_lines=0 THEN RAISE EXCEPTION '本票至少需要一款商品有实发件数' USING ERRCODE='22023'; END IF;
  INSERT INTO catalog.shipment_source_snapshot(source_key,read_started_at,read_finished_at,status,ticket_count,item_count,read_by)
   VALUES('domestic_dispatch',now(),now(),'success',1,v_lines,v_actor) RETURNING id INTO v_snapshot;
  INSERT INTO catalog.shipment(source_key,ticket_key,ticket_no,market,customs_method,waybills_text,purchase_order,
   dispatched_text,status_class,received_basis,source_row_start,source_row_end,first_seen_snapshot_id,last_seen_snapshot_id)
   VALUES('domestic_dispatch',o.ticket_no,o.ticket_no,o.country,o.clearance,d.logistics_no,d.purchase_inbound_no,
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
  d.overseas_warehouse:=CASE WHEN v_route.id IS NULL THEN o.overseas_warehouse ELSE v_route.overseas_warehouse END;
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

CREATE OR REPLACE FUNCTION catalog.domestic_dispatch_attachment(p_intent text,p_id uuid,p_order uuid,p_kind text,p_data jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid:=catalog.require_menu_read('domestic_dispatch');
 v_warehouse text:=catalog.dispatch_warehouse();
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
 IF NOT FOUND OR (v_warehouse IS NOT NULL AND
  (o.warehouse_code<>v_warehouse OR o.stage NOT IN ('warehouse','archived'))) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF p_intent IN ('check','read') THEN
  RETURN coalesce(to_jsonb(a),'{}')||jsonb_build_object('stage',o.stage,'warehouse_code',o.warehouse_code);
 END IF;
 IF o.stage='archived' OR (v_warehouse IS NOT NULL AND (o.stage<>'warehouse' OR p_kind<>'delivery_slip'))
  OR (v_warehouse IS NULL AND p_kind='delivery_slip') THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF o.stage='warehouse' AND p_kind<>'delivery_slip' THEN v_before:=catalog.dispatch_snapshot(p_order); END IF;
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
  PERFORM catalog.dispatch_record_revision(p_order,v_actor,v_before,'更新箱唛与标签');
 END IF;
 RETURN to_jsonb(a)||jsonb_build_object('retained',p_intent='remove' AND EXISTS (
  SELECT 1 FROM catalog.scm_dispatch_revision v
  CROSS JOIN LATERAL jsonb_array_elements(v.snapshot_json->'attachments') f
  WHERE v.order_id=p_order AND f->>'id'=p_id::text
 ));
END $$;

REVOKE ALL ON FUNCTION catalog.dispatch_warehouse(),catalog.dispatch_snapshot(uuid),
 catalog.dispatch_record_revision(uuid,uuid,jsonb,text),catalog.read_domestic_dispatch(),
 catalog.search_domestic_dispatch_products(text),catalog.save_domestic_dispatch_route(jsonb),
 catalog.save_domestic_dispatch(text,uuid,jsonb),catalog.domestic_dispatch_attachment(text,uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch(),catalog.search_domestic_dispatch_products(text),
 catalog.save_domestic_dispatch_route(jsonb),catalog.save_domestic_dispatch(text,uuid,jsonb),
 catalog.domestic_dispatch_attachment(text,uuid,uuid,text,jsonb) TO ice_p0_02_app_runner;

CREATE OR REPLACE FUNCTION catalog.shipment_current_source_key()
 RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT s.source_key FROM catalog.shipment_source_snapshot s WHERE s.source_key<>'domestic_dispatch'
 ORDER BY s.read_finished_at DESC,s.created_at DESC,s.id DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION catalog.shipment_latest_success_snapshot(p_source_key text)
 RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT s.id FROM catalog.shipment_source_snapshot s
 WHERE s.status='success' AND
  (s.source_key=p_source_key OR (p_source_key IS NULL AND s.source_key<>'domestic_dispatch'))
 ORDER BY s.read_finished_at DESC,s.created_at DESC,s.id DESC LIMIT 1
$$;

-- Preserve local definitions and their member-market guards while including the independent dispatch source.
DO $install$
DECLARE signature text; definition text;
BEGIN
 FOREACH signature IN ARRAY ARRAY['catalog.read_shipment_list(text,text,text,uuid,boolean,integer,integer)',
  'catalog.read_shipment_market_summary(text)','catalog.read_shipment_market_summary_v2(text)',
  'catalog.read_shipment_market_summary_v2(text,uuid[])','catalog.read_shipment_detail(uuid)',
  'catalog.read_shipment_source_status()']
 LOOP
  IF to_regprocedure(signature) IS NULL THEN CONTINUE; END IF;
  definition:=pg_get_functiondef(signature::regprocedure);
  IF strpos(definition,'''domestic_dispatch''')>0 THEN CONTINUE; END IF;
  definition:=replace(definition,'s.last_seen_snapshot_id=v_latest)',
   's.last_seen_snapshot_id=v_latest OR s.source_key=''domestic_dispatch'')');
  definition:=replace(definition,'(v_latest IS NOT NULL AND r.last_seen_snapshot_id=v_latest)',
   '(r.source_key=''domestic_dispatch'' OR (v_latest IS NOT NULL AND r.last_seen_snapshot_id=v_latest))');
  definition:=replace(definition,'s.last_seen_snapshot_id<>v_latest',
   's.last_seen_snapshot_id<>v_latest AND s.source_key<>''domestic_dispatch''');
  definition:=replace(definition,'i.last_seen_snapshot_id<>v_latest',
   'i.last_seen_snapshot_id<>v_latest AND i.source_key<>''domestic_dispatch''');
  definition:=replace(definition,'v_latest:=catalog.shipment_latest_success_snapshot(v_shipment.source_key);',
   'v_latest:=CASE WHEN v_shipment.source_key=''domestic_dispatch'' THEN v_shipment.last_seen_snapshot_id ELSE catalog.shipment_latest_success_snapshot(v_shipment.source_key) END;');
  IF signature='catalog.read_shipment_source_status()' THEN
   definition:=replace(definition,'WHERE s.status=''success''','WHERE s.status=''success'' AND s.source_key<>''domestic_dispatch''');
   definition:=regexp_replace(definition,'(FROM catalog.shipment_source_snapshot s)(\s+ORDER BY)',
    '\1 WHERE s.source_key<>''domestic_dispatch''\2','g');
  END IF;
  EXECUTE definition;
 END LOOP;
END
$install$;

RESET ROLE;
