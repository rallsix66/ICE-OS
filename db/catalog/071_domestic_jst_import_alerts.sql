SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS catalog.scm_domestic_snapshot_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name text NOT NULL,
  file_sha256 text NOT NULL,
  created_by uuid NOT NULL REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS catalog.scm_domestic_snapshot_row (
  batch_id uuid NOT NULL REFERENCES catalog.scm_domestic_snapshot_batch(id),
  product_item_id uuid NOT NULL REFERENCES catalog.catalog_item(id),
  sku text NOT NULL,
  ice_code text NOT NULL,
  name_cn text,
  source_row integer NOT NULL,
  on_hand integer,
  available integer,
  PRIMARY KEY (batch_id, product_item_id)
);

CREATE TABLE IF NOT EXISTS catalog.scm_domestic_inventory_alert (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES catalog.scm_domestic_snapshot_batch(id),
  product_item_id uuid NOT NULL REFERENCES catalog.catalog_item(id),
  prev_on_hand integer NOT NULL,
  curr_on_hand integer NOT NULL,
  delta integer NOT NULL CHECK (delta <> 0 AND delta = curr_on_hand::bigint - prev_on_hand),
  reconciled_po_id uuid REFERENCES catalog.scm_purchase_order(id),
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (batch_id, product_item_id)
    REFERENCES catalog.scm_domestic_snapshot_row(batch_id, product_item_id)
);

ALTER TABLE catalog.scm_domestic_snapshot_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_domestic_snapshot_row ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.scm_domestic_inventory_alert ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE TRIGGER scm_domestic_snapshot_batch_immutable
  BEFORE UPDATE OR DELETE ON catalog.scm_domestic_snapshot_batch
  FOR EACH ROW EXECUTE FUNCTION catalog.reject_history_mutation();
CREATE OR REPLACE TRIGGER scm_domestic_snapshot_row_immutable
  BEFORE UPDATE OR DELETE ON catalog.scm_domestic_snapshot_row
  FOR EACH ROW EXECUTE FUNCTION catalog.reject_history_mutation();
REVOKE ALL ON catalog.scm_domestic_snapshot_batch, catalog.scm_domestic_snapshot_row,
  catalog.scm_domestic_inventory_alert FROM PUBLIC, ice_p0_02_app_runner;

CREATE OR REPLACE FUNCTION catalog.require_scm_domestic_read() RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE v_actor uuid := catalog.require_menu_read('domesticInventory');
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.profiles p
    LEFT JOIN catalog.account_access a ON a.profile_id = p.id
    LEFT JOIN catalog.access_role r ON r.id = a.access_role_id
    WHERE p.id = v_actor AND (p.domestic_warehouse_code IS NOT NULL OR r.preset_key IN ('finance', 'domestic_warehouse'))
  ) THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
  RETURN v_actor;
END $$;

CREATE OR REPLACE FUNCTION catalog.import_scm_domestic_snapshot(p_file text, p_sha text, p_rows jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_scm_domestic_read();
  v_prev uuid;
  v_batch uuid;
  v_invalid text;
  v_rows jsonb;
  v_alerts integer;
BEGIN
  PERFORM catalog.require_admin();
  SELECT id INTO v_prev FROM catalog.scm_domestic_snapshot_batch ORDER BY created_at DESC, id DESC LIMIT 1;

  WITH source AS (
    SELECT * FROM jsonb_to_recordset(p_rows) AS x(sku text, line integer, actual integer, available integer)
  ), reviewed AS (
    SELECT upper(btrim(link->>'sourceSku')) AS sku, (link->>'itemId')::uuid AS item_id
    FROM jsonb_array_elements(catalog.read_inventory_domestic_links()) AS link
    WHERE link->>'reviewState' = 'manual_selected' AND link->>'itemId' IS NOT NULL
  ), mapped AS (
    SELECT s.*, coalesce(code.item_id, (array_agg(DISTINCT r.item_id))[1]) AS item_id,
      code.item_id IS NULL AND count(DISTINCT r.item_id) <> 1 AS unresolved
    FROM source s
    LEFT JOIN catalog.catalog_item_code code ON code.ice_code = upper(s.sku)
    LEFT JOIN reviewed r ON r.sku = upper(s.sku) AND code.item_id IS NULL
    GROUP BY s.sku, s.line, s.actual, s.available, code.item_id
  ), products AS (
    SELECT m.*, c.ice_code, r.name_cn, count(*) OVER (PARTITION BY m.item_id) AS item_count
    FROM mapped m
    LEFT JOIN catalog.catalog_item_code c ON c.item_id = m.item_id
    LEFT JOIN catalog.item_current ic ON ic.item_id = m.item_id
    LEFT JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
  )
  SELECT jsonb_agg(to_jsonb(products)),
    min(sku) FILTER (WHERE unresolved OR ice_code IS NULL OR item_count > 1)
  INTO v_rows, v_invalid FROM products;

  IF v_invalid IS NOT NULL THEN
    RAISE EXCEPTION 'DOMESTIC_PRODUCT_MAPPING' USING ERRCODE='22023', DETAIL=v_invalid;
  END IF;

  INSERT INTO catalog.scm_domestic_snapshot_batch(file_name, file_sha256, created_by)
  VALUES (p_file, p_sha, v_actor) RETURNING id INTO v_batch;

  INSERT INTO catalog.scm_domestic_snapshot_row
    (batch_id, product_item_id, sku, ice_code, name_cn, source_row, on_hand, available)
  SELECT v_batch, item_id, sku, ice_code, name_cn, line, actual, available
  FROM jsonb_to_recordset(v_rows) AS x(
    item_id uuid, sku text, ice_code text, name_cn text, line integer, actual integer, available integer
  );

  INSERT INTO catalog.scm_domestic_inventory_alert(batch_id, product_item_id, prev_on_hand, curr_on_hand, delta)
  SELECT v_batch, curr.product_item_id, prev.on_hand, curr.on_hand, curr.on_hand - prev.on_hand
  FROM catalog.scm_domestic_snapshot_row curr
  JOIN catalog.scm_domestic_snapshot_row prev ON prev.batch_id = v_prev AND prev.product_item_id = curr.product_item_id
  WHERE curr.batch_id = v_batch AND curr.on_hand <> prev.on_hand;
  GET DIAGNOSTICS v_alerts = ROW_COUNT;
  RETURN v_alerts;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_scm_domestic_batches() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_scm_domestic_read();
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object('id', id, 'fileName', file_name, 'createdAt', created_at)
      ORDER BY created_at DESC, id DESC) FROM catalog.scm_domestic_snapshot_batch
  ), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_scm_domestic_snapshot(p_batch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_scm_domestic_read();
  RETURN (
    SELECT jsonb_build_object('id', b.id, 'fileName', b.file_name, 'fileSha256', b.file_sha256,
      'createdAt', b.created_at, 'rows', (
        SELECT jsonb_agg(jsonb_build_object(
          'itemId', r.product_item_id, 'sku', r.sku, 'iceCode', r.ice_code, 'nameCn', r.name_cn,
          'line', r.source_row, 'actual', r.on_hand, 'available', r.available
        ) ORDER BY r.source_row)
        FROM catalog.scm_domestic_snapshot_row r WHERE r.batch_id = b.id
      ))
    FROM catalog.scm_domestic_snapshot_batch b
    WHERE p_batch IS NULL OR b.id = p_batch
    ORDER BY b.created_at DESC, b.id DESC LIMIT 1
  );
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
        WHERE p.product_item_id = a.product_item_id AND p.received_qty < p.qty
      ) END
    ) ORDER BY a.created_at DESC, r.ice_code, a.id)
    FROM catalog.scm_domestic_inventory_alert a
    JOIN catalog.scm_domestic_snapshot_row r USING (batch_id, product_item_id)
  ), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.update_scm_domestic_alert(p_alert uuid, p_order uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_item uuid;
  v_delta integer;
  v_received integer;
BEGIN
  PERFORM catalog.require_scm_domestic_read();
  PERFORM catalog.require_admin();
  IF p_order IS NULL THEN
    UPDATE catalog.scm_domestic_inventory_alert SET is_read = true WHERE id = p_alert;
    IF NOT FOUND THEN RAISE EXCEPTION 'DOMESTIC_ALERT_UNAVAILABLE' USING ERRCODE='22023'; END IF;
    RETURN NULL;
  END IF;

  UPDATE catalog.scm_domestic_inventory_alert a SET reconciled_po_id = p_order, is_read = true
  WHERE a.id = p_alert AND a.delta > 0 AND a.reconciled_po_id IS NULL
    AND EXISTS (SELECT 1 FROM catalog.scm_purchase_order p WHERE p.id = p_order
      AND p.product_item_id = a.product_item_id AND p.received_qty < p.qty)
  RETURNING a.product_item_id, a.delta INTO v_item, v_delta;
  IF NOT FOUND THEN RAISE EXCEPTION 'DOMESTIC_ALERT_UNAVAILABLE' USING ERRCODE='22023'; END IF;

  UPDATE catalog.scm_purchase_order
  SET received_qty = received_qty + least(v_delta, qty - received_qty),
    status = CASE WHEN v_delta >= qty - received_qty THEN 'done' ELSE status END,
    updated_at = now()
  WHERE id = p_order AND product_item_id = v_item AND received_qty < qty
  RETURNING received_qty INTO v_received;
  IF NOT FOUND THEN RAISE EXCEPTION 'DOMESTIC_ALERT_UNAVAILABLE' USING ERRCODE='22023'; END IF;
  RETURN v_received;
END $$;

REVOKE ALL ON FUNCTION catalog.require_scm_domestic_read(),
  catalog.import_scm_domestic_snapshot(text,text,jsonb), catalog.read_scm_domestic_batches(),
  catalog.read_scm_domestic_snapshot(uuid), catalog.read_scm_domestic_alerts(),
  catalog.update_scm_domestic_alert(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.import_scm_domestic_snapshot(text,text,jsonb), catalog.read_scm_domestic_batches(),
  catalog.read_scm_domestic_snapshot(uuid), catalog.read_scm_domestic_alerts(),
  catalog.update_scm_domestic_alert(uuid,uuid) TO ice_p0_02_app_runner;

RESET ROLE;
