SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS catalog.scm_purchase_order (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_no text NOT NULL UNIQUE,
  assignee_profile_id uuid NOT NULL REFERENCES public.profiles(id),
  product_item_id uuid NOT NULL REFERENCES catalog.catalog_item(id),
  qty integer NOT NULL CHECK (qty > 0),
  received_qty integer NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  factory_name text,
  unit_price numeric(12, 4),
  expected_date date,
  invoice_status text NOT NULL DEFAULT 'pending'
    CHECK (invoice_status IN ('pending', 'need_invoice', 'invoiced', 'no_invoice')),
  status text NOT NULL DEFAULT 'wait_buyer' CHECK (status IN ('wait_buyer', 'producing', 'done')),
  remark text,
  created_by uuid NOT NULL REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE catalog.scm_purchase_order
  ADD COLUMN IF NOT EXISTS batch_no text CHECK (btrim(batch_no) <> '');
ALTER TABLE catalog.scm_purchase_order ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON catalog.scm_purchase_order FROM PUBLIC, ice_p0_02_app_runner;

-- Only called inside procurement functions, after require_menu_read.
CREATE OR REPLACE FUNCTION catalog.procurement_role(p_actor uuid) RETURNS text
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE
    WHEN r.preset_key = 'domestic_warehouse' THEN NULL
    WHEN catalog.is_admin() THEN 'admin'
    WHEN r.preset_key IN ('buyer', 'finance') THEN r.preset_key
  END
  FROM public.profiles p
  LEFT JOIN catalog.account_access a ON a.profile_id = p.id
  LEFT JOIN catalog.access_role r ON r.id = a.access_role_id
  WHERE p.id = p_actor;
$$;

CREATE OR REPLACE FUNCTION catalog.read_procurement_orders() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_menu_read('procurement');
  v_role text := catalog.procurement_role(v_actor);
  v_today date := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_orders jsonb;
  v_buyers jsonb := '[]'::jsonb;
BEGIN
  IF v_role IS NULL THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', o.id, 'orderNo', o.order_no, 'batchNo', o.batch_no,
    'createdDate', (o.created_at AT TIME ZONE 'Asia/Shanghai')::date,
    'assigneeName', p.display_name, 'iceCode', c.ice_code, 'nameCn', r.name_cn,
    'specification', r.fields->'specification'->>'raw', 'barcode', r.fields->'barcode'->>'raw',
    'qty', o.qty, 'receivedQty', o.received_qty,
    'factoryName', coalesce(
      CASE WHEN r.fields->'factory'->>'state' = 'observed' AND r.fields->'factory'->>'meaning' = 'value'
        THEN nullif(btrim(r.fields->'factory'->>'raw'), '') END,
      nullif(btrim(o.factory_name), '')
    ),
    'expectedDate', o.expected_date, 'invoiceStatus', o.invoice_status, 'status', o.status,
    'remark', o.remark, 'deadline', CASE
      WHEN o.received_qty < o.qty AND o.expected_date < v_today THEN 'overdue'
      WHEN o.received_qty < o.qty AND o.expected_date <= v_today + 3 THEN 'due_soon'
    END
  ) ORDER BY o.created_at DESC, o.id DESC), '[]'::jsonb) INTO v_orders
  FROM catalog.scm_purchase_order o
  JOIN public.profiles p ON p.id = o.assignee_profile_id
  LEFT JOIN catalog.catalog_item_code c ON c.item_id = o.product_item_id
  LEFT JOIN catalog.item_current ic ON ic.item_id = o.product_item_id
  LEFT JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
  WHERE v_role IN ('admin', 'finance') OR o.assignee_profile_id = v_actor;

  IF v_role = 'admin' THEN
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name)
      ORDER BY p.display_name, p.id), '[]'::jsonb) INTO v_buyers
    FROM public.profiles p
    JOIN catalog.account_access a ON a.profile_id = p.id
    JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.is_active AND r.preset_key = 'buyer';
  END IF;

  RETURN jsonb_build_object('role', v_role, 'orders', v_orders, 'buyers', v_buyers);
END $$;

CREATE OR REPLACE FUNCTION catalog.search_procurement_products(p_search text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid := catalog.require_menu_read('procurement');
BEGIN
  IF catalog.procurement_role(v_actor) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  RETURN catalog.read_member_catalog_items(p_search, 1, NULL)->'rows';
END $$;

DROP FUNCTION IF EXISTS catalog.create_procurement_order(uuid,uuid,integer,text,text);
DROP FUNCTION IF EXISTS catalog.fill_procurement_factory(uuid,text,numeric,date);

CREATE OR REPLACE FUNCTION catalog.create_procurement_orders(
  p_assignee uuid, p_batch text, p_items uuid[], p_quantities integer[], p_invoice text, p_remark text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_menu_read('procurement');
BEGIN
  IF catalog.procurement_role(v_actor) IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    JOIN catalog.account_access a ON a.profile_id = p.id
    JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.id = p_assignee AND p.is_active AND r.preset_key = 'buyer'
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
    p_batch, p_assignee, item_id, qty, p_invoice, p_remark, v_actor FROM lines;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_procurement_expected_date(p_order uuid, p_date date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_menu_read('procurement');
  v_role text := catalog.procurement_role(v_actor);
BEGIN
  UPDATE catalog.scm_purchase_order
  SET expected_date = p_date,
      status = CASE WHEN status = 'wait_buyer' THEN 'producing' ELSE status END, updated_at = now()
  WHERE id = p_order AND (v_role = 'admin' OR (v_role = 'buyer' AND assignee_profile_id = v_actor));
  IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_procurement_invoice(p_order uuid, p_invoice text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid := catalog.require_menu_read('procurement');
BEGIN
  UPDATE catalog.scm_purchase_order SET invoice_status = p_invoice, updated_at = now()
  WHERE id = p_order AND catalog.procurement_role(v_actor) IN ('admin', 'finance');
  IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

REVOKE ALL ON FUNCTION catalog.procurement_role(uuid), catalog.read_procurement_orders(),
  catalog.search_procurement_products(text), catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text),
  catalog.set_procurement_expected_date(uuid,date), catalog.set_procurement_invoice(uuid,text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_procurement_orders(), catalog.search_procurement_products(text),
  catalog.create_procurement_orders(uuid,text,uuid[],integer[],text,text), catalog.set_procurement_expected_date(uuid,date),
  catalog.set_procurement_invoice(uuid,text) TO ice_p0_02_app_runner;

RESET ROLE;
