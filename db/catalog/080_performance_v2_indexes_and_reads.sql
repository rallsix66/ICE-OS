SET ROLE ice_p0_02_owner;

CREATE INDEX IF NOT EXISTS scm_purchase_assignee_created_idx ON catalog.scm_purchase_order (assignee_profile_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS scm_purchase_created_idx ON catalog.scm_purchase_order (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS scm_purchase_open_product_idx ON catalog.scm_purchase_order (product_item_id, created_at, id) WHERE received_qty < qty;
CREATE INDEX IF NOT EXISTS scm_snapshot_batch_created_idx ON catalog.scm_domestic_snapshot_batch (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS scm_snapshot_row_source_idx ON catalog.scm_domestic_snapshot_row (batch_id, source_row);
CREATE INDEX IF NOT EXISTS scm_inventory_alert_created_idx ON catalog.scm_domestic_inventory_alert (created_at DESC, id);
CREATE INDEX IF NOT EXISTS scm_dispatch_stage_created_idx ON catalog.scm_dispatch_order (stage, created_at DESC, id);
CREATE INDEX IF NOT EXISTS scm_dispatch_warehouse_stage_idx ON catalog.scm_dispatch_order (warehouse_code, stage, created_at DESC, id);
CREATE INDEX IF NOT EXISTS scm_dispatch_synced_shipment_idx ON catalog.scm_dispatch_order (synced_shipment_id) WHERE synced_shipment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS scm_dispatch_item_line_idx ON catalog.scm_dispatch_order_item (order_id, line_no);
CREATE INDEX IF NOT EXISTS scm_dispatch_attachment_created_idx ON catalog.scm_dispatch_attachment (order_id, created_at, id);

CREATE OR REPLACE FUNCTION catalog.read_overview_warehouse_summary() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_aid uuid;
  v_scope uuid[];
BEGIN
  PERFORM catalog.require_inventory_read();
  v_aid := catalog.inventory_bound_account_id();
  v_scope := ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(
    catalog.inventory_scope_payload(v_aid)->'warehouseIds'
  ));
  RETURN (
    WITH unit_groups AS (
      SELECT warehouse_id, item_id, unit, count(*) AS row_count,
        sum(on_hand) AS on_hand, bool_or(on_hand IS NULL) AS unknown
      FROM catalog.inventory_effective_rows(v_aid, v_scope)
      GROUP BY warehouse_id, item_id, unit
    ), conflicts AS (
      -- 与旧首页一致：同仓同单位的重复 SKU 留在本仓待核，不参与跨仓单位比较。
      SELECT item_id FROM (SELECT DISTINCT item_id, unit FROM unit_groups WHERE row_count = 1) units
      GROUP BY item_id HAVING count(*) > 1
    ), warehouse_items AS (
      SELECT g.warehouse_id, g.item_id, sum(g.on_hand) AS on_hand,
        bool_or(g.row_count > 1 OR g.unit IS NULL OR g.unknown OR c.item_id IS NOT NULL) AS pending
      FROM unit_groups g LEFT JOIN conflicts c USING (item_id)
      GROUP BY g.warehouse_id, g.item_id
    ), totals AS (
      SELECT warehouse_id, sum(on_hand) FILTER (WHERE NOT pending) AS on_hand,
        count(*) FILTER (WHERE pending) AS pending
      FROM warehouse_items GROUP BY warehouse_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'warehouseId', w.id, 'name', w.external_name, 'market', w.market,
      'onHand', t.on_hand, 'onHandUnknownRows', 0, 'pendingProductCount', coalesce(t.pending, 0)
    ) ORDER BY w.external_warehouse_id), '[]'::jsonb)
    FROM catalog.inventory_warehouse w LEFT JOIN totals t ON t.warehouse_id = w.id
    WHERE w.status = 'confirmed' AND (catalog.is_admin() OR w.id = ANY(v_scope))
  );
END $$;

CREATE OR REPLACE FUNCTION catalog.read_scm_domestic_snapshot_item(p_item uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_scm_domestic_read();
  RETURN (
    SELECT jsonb_build_object('id', b.id, 'fileName', b.file_name, 'fileSha256', b.file_sha256,
      'createdAt', b.created_at, 'rows', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'itemId', r.product_item_id, 'sku', r.sku, 'iceCode', r.ice_code, 'nameCn', r.name_cn,
          'line', r.source_row, 'actual', r.on_hand, 'available', r.available
        ) ORDER BY r.source_row)
        FROM catalog.scm_domestic_snapshot_row r WHERE r.batch_id = b.id AND r.product_item_id = p_item
      ), '[]'::jsonb))
    FROM catalog.scm_domestic_snapshot_batch b
    ORDER BY b.created_at DESC, b.id DESC LIMIT 1
  );
END $$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch_active() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_warehouse text := catalog.dispatch_warehouse();
BEGIN
 RETURN jsonb_build_object('warehouse',v_warehouse,'isAdmin',catalog.is_admin(),
  'overseasWarehouses',CASE WHEN v_warehouse IS NULL THEN coalesce((
   SELECT jsonb_agg(DISTINCT jsonb_build_object('country',w.market,'name',w.external_name))
   FROM catalog.inventory_warehouse w WHERE w.status='confirmed' AND w.market IS NOT NULL
  ),'[]') ELSE '[]' END,
  'routes',CASE WHEN v_warehouse IS NULL THEN coalesce((SELECT jsonb_agg(r ORDER BY country,carrier,channel,site)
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
     AND (v_warehouse IS NULL OR (o.warehouse_code = v_warehouse AND o.stage = 'warehouse'))), '[]'::jsonb),
  'archivedCount', (SELECT count(*) FROM catalog.scm_dispatch_order o WHERE o.stage = 'archived'
    AND (v_warehouse IS NULL OR o.warehouse_code = v_warehouse)));
END $$;

CREATE OR REPLACE FUNCTION catalog.read_domestic_dispatch_archived_page(
  p_search text DEFAULT NULL, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_order_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_warehouse text := catalog.dispatch_warehouse();
  v_search text := nullif(lower(btrim(p_search)), '');
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
BEGIN
  RETURN (
    WITH matching AS NOT MATERIALIZED (
      SELECT o.id, o.created_at FROM catalog.scm_dispatch_order o
      WHERE o.stage = 'archived' AND (v_warehouse IS NULL OR o.warehouse_code = v_warehouse)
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
        AND (v_warehouse IS NULL OR o.warehouse_code = v_warehouse)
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
  );
END $$;

CREATE OR REPLACE FUNCTION catalog.read_procurement_orders_page(
  p_done_limit integer DEFAULT 50, p_done_offset integer DEFAULT 0, p_search text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_actor uuid := catalog.require_menu_read('procurement');
  v_role text := catalog.procurement_role(v_actor);
  v_today date := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_search text := nullif(lower(btrim(p_search)), '');
  v_buyers jsonb := '[]'::jsonb;
BEGIN
  IF v_role IS NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  IF v_role = 'admin' THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name)
      ORDER BY p.display_name, p.id), '[]'::jsonb) INTO v_buyers
    FROM public.profiles p
    JOIN catalog.account_access a ON a.profile_id = p.id
    JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.is_active AND r.preset_key = 'buyer';
  END IF;

  RETURN (
    WITH scoped AS NOT MATERIALIZED (
      SELECT o.*, p.display_name AS display_assignee, c.ice_code AS display_code,
        r.name_cn AS display_name_cn, r.fields, coalesce(
      CASE WHEN r.fields->'factory'->>'state' = 'observed' AND r.fields->'factory'->>'meaning' = 'value'
        THEN nullif(btrim(r.fields->'factory'->>'raw'), '') END,
      nullif(btrim(o.factory_name), '')
    ) AS display_factory
      FROM catalog.scm_purchase_order o
      JOIN public.profiles p ON p.id = o.assignee_profile_id
      LEFT JOIN catalog.catalog_item_code c ON c.item_id = o.product_item_id
      LEFT JOIN catalog.item_current ic ON ic.item_id = o.product_item_id
      LEFT JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
      WHERE v_role IN ('admin', 'finance') OR o.assignee_profile_id = v_actor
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
  ) AS data FROM selected o
    )
    SELECT jsonb_build_object(
      'role', v_role, 'buyers', v_buyers,
      'activeOrders', coalesce(jsonb_agg(data ORDER BY created_at DESC, id DESC) FILTER (WHERE NOT done), '[]'::jsonb),
      'doneOrders', coalesce(jsonb_agg(data ORDER BY created_at DESC, id DESC) FILTER (WHERE done), '[]'::jsonb),
      'doneTotal', (SELECT count(*) FROM matching)
    ) FROM details
  );
END $$;

REVOKE ALL ON FUNCTION catalog.read_overview_warehouse_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_overview_warehouse_summary() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_scm_domestic_snapshot_item(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_scm_domestic_snapshot_item(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_domestic_dispatch_active() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch_active() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_domestic_dispatch_archived_page(text,integer,integer,uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_procurement_orders_page(integer,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_procurement_orders_page(integer,integer,text) TO ice_p0_02_app_runner;

RESET ROLE;
