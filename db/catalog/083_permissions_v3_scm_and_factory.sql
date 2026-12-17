SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.scm_procurement_scope() RETURNS text
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT CASE WHEN catalog.is_admin() THEN 'all' ELSE (
  SELECT r.procurement_scope FROM catalog.account_access a
  JOIN catalog.access_role r ON r.id=a.access_role_id WHERE a.profile_id=catalog.access_profile_id()
 ) END
$$;

CREATE OR REPLACE FUNCTION catalog.scm_dispatch_scope() RETURNS text[]
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 -- NULL grants all warehouses. An empty array grants none.
 SELECT CASE WHEN catalog.is_admin() OR EXISTS (
  SELECT 1 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE a.profile_id=catalog.access_profile_id() AND r.dispatch_scope='all'
 ) THEN NULL::text[] ELSE catalog.access_member_domestic_warehouses() END
$$;

CREATE OR REPLACE FUNCTION catalog.scm_product_factory(p_fields jsonb) RETURNS text
 LANGUAGE sql IMMUTABLE SET search_path='' AS $$
 SELECT CASE WHEN p_fields->'factory'->>'state'='observed' AND p_fields->'factory'->>'meaning'='value'
  THEN nullif(btrim(p_fields->'factory'->>'raw'),'') END
$$;

CREATE OR REPLACE FUNCTION catalog.scm_procurement_order_in_scope(p_order uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS (
  SELECT 1 FROM catalog.scm_purchase_order o
  LEFT JOIN catalog.item_current ic ON ic.item_id=o.product_item_id
  LEFT JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  WHERE o.id=p_order AND CASE catalog.scm_procurement_scope()
   WHEN 'all' THEN true
   WHEN 'assigned' THEN o.assignee_profile_id=catalog.access_profile_id()
   WHEN 'factory' THEN coalesce(catalog.scm_product_factory(r.fields),nullif(btrim(o.factory_name),''))=ANY(catalog.access_member_factories())
   ELSE false END
 )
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
  WHEN 'domesticInventory' THEN 'inventory.domestic.view'=ANY(r.permissions)
  WHEN 'catalog' THEN 'catalog.view'=ANY(r.permissions)
  WHEN 'operations' THEN r.can_view_operations
  WHEN 'sync' THEN r.can_view_sync
  WHEN 'procurement' THEN 'procurement.view'=ANY(r.permissions)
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

CREATE OR REPLACE FUNCTION catalog.read_procurement_orders_page(
  p_done_limit integer DEFAULT 50, p_done_offset integer DEFAULT 0, p_search text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.view');
  v_role text := CASE WHEN catalog.is_admin() THEN 'admin' ELSE coalesce(catalog.procurement_role(v_actor),'member') END;
  v_scope text := catalog.scm_procurement_scope();
  v_factories text[] := catalog.access_member_factories();
  v_can_create boolean := catalog.has_permission('procurement.create');
  v_can_fill boolean := catalog.has_permission('procurement.fill_date');
  v_can_invoice boolean := catalog.has_permission('procurement.invoice');
  v_can_price boolean := catalog.has_permission('procurement.view_price');
  v_today date := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_search text := nullif(lower(btrim(p_search)), '');
  v_buyers jsonb := '[]'::jsonb;
BEGIN
  IF v_can_create THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name)
      ORDER BY p.display_name, p.id), '[]'::jsonb) INTO v_buyers
    FROM public.profiles p
    JOIN catalog.account_access a ON a.profile_id = p.id
    JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.is_active AND p.deleted_at IS NULL AND r.role_type='internal' AND 'procurement.fill_date'=ANY(r.permissions);
  END IF;

  RETURN (
    WITH scoped AS NOT MATERIALIZED (
      SELECT o.*, p.display_name AS display_assignee, c.ice_code AS display_code,
        r.name_cn AS display_name_cn, r.fields, coalesce(catalog.scm_product_factory(r.fields),nullif(btrim(o.factory_name),'')) AS display_factory
      FROM catalog.scm_purchase_order o
      JOIN public.profiles p ON p.id = o.assignee_profile_id
      LEFT JOIN catalog.catalog_item_code c ON c.item_id = o.product_item_id
      LEFT JOIN catalog.item_current ic ON ic.item_id = o.product_item_id
      LEFT JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
      WHERE CASE v_scope
       WHEN 'all' THEN true
       WHEN 'assigned' THEN o.assignee_profile_id=v_actor
       WHEN 'factory' THEN coalesce(catalog.scm_product_factory(r.fields),nullif(btrim(o.factory_name),''))=ANY(v_factories)
       ELSE false END
    ), matching AS NOT MATERIALIZED (
      SELECT * FROM scoped
      WHERE received_qty >= qty AND (v_search IS NULL
        OR strpos(lower(order_no), v_search) > 0 OR strpos(lower(batch_no), v_search) > 0
        OR strpos(lower(display_code), v_search) > 0 OR strpos(lower(display_name_cn), v_search) > 0
        OR strpos(lower(display_factory), v_search) > 0)
    ), selected AS (
      SELECT * FROM scoped WHERE received_qty < qty
      UNION ALL
      (SELECT * FROM matching ORDER BY created_at DESC, id DESC
       LIMIT greatest(1, least(coalesce(p_done_limit, 50), 100)) OFFSET greatest(0, coalesce(p_done_offset, 0)))
    ), details AS (
      SELECT o.id, o.created_at, o.received_qty >= o.qty AS done,
        jsonb_build_object(
    'id', o.id, 'orderNo', o.order_no, 'batchNo', o.batch_no,
    'createdDate', (o.created_at AT TIME ZONE 'Asia/Shanghai')::date,
    'assigneeName', o.display_assignee, 'iceCode', o.display_code, 'nameCn', o.display_name_cn,
    'specification', o.fields->'specification'->>'raw', 'barcode', o.fields->'barcode'->>'raw',
    'qty', o.qty, 'receivedQty', o.received_qty,
    'factoryName', o.display_factory,
    'expectedDate', o.expected_date, 'invoiceStatus', o.invoice_status, 'status', o.status,
    'remark', o.remark, 'deadline', CASE
      WHEN o.received_qty < o.qty AND o.expected_date < v_today THEN 'overdue'
      WHEN o.received_qty < o.qty AND o.expected_date <= v_today + 3 THEN 'due_soon'
    END
  ) || CASE WHEN v_can_price THEN jsonb_build_object('unitPrice',o.unit_price) ELSE '{}'::jsonb END AS data FROM selected o
    )
    SELECT jsonb_build_object(
      'role', v_role, 'capabilities',jsonb_build_object('canCreate',v_can_create,'canFillDate',v_can_fill,'canInvoice',v_can_invoice,'canViewPrice',v_can_price), 'buyers', v_buyers,
      'activeOrders', coalesce(jsonb_agg(data ORDER BY created_at DESC, id DESC) FILTER (WHERE NOT done), '[]'::jsonb),
      'doneOrders', coalesce(jsonb_agg(data ORDER BY created_at DESC, id DESC) FILTER (WHERE done), '[]'::jsonb),
      'doneTotal', (SELECT count(*) FROM matching)
    ) FROM details
  );
END $$;

CREATE OR REPLACE FUNCTION catalog.read_procurement_orders() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.view');
  v_role text := CASE WHEN catalog.is_admin() THEN 'admin' ELSE coalesce(catalog.procurement_role(v_actor),'member') END;
  v_scope text := catalog.scm_procurement_scope();
  v_factories text[] := catalog.access_member_factories();
  v_can_create boolean := catalog.has_permission('procurement.create');
  v_can_fill boolean := catalog.has_permission('procurement.fill_date');
  v_can_invoice boolean := catalog.has_permission('procurement.invoice');
  v_can_price boolean := catalog.has_permission('procurement.view_price');
  v_today date := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_orders jsonb;
  v_buyers jsonb := '[]'::jsonb;
BEGIN

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', o.id, 'orderNo', o.order_no, 'batchNo', o.batch_no,
    'createdDate', (o.created_at AT TIME ZONE 'Asia/Shanghai')::date,
    'assigneeName', p.display_name, 'iceCode', c.ice_code, 'nameCn', r.name_cn,
    'specification', r.fields->'specification'->>'raw', 'barcode', r.fields->'barcode'->>'raw',
    'qty', o.qty, 'receivedQty', o.received_qty,
    'factoryName', coalesce(catalog.scm_product_factory(r.fields),nullif(btrim(o.factory_name),'')),
    'expectedDate', o.expected_date, 'invoiceStatus', o.invoice_status, 'status', o.status,
    'remark', o.remark, 'deadline', CASE
      WHEN o.received_qty < o.qty AND o.expected_date < v_today THEN 'overdue'
      WHEN o.received_qty < o.qty AND o.expected_date <= v_today + 3 THEN 'due_soon'
    END
  ) || CASE WHEN v_can_price THEN jsonb_build_object('unitPrice',o.unit_price) ELSE '{}'::jsonb END ORDER BY o.created_at DESC, o.id DESC), '[]'::jsonb) INTO v_orders
  FROM catalog.scm_purchase_order o
  JOIN public.profiles p ON p.id = o.assignee_profile_id
  LEFT JOIN catalog.catalog_item_code c ON c.item_id = o.product_item_id
  LEFT JOIN catalog.item_current ic ON ic.item_id = o.product_item_id
  LEFT JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
  WHERE CASE v_scope
       WHEN 'all' THEN true
       WHEN 'assigned' THEN o.assignee_profile_id=v_actor
       WHEN 'factory' THEN coalesce(catalog.scm_product_factory(r.fields),nullif(btrim(o.factory_name),''))=ANY(v_factories)
       ELSE false END;

  IF v_can_create THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name)
      ORDER BY p.display_name, p.id), '[]'::jsonb) INTO v_buyers
    FROM public.profiles p
    JOIN catalog.account_access a ON a.profile_id = p.id
    JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.is_active AND p.deleted_at IS NULL AND r.role_type='internal' AND 'procurement.fill_date'=ANY(r.permissions);
  END IF;

  RETURN jsonb_build_object('role', v_role, 'capabilities',jsonb_build_object('canCreate',v_can_create,'canFillDate',v_can_fill,'canInvoice',v_can_invoice,'canViewPrice',v_can_price), 'orders', v_orders, 'buyers', v_buyers);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_member_catalog_items(p_search text,p_page integer,p_item uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_search text:=lower(btrim(coalesce(p_search,''))); v_page integer; v_count integer; v_rows jsonb;
 v_is_factory boolean:=EXISTS (
  SELECT 1 FROM catalog.account_access a JOIN catalog.access_role r ON r.id=a.access_role_id
  WHERE a.profile_id=catalog.access_profile_id() AND r.role_type='factory'
 );
 v_factories text[]:=catalog.access_member_factories();
BEGIN
 PERFORM catalog.require_permission('catalog.view');
 WITH items AS (
  SELECT i.id,c.ice_code,r.name_cn,
   r.fields->'englishName'->>'raw' AS english_name,
   r.fields->'specification'->>'raw' AS specification,
   r.fields->'barcode'->>'raw' AS barcode,
   r.fields->'cartonQuantity'->>'raw' AS carton_quantity,r.fields->'packaging'->>'raw' AS packaging,
   catalog.scm_product_factory(r.fields) AS factory_name
  FROM catalog.catalog_item i
  JOIN catalog.item_current ic ON ic.item_id=i.id
  JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  LEFT JOIN catalog.catalog_item_code c ON c.item_id=i.id
  WHERE i.first_release_id IS NOT NULL AND (p_item IS NULL OR i.id=p_item)
   AND (catalog.is_admin() OR NOT v_is_factory OR catalog.scm_product_factory(r.fields)=ANY(v_factories))
 ), filtered AS (
  SELECT * FROM items
  WHERE p_item IS NOT NULL OR v_search='' OR
   strpos(lower(concat_ws(' ',ice_code,name_cn,english_name,specification,barcode)),v_search)>0
 ), count_result AS (
  SELECT count(*)::integer AS total,
   least(greatest(1,coalesce(p_page,1)),greatest(1,ceil(count(*)/50.0)::integer)) AS page
  FROM filtered
 ), paged AS (
  SELECT * FROM filtered ORDER BY ice_code NULLS LAST,name_cn,id
  LIMIT 50 OFFSET (SELECT 50*(page-1) FROM count_result)
 )
 SELECT total,page,coalesce((SELECT jsonb_agg(jsonb_build_object(
  'itemId',i.id,'iceCode',i.ice_code,'nameCn',i.name_cn,'englishName',i.english_name,
  'specification',i.specification,'barcode',i.barcode,'cartonQuantity',i.carton_quantity,'packaging',i.packaging,'factoryName',i.factory_name) ORDER BY i.ice_code NULLS LAST,i.name_cn,i.id)
  FROM paged i),'[]'::jsonb)
 INTO v_count,v_page,v_rows FROM count_result;
 RETURN jsonb_build_object('total',v_count,'page',v_page,'rows',v_rows);
END $$;


CREATE OR REPLACE FUNCTION catalog.search_procurement_products(p_search text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('procurement.create');
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(products) ORDER BY "iceCode" NULLS LAST,"nameCn","itemId") FROM (
  SELECT i.id AS "itemId",c.ice_code AS "iceCode",r.name_cn AS "nameCn",
   r.fields->'specification'->>'raw' AS specification,r.fields->'barcode'->>'raw' AS barcode
  FROM catalog.catalog_item i
  JOIN catalog.item_current ic ON ic.item_id=i.id
  JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  LEFT JOIN catalog.catalog_item_code c ON c.item_id=i.id
  WHERE i.first_release_id IS NOT NULL AND strpos(lower(concat_ws(' ',c.ice_code,r.name_cn,
   r.fields->'englishName'->>'raw',r.fields->'specification'->>'raw',r.fields->'barcode'->>'raw')),lower(p_search))>0
  ORDER BY c.ice_code NULLS LAST,r.name_cn,i.id LIMIT 50
 ) products),'[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.create_procurement_orders(
  p_assignee uuid, p_batch text, p_items uuid[], p_quantities integer[], p_invoice text, p_remark text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.create');
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    JOIN catalog.account_access a ON a.profile_id = p.id
    JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.id = p_assignee AND p.is_active AND p.deleted_at IS NULL AND r.role_type='internal' AND 'procurement.fill_date'=ANY(r.permissions)
  ) THEN RAISE EXCEPTION 'PROCUREMENT_BUYER_UNAVAILABLE' USING ERRCODE='22023'; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_items) AS line(item_id)
    WHERE NOT EXISTS (
      SELECT 1 FROM catalog.catalog_item i
      JOIN catalog.item_current ic ON ic.item_id = i.id
      WHERE i.id = line.item_id AND i.first_release_id IS NOT NULL
    )
  ) THEN RAISE EXCEPTION 'PROCUREMENT_PRODUCT_UNAVAILABLE' USING ERRCODE='22023'; END IF;

  WITH lines AS (
    SELECT gen_random_uuid() AS order_id, item_id, qty
    FROM unnest(p_items, p_quantities) AS line(item_id, qty)
  )
  INSERT INTO catalog.scm_purchase_order (
    id, order_no, batch_no, assignee_profile_id, product_item_id, qty, invoice_status, remark, created_by
  )
  SELECT order_id, 'PO-' || to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYYMMDD') || '-' || left(order_id::text, 8),
    p_batch, p_assignee, item_id, qty,
    CASE WHEN catalog.has_permission('procurement.invoice') THEN p_invoice ELSE 'pending' END, p_remark, v_actor FROM lines;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_procurement_expected_date(p_order uuid, p_date date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_permission('procurement.fill_date');
  UPDATE catalog.scm_purchase_order
  SET expected_date = p_date,
      status = CASE WHEN status = 'wait_buyer' THEN 'producing' ELSE status END, updated_at = now()
  WHERE id=p_order AND catalog.scm_procurement_order_in_scope(p_order);
  IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_procurement_invoice(p_order uuid, p_invoice text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_permission('procurement.invoice');
  UPDATE catalog.scm_purchase_order SET invoice_status = p_invoice, updated_at = now()
  WHERE id=p_order AND catalog.scm_procurement_order_in_scope(p_order);
  IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;


CREATE OR REPLACE FUNCTION catalog.set_procurement_unit_price(p_order uuid,p_unit_price numeric) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('procurement.create');
 PERFORM catalog.require_permission('procurement.view_price');
 IF p_unit_price IS NOT NULL AND (p_unit_price<0 OR p_unit_price>=100000000 OR p_unit_price<>round(p_unit_price,4)) THEN
  RAISE EXCEPTION 'PROCUREMENT_UNIT_PRICE_INVALID' USING ERRCODE='22023';
 END IF;
 UPDATE catalog.scm_purchase_order SET unit_price=p_unit_price,updated_at=now()
 WHERE id=p_order AND catalog.scm_procurement_order_in_scope(p_order);
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION catalog.scm_dispatch_read_options(p_warehouses text[]) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT jsonb_build_object(
  'capabilities',jsonb_build_object('canManage',catalog.has_permission('dispatch.manage'),'canWarehouseWork',catalog.has_permission('dispatch.warehouse_work'),
    'canConfirmOutbound',catalog.has_permission('dispatch.confirm_outbound')),
  'domesticWarehouses',coalesce((SELECT jsonb_agg(jsonb_build_object('code',w.code,'name',w.name,'isActive',w.is_active) ORDER BY w.name)
   FROM catalog.scm_domestic_warehouse w WHERE (w.is_active OR EXISTS (
    SELECT 1 FROM catalog.scm_dispatch_order existing WHERE existing.warehouse_code=w.code
   )) AND (p_warehouses IS NULL OR w.code=ANY(p_warehouses))),'[]'::jsonb)
 )
$$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch_active() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
 v_can_manage boolean:=catalog.has_permission('dispatch.manage');
BEGIN
 RETURN jsonb_build_object('warehouse',v_warehouses[1],'isAdmin',catalog.is_admin(),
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
BEGIN
 CASE
  WHEN p_intent IN ('create','save','send','return','restore') THEN PERFORM catalog.require_permission('dispatch.manage');
  WHEN p_intent='ack' THEN PERFORM catalog.require_permission('dispatch.warehouse_work');
  WHEN p_intent IN ('archive','waybill') THEN PERFORM catalog.require_permission('dispatch.confirm_outbound');
  WHEN p_intent='warehouse' THEN
   IF NOT (catalog.has_permission('dispatch.warehouse_work') OR catalog.has_permission('dispatch.confirm_outbound')) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
   END IF;
  ELSE RAISE EXCEPTION '此订单当前无法执行该操作' USING ERRCODE='22023';
 END CASE;

 IF p_intent='create' THEN
  p_order:=gen_random_uuid();
 ELSE
  SELECT * INTO o FROM catalog.scm_dispatch_order WHERE id=p_order;
  IF NOT FOUND OR (o.stage='archived' AND p_intent<>'waybill') OR (v_warehouses IS NOT NULL AND NOT (o.warehouse_code=ANY(v_warehouses))) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 END IF;

 IF p_intent='waybill' THEN
  IF o.stage<>'archived' OR o.synced_shipment_id IS NULL THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  UPDATE catalog.scm_dispatch_order SET logistics_no=p_data->>'logistics_no',updated_at=now() WHERE id=p_order;
  UPDATE catalog.shipment SET waybills_text=p_data->>'logistics_no' WHERE id=o.synced_shipment_id;
  RETURN p_order;
 END IF;

 IF p_intent IN ('ack','warehouse','archive') THEN
  IF o.stage<>'warehouse' THEN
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
  d.warehouse_code:=coalesce(nullif(btrim(d.warehouse_code),''),'xinlan');
  IF v_warehouses IS NOT NULL AND NOT (d.warehouse_code=ANY(v_warehouses)) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM catalog.scm_domestic_warehouse w WHERE w.code=d.warehouse_code AND w.is_active) THEN
   RAISE EXCEPTION '请选择启用中的国内仓' USING ERRCODE='22023';
  END IF;
  INSERT INTO catalog.scm_dispatch_order(id,ticket_no,plan_date,urgency,country,carrier,clearance,channel,cargo,
   site,address,overseas_warehouse,inbound_system,head_mark_text,warehouse_code,created_by)
  VALUES(p_order,'DD-'||to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYYMMDD')||'-'||upper(replace(p_order::text,'-','')),
   d.plan_date,d.urgency,d.country,d.carrier,d.clearance,d.channel,d.cargo,d.site,d.address,d.overseas_warehouse,
   d.inbound_system,d.head_mark_text,d.warehouse_code,v_actor);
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

CREATE OR REPLACE FUNCTION catalog.search_domestic_dispatch_products(p_search text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('dispatch.manage');
 RETURN coalesce((SELECT jsonb_agg(q ORDER BY q.ice_code,q.name,q.product_item_id) FROM (
  SELECT ic.item_id AS product_item_id,c.ice_code,r.name_cn AS name,
   r.fields->'specification'->>'raw' AS specification,r.fields->'barcode'->>'raw' AS barcode,
   CASE WHEN btrim(r.fields->'cartonQuantity'->>'raw') ~ '^[1-9][0-9]{0,8}$'
    THEN (r.fields->'cartonQuantity'->>'raw')::integer END AS pack,
   CASE WHEN r.fields->'cartonWeight'->>'state'='observed'
       AND btrim(r.fields->'cartonWeight'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonWeight'->>'raw')::numeric,0) END AS carton_weight,
   CASE WHEN r.fields->'cartonVolume'->>'state'='observed'
       AND btrim(r.fields->'cartonVolume'->>'raw') ~ '^[0-9]{1,9}([.][0-9]{1,9})?$'
      THEN nullif((r.fields->'cartonVolume'->>'raw')::numeric,0) END AS carton_volume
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
 PERFORM catalog.require_permission('dispatch.manage');
 INSERT INTO catalog.scm_dispatch_route VALUES(coalesce(r.id,gen_random_uuid()),r.country,r.carrier,r.clearance,
  r.channel,r.site,r.address,r.overseas_warehouse,r.inbound_system,r.mark_rule_json,r.enabled)
 ON CONFLICT (id) DO UPDATE SET country=r.country,carrier=r.carrier,clearance=r.clearance,channel=r.channel,site=r.site,
  address=r.address,overseas_warehouse=r.overseas_warehouse,inbound_system=r.inbound_system,
  mark_rule_json=r.mark_rule_json,enabled=r.enabled;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_dispatch_route_option(p_field text,p_value text,p_enabled boolean) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('dispatch.manage');
 INSERT INTO catalog.scm_dispatch_route_option(field,value,enabled) VALUES(p_field,p_value,p_enabled)
 ON CONFLICT(field,value) DO UPDATE SET enabled=excluded.enabled;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_dispatch_route_options() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('dispatch.view');
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM catalog.scm_dispatch_route_option o),'[]');
END $$;

CREATE OR REPLACE FUNCTION catalog.domestic_dispatch_attachment(p_intent text,p_id uuid,p_order uuid,p_kind text,p_data jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid:=catalog.require_permission('dispatch.view');
 v_warehouses text[]:=catalog.scm_dispatch_scope();
 v_can_manage boolean:=catalog.has_permission('dispatch.manage');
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
 IF NOT FOUND OR (v_warehouses IS NOT NULL AND NOT (o.warehouse_code=ANY(v_warehouses)))
  OR (NOT v_can_manage AND o.stage NOT IN ('warehouse','archived')) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF p_intent='read' THEN
  RETURN to_jsonb(a)||jsonb_build_object('stage',o.stage,'warehouse_code',o.warehouse_code);
 END IF;
 IF o.stage='archived' THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF p_kind='delivery_slip' THEN
  IF o.stage<>'warehouse' OR NOT (catalog.has_permission('dispatch.warehouse_work') OR catalog.has_permission('dispatch.confirm_outbound')) THEN
   RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
 ELSE
  PERFORM catalog.require_permission('dispatch.manage');
 END IF;
 IF p_intent='check' THEN
  RETURN coalesce(to_jsonb(a),'{}')||jsonb_build_object('stage',o.stage,'warehouse_code',o.warehouse_code);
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

CREATE OR REPLACE FUNCTION catalog.require_scm_domestic_read() RETURNS uuid
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT catalog.require_permission('inventory.domestic.view')
$$;

REVOKE ALL ON FUNCTION catalog.require_scm_domestic_read() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.scm_procurement_scope() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.scm_dispatch_scope() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.scm_dispatch_read_options(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.scm_product_factory(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.scm_procurement_order_in_scope(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.require_menu_read(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.require_menu_read(text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_procurement_orders_page(integer,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_procurement_orders_page(integer,integer,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_procurement_orders() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_procurement_orders() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_member_catalog_items(text,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_member_catalog_items(text,integer,uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.search_procurement_products(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.search_procurement_products(text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_procurement_expected_date(uuid,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_procurement_expected_date(uuid,date) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_procurement_invoice(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_procurement_invoice(uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_procurement_unit_price(uuid,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_procurement_unit_price(uuid,numeric) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_domestic_dispatch_active() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch_active() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_domestic_dispatch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.save_domestic_dispatch(text,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_domestic_dispatch(text,uuid,jsonb) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.search_domestic_dispatch_products(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.search_domestic_dispatch_products(text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.save_domestic_dispatch_route(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_domestic_dispatch_route(jsonb) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_dispatch_route_option(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_dispatch_route_option(text,text,boolean) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_dispatch_route_options() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_dispatch_route_options() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.domestic_dispatch_attachment(text,uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.domestic_dispatch_attachment(text,uuid,uuid,text,jsonb) TO ice_p0_02_app_runner;

RESET ROLE;
