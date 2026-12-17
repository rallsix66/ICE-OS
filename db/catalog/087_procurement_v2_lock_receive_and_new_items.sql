SET ROLE ice_p0_02_owner;

ALTER TABLE catalog.scm_purchase_order
  ADD COLUMN IF NOT EXISTS expected_date_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS progress_note text,
  ADD COLUMN IF NOT EXISTS closed_manually boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz;

UPDATE catalog.scm_purchase_order SET expected_date_locked=true WHERE expected_date IS NOT NULL AND NOT expected_date_locked;

CREATE TABLE IF NOT EXISTS catalog.scm_purchase_receipt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES catalog.scm_purchase_order(id) ON DELETE CASCADE,
  qty integer NOT NULL CHECK (qty <> 0),
  note text,
  file_name text,
  storage_path text,
  size_bytes integer CHECK (size_bytes BETWEEN 1 AND 20971520),
  sha256 text,
  created_by uuid NOT NULL REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scm_purchase_receipt_order_idx ON catalog.scm_purchase_receipt (order_id);

CREATE TABLE IF NOT EXISTS catalog.scm_purchase_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES catalog.scm_purchase_order(id) ON DELETE CASCADE,
  action text NOT NULL,
  detail jsonb NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scm_purchase_log_order_idx ON catalog.scm_purchase_log (order_id);

ALTER TABLE catalog.scm_purchase_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_purchase_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON catalog.scm_purchase_receipt, catalog.scm_purchase_log FROM PUBLIC, ice_p0_02_app_runner;

-- The write RPCs enforce order scope before changing a product.
DROP POLICY IF EXISTS procurement_read_published_baseline ON catalog.baseline_release;
CREATE POLICY procurement_read_published_baseline ON catalog.baseline_release FOR SELECT TO ice_p0_02_owner
  USING (published AND catalog.has_permission('procurement.create'));

DROP POLICY IF EXISTS procurement_create_item ON catalog.catalog_item;
CREATE POLICY procurement_create_item ON catalog.catalog_item FOR INSERT TO ice_p0_02_owner
  WITH CHECK (catalog.has_permission('procurement.create') AND confirmation_ref='PROCUREMENT_NEW_PRODUCT');

DROP POLICY IF EXISTS procurement_insert_code ON catalog.catalog_item_code;
CREATE POLICY procurement_insert_code ON catalog.catalog_item_code FOR INSERT TO ice_p0_02_owner
  WITH CHECK ((catalog.has_permission('procurement.create') AND evidence_ref='PROCUREMENT_NEW_PRODUCT')
    OR catalog.has_permission('procurement.fill_date'));

DROP POLICY IF EXISTS procurement_insert_revision ON catalog.item_revision;
CREATE POLICY procurement_insert_revision ON catalog.item_revision FOR INSERT TO ice_p0_02_owner
  WITH CHECK ((catalog.has_permission('procurement.create') AND reason='PROCUREMENT_NEW_PRODUCT')
    OR (catalog.has_permission('procurement.fill_date') AND reason='PROCUREMENT_CODE_ASSIGNED'));

DROP POLICY IF EXISTS procurement_insert_current ON catalog.item_current;
CREATE POLICY procurement_insert_current ON catalog.item_current FOR INSERT TO ice_p0_02_owner
  WITH CHECK (catalog.has_permission('procurement.create') AND revision=1 AND financial_revision IS NULL);

DROP POLICY IF EXISTS procurement_update_current ON catalog.item_current;
CREATE POLICY procurement_update_current ON catalog.item_current FOR UPDATE TO ice_p0_02_owner
  USING (catalog.has_permission('procurement.fill_date'))
  WITH CHECK (catalog.has_permission('procurement.fill_date'));

CREATE OR REPLACE FUNCTION catalog.procurement_default_price(p_item uuid, p_revision integer) RETURNS numeric
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE WHEN price < 100000000 THEN price END
  FROM (
    SELECT CASE WHEN f.payload->'cost'->>'state'='observed'
      AND f.payload->'cost'->>'meaning'='value'
      AND f.payload->'cost'->>'raw' ~ '^[0-9]+([.][0-9]+)?$'
      THEN round((f.payload->'cost'->>'raw')::numeric,4) END AS price
    FROM catalog_private.item_financial_revision f
    WHERE f.item_id=p_item AND f.financial_revision=p_revision
  ) AS cost;
$$;

DROP FUNCTION IF EXISTS catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text);
DROP FUNCTION IF EXISTS catalog.set_procurement_expected_date(uuid,date);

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
      SELECT o.*, (o.status = 'done' OR o.closed_manually OR o.received_qty >= o.qty) AS done, p.display_name AS display_assignee, c.ice_code AS display_code,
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
      WHERE done AND (v_search IS NULL
        OR strpos(lower(order_no), v_search) > 0 OR strpos(lower(batch_no), v_search) > 0
        OR strpos(lower(display_code), v_search) > 0 OR strpos(lower(display_name_cn), v_search) > 0
        OR strpos(lower(display_factory), v_search) > 0)
    ), selected AS (
      SELECT * FROM scoped WHERE NOT done
      UNION ALL
      (SELECT * FROM matching ORDER BY created_at DESC, id DESC
       LIMIT greatest(1, least(coalesce(p_done_limit, 50), 100)) OFFSET greatest(0, coalesce(p_done_offset, 0)))
    ), details AS (
      SELECT o.id, o.created_at, o.done,
        jsonb_build_object(
    'id', o.id, 'orderNo', o.order_no, 'batchNo', o.batch_no,
    'createdDate', (o.created_at AT TIME ZONE 'Asia/Shanghai')::date,
    'assigneeName', o.display_assignee, 'iceCode', o.display_code, 'nameCn', o.display_name_cn,
    'specification', o.fields->'specification'->>'raw', 'barcode', o.fields->'barcode'->>'raw',
    'qty', o.qty, 'receivedQty', o.received_qty,
    'factoryName', o.display_factory,
    'expectedDate', o.expected_date, 'invoiceStatus', o.invoice_status, 'status', o.status,
    'expectedDateLocked', o.expected_date_locked, 'progressNote', o.progress_note,
    'closedManually', o.closed_manually,
    'receipts', coalesce((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'qty', x.qty,
      'note', x.note, 'fileName', x.file_name, 'createdAt', x.created_at) ORDER BY x.created_at, x.id)
      FROM catalog.scm_purchase_receipt x WHERE x.order_id=o.id), '[]'::jsonb),
    'logs', coalesce((SELECT jsonb_agg(jsonb_build_object('action', x.action, 'detail', x.detail,
      'actorName', p.display_name, 'createdAt', x.created_at) ORDER BY x.created_at, x.id)
      FROM catalog.scm_purchase_log x JOIN public.profiles p ON p.id=x.actor_id WHERE x.order_id=o.id), '[]'::jsonb),
    'remark', o.remark, 'deadline', CASE
      WHEN NOT o.done AND o.expected_date < v_today THEN 'overdue'
      WHEN NOT o.done AND o.expected_date <= v_today + 3 THEN 'due_soon'
    END
  ) || CASE WHEN v_can_price THEN jsonb_build_object('unitPrice',o.unit_price) ELSE '{}'::jsonb END AS data FROM selected o
    )
    SELECT jsonb_build_object(
      'role', v_role, 'capabilities',jsonb_build_object('isAdmin',catalog.is_admin(),'canCreate',v_can_create,'canFillDate',v_can_fill,'canInvoice',v_can_invoice,'canViewPrice',v_can_price), 'buyers', v_buyers,
      'activeOrders', coalesce(jsonb_agg(data ORDER BY created_at DESC, id DESC) FILTER (WHERE NOT done), '[]'::jsonb),
      'doneOrders', coalesce(jsonb_agg(data ORDER BY created_at DESC, id DESC) FILTER (WHERE done), '[]'::jsonb),
      'doneTotal', (SELECT count(*) FROM matching)
    ) FROM details
  );
END $$;

CREATE OR REPLACE FUNCTION catalog.search_procurement_products(p_search text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('procurement.create');
 RETURN coalesce((SELECT jsonb_agg((to_jsonb(products) - 'defaultUnitPrice') ||
   CASE WHEN catalog.has_permission('procurement.view_price')
        THEN jsonb_build_object('defaultUnitPrice', "defaultUnitPrice") ELSE '{}'::jsonb END ORDER BY "iceCode" NULLS LAST,"nameCn","itemId") FROM (
  SELECT i.id AS "itemId",c.ice_code AS "iceCode",r.name_cn AS "nameCn",
   r.fields->'specification'->>'raw' AS specification,r.fields->'barcode'->>'raw' AS barcode,
   CASE WHEN catalog.has_permission('procurement.view_price') THEN catalog.procurement_default_price(ic.item_id, ic.financial_revision) END AS "defaultUnitPrice"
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
  p_assignee uuid, p_batch text, p_items uuid[], p_quantities integer[], p_invoice text, p_remark text, p_prices numeric[] DEFAULT NULL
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

  IF EXISTS (SELECT FROM unnest(p_prices) AS price
    WHERE price < 0 OR price >= 100000000 OR price <> round(price,4))
  THEN RAISE EXCEPTION 'PROCUREMENT_UNIT_PRICE_INVALID' USING ERRCODE='22023'; END IF;

  WITH lines AS (
    SELECT gen_random_uuid() AS order_id, item_id, qty, price
    FROM unnest(p_items, p_quantities, p_prices) AS line(item_id, qty, price)
  )
  INSERT INTO catalog.scm_purchase_order (
    id, order_no, batch_no, assignee_profile_id, product_item_id, qty, invoice_status, remark, created_by, unit_price
  )
  SELECT order_id, 'PO-' || to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYYMMDD') || '-' || left(order_id::text, 8),
    p_batch, p_assignee, lines.item_id, lines.qty,
    CASE WHEN catalog.has_permission('procurement.invoice') THEN p_invoice ELSE 'pending' END, p_remark, v_actor,
    CASE WHEN p_prices IS NOT NULL AND catalog.has_permission('procurement.view_price') THEN lines.price
         ELSE catalog.procurement_default_price(ic.item_id, ic.financial_revision) END
    FROM lines JOIN catalog.item_current ic ON ic.item_id=lines.item_id;
END $$;
CREATE OR REPLACE FUNCTION catalog.create_procurement_new_product(p_name_cn text, p_ice_code text, p_spec text, p_factory text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.create');
  v_release uuid;
  v_item uuid;
  v_fields jsonb;
BEGIN
  SELECT id INTO v_release FROM catalog.baseline_release WHERE published
    ORDER BY published_at DESC NULLS LAST, recorded_at DESC, id DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION '尚无已发布的商品库基线' USING ERRCODE='22023'; END IF;

  INSERT INTO catalog.catalog_item(first_release_id,new_product_confirmed,confirmation_ref)
    VALUES(v_release,true,'PROCUREMENT_NEW_PRODUCT') RETURNING id INTO v_item;
  IF nullif(btrim(p_ice_code),'') IS NOT NULL THEN
    INSERT INTO catalog.catalog_item_code(item_id,ice_code,evidence_ref)
      VALUES(v_item,btrim(p_ice_code),'PROCUREMENT_NEW_PRODUCT');
  END IF;

  v_fields := jsonb_strip_nulls(jsonb_build_object(
    'specification',CASE WHEN p_spec IS NOT NULL THEN jsonb_build_object('state','observed','meaning','value','raw',p_spec) END,
    'factory',CASE WHEN p_factory IS NOT NULL THEN jsonb_build_object('state','observed','meaning','value','raw',p_factory) END
  ));
  INSERT INTO catalog.item_revision(item_id,revision,ice_code_snapshot,name_cn,fields,evidence_ref,reason,actor_id)
    VALUES(v_item,1,nullif(btrim(p_ice_code),''),p_name_cn,v_fields,'PROCUREMENT_NEW_PRODUCT','PROCUREMENT_NEW_PRODUCT',v_actor);
  INSERT INTO catalog.item_current(item_id,revision) VALUES(v_item,1);
  RETURN jsonb_build_object('itemId',v_item,'iceCode',nullif(btrim(p_ice_code),''),
    'nameCn',p_name_cn,'specification',p_spec,'barcode',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.assign_procurement_product_code(p_order uuid, p_ice_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.fill_date');
  v_item uuid;
  v_revision integer;
BEGIN
  IF NOT catalog.scm_procurement_order_in_scope(p_order) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  SELECT product_item_id INTO v_item FROM catalog.scm_purchase_order WHERE id=p_order;
  IF EXISTS (SELECT FROM catalog.catalog_item_code WHERE item_id=v_item) THEN
    RAISE EXCEPTION 'CATALOG_CODE_IMMUTABLE' USING ERRCODE='22023';
  END IF;

  INSERT INTO catalog.catalog_item_code(item_id,ice_code,evidence_ref)
    VALUES(v_item,p_ice_code,p_order::text);
  INSERT INTO catalog.item_revision(item_id,revision,previous_revision,ice_code_snapshot,name_cn,fields,evidence_ref,reason,actor_id)
    SELECT r.item_id,r.revision+1,r.revision,p_ice_code,r.name_cn,r.fields,p_order::text,'PROCUREMENT_CODE_ASSIGNED',v_actor
    FROM catalog.item_current ic
    JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
    WHERE ic.item_id=v_item RETURNING revision INTO v_revision;
  UPDATE catalog.item_current SET revision=v_revision WHERE item_id=v_item;
  INSERT INTO catalog.scm_purchase_log(order_id,action,detail,actor_id)
    VALUES(p_order,'assign_code',jsonb_build_object('old',NULL,'new',p_ice_code),v_actor);
END $$;

CREATE OR REPLACE FUNCTION catalog.set_procurement_expected_date(p_order uuid, p_date date, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.fill_date');
  o catalog.scm_purchase_order;
BEGIN
  IF NOT catalog.scm_procurement_order_in_scope(p_order) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  SELECT * INTO o FROM catalog.scm_purchase_order WHERE id=p_order FOR UPDATE;
  IF o.expected_date_locked AND NOT catalog.is_admin() THEN
    RAISE EXCEPTION '预计交期已锁定，如需修改请联系管理员' USING ERRCODE='22023';
  END IF;
  IF p_date IS NULL OR (o.expected_date_locked AND nullif(btrim(p_reason),'') IS NULL) THEN
    RAISE EXCEPTION '请填写预计交期及修改原因' USING ERRCODE='22023';
  END IF;

  UPDATE catalog.scm_purchase_order SET expected_date=p_date,expected_date_locked=true,
    status=CASE WHEN status='wait_buyer' THEN 'producing' ELSE status END,updated_at=now()
    WHERE id=p_order;
  INSERT INTO catalog.scm_purchase_log(order_id,action,detail,actor_id)
    VALUES(p_order,CASE WHEN o.expected_date_locked THEN 'admin_change_date' ELSE 'accept_date' END,
      jsonb_build_object('old',o.expected_date,'new',p_date,'reason',p_reason),v_actor);
END $$;

CREATE OR REPLACE FUNCTION catalog.set_procurement_progress_note(p_order uuid, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_permission('procurement.fill_date');
  UPDATE catalog.scm_purchase_order SET progress_note=p_note,updated_at=now()
    WHERE id=p_order AND catalog.scm_procurement_order_in_scope(p_order);
  IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION catalog.record_procurement_receipt(p_order uuid, p_qty integer, p_note text, p_file jsonb DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.fill_date');
  o catalog.scm_purchase_order;
  v_received integer;
BEGIN
  IF NOT catalog.scm_procurement_order_in_scope(p_order) OR (p_qty < 0 AND NOT catalog.is_admin()) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  SELECT * INTO o FROM catalog.scm_purchase_order WHERE id=p_order FOR UPDATE;
  v_received := o.received_qty + p_qty;
  IF p_qty = 0 OR v_received < 0
    OR (p_qty > 0 AND (o.closed_manually OR o.status='done' OR o.received_qty >= o.qty))
    OR (p_qty < 0 AND nullif(btrim(p_note),'') IS NULL) THEN
    RAISE EXCEPTION '请检查入库数量、结单状态及冲红原因' USING ERRCODE='22023';
  END IF;

  UPDATE catalog.scm_purchase_order SET received_qty=v_received,updated_at=now(),
    status=CASE WHEN v_received >= qty OR closed_manually THEN 'done'
                WHEN p_qty < 0 THEN 'producing' ELSE status END
    WHERE id=p_order;
  INSERT INTO catalog.scm_purchase_receipt(order_id,qty,note,file_name,storage_path,size_bytes,sha256,created_by)
    VALUES(p_order,p_qty,p_note,p_file->>'file_name',p_file->>'storage_path',(p_file->>'size_bytes')::integer,p_file->>'sha256',v_actor);
  INSERT INTO catalog.scm_purchase_log(order_id,action,detail,actor_id)
    VALUES(p_order,CASE WHEN p_qty < 0 THEN 'admin_adjust_receive' ELSE 'receive' END,
      jsonb_build_object('old',o.received_qty,'new',v_received,'reason',p_note),v_actor);
  RETURN v_received;
END $$;

CREATE OR REPLACE FUNCTION catalog.close_procurement_order(p_order uuid, p_close boolean, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_permission('procurement.view');
  o catalog.scm_purchase_order;
BEGIN
  IF NOT catalog.is_admin() OR NOT catalog.scm_procurement_order_in_scope(p_order) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  SELECT * INTO o FROM catalog.scm_purchase_order WHERE id=p_order FOR UPDATE;
  IF nullif(btrim(p_reason),'') IS NULL OR o.closed_manually=p_close THEN
    RAISE EXCEPTION '请检查结单状态及原因' USING ERRCODE='22023';
  END IF;
  UPDATE catalog.scm_purchase_order SET closed_manually=p_close,
    closed_at=CASE WHEN p_close THEN now() END, updated_at=now(),
    status=CASE WHEN p_close OR received_qty >= qty THEN 'done'
                WHEN expected_date_locked THEN 'producing' ELSE 'wait_buyer' END
    WHERE id=p_order;
  INSERT INTO catalog.scm_purchase_log(order_id,action,detail,actor_id)
    VALUES(p_order,'manual_close',jsonb_build_object('old',o.closed_manually,'new',p_close,'reason',p_reason),v_actor);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_procurement_receipt_file(p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE f catalog.scm_purchase_receipt;
BEGIN
  PERFORM catalog.require_permission('procurement.view');
  SELECT * INTO f FROM catalog.scm_purchase_receipt WHERE id=p_id AND file_name IS NOT NULL;
  IF NOT FOUND OR NOT catalog.scm_procurement_order_in_scope(f.order_id) THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('file_name',f.file_name,'storage_path',f.storage_path,'sha256',f.sha256);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_scm_domestic_alerts() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_admin boolean := catalog.is_admin();
BEGIN
  PERFORM catalog.require_scm_domestic_read();
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', a.id, 'iceCode', r.ice_code, 'nameCn', r.name_cn, 'createdAt', a.created_at,
      'previous', a.prev_on_hand, 'current', a.curr_on_hand, 'delta', a.delta, 'isRead', a.is_read,
      'reconciled', a.reconciled_po_id IS NOT NULL,
      'orders', CASE WHEN v_admin AND a.delta > 0 AND a.reconciled_po_id IS NULL THEN (
        SELECT jsonb_agg(jsonb_build_object('id', p.id, 'orderNo', p.order_no, 'remaining', p.qty - p.received_qty)
          ORDER BY p.created_at, p.id)
        FROM catalog.scm_purchase_order p
        WHERE p.product_item_id = a.product_item_id AND p.received_qty < p.qty AND NOT p.closed_manually
      ) END
    ) ORDER BY a.created_at DESC, r.ice_code, a.id)
    FROM catalog.scm_domestic_inventory_alert a
    JOIN catalog.scm_domestic_snapshot_row r USING (batch_id, product_item_id)
  ), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.update_scm_domestic_alert(p_alert uuid, p_order uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_order catalog.scm_purchase_order;
  v_delta integer;

BEGIN
  PERFORM catalog.require_scm_domestic_read();
  PERFORM catalog.require_admin();
  IF p_order IS NULL THEN
    UPDATE catalog.scm_domestic_inventory_alert SET is_read = true WHERE id = p_alert;
    IF NOT FOUND THEN RAISE EXCEPTION 'DOMESTIC_ALERT_UNAVAILABLE' USING ERRCODE='22023'; END IF;
    RETURN NULL;
  END IF;

  SELECT * INTO v_order FROM catalog.scm_purchase_order WHERE id=p_order FOR UPDATE;
  UPDATE catalog.scm_domestic_inventory_alert a SET reconciled_po_id = p_order, is_read = true
  WHERE a.id = p_alert AND a.delta > 0 AND a.reconciled_po_id IS NULL
    AND a.product_item_id = v_order.product_item_id AND v_order.received_qty < v_order.qty
    AND NOT v_order.closed_manually
  RETURNING a.delta INTO v_delta;
  IF NOT FOUND THEN RAISE EXCEPTION 'DOMESTIC_ALERT_UNAVAILABLE' USING ERRCODE='22023'; END IF;
  RETURN catalog.record_procurement_receipt(p_order, least(v_delta, v_order.qty - v_order.received_qty),
    '聚水潭库存变动核销');
END $$;

REVOKE ALL ON FUNCTION catalog.procurement_default_price(uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION
  catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text,numeric[]),
  catalog.create_procurement_new_product(text,text,text,text),
  catalog.assign_procurement_product_code(uuid,text),
  catalog.set_procurement_expected_date(uuid,date,text),
  catalog.set_procurement_progress_note(uuid,text),
  catalog.record_procurement_receipt(uuid,integer,text,jsonb),
  catalog.close_procurement_order(uuid,boolean,text),
  catalog.read_procurement_receipt_file(uuid)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text,numeric[]),
  catalog.create_procurement_new_product(text,text,text,text),
  catalog.assign_procurement_product_code(uuid,text),
  catalog.set_procurement_expected_date(uuid,date,text),
  catalog.set_procurement_progress_note(uuid,text),
  catalog.record_procurement_receipt(uuid,integer,text,jsonb),
  catalog.close_procurement_order(uuid,boolean,text),
  catalog.read_procurement_receipt_file(uuid)
TO ice_p0_02_app_runner;

RESET ROLE;
