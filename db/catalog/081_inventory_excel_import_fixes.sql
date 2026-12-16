SET ROLE ice_p0_02_owner;

DROP FUNCTION IF EXISTS catalog.import_scm_domestic_snapshot(text,text,jsonb);
CREATE FUNCTION catalog.import_scm_domestic_snapshot(p_file text, p_sha text, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_scm_domestic_read();
  v_prev uuid;
  v_batch uuid;
  v_invalid text;
  v_rows jsonb;
  v_alerts integer;
  v_imported integer;
  v_missing jsonb;
BEGIN
  PERFORM catalog.require_admin();
  SELECT id INTO v_prev FROM catalog.scm_domestic_snapshot_batch ORDER BY created_at DESC, id DESC LIMIT 1;

  WITH source AS (
    SELECT * FROM ROWS FROM (
      jsonb_to_recordset(p_rows) AS (sku text, line integer, actual integer, available integer)
    ) WITH ORDINALITY AS x(sku, line, actual, available, row_number)
  ), reviewed AS (
    SELECT upper(btrim(link->>'sourceSku')) AS sku, (link->>'itemId')::uuid AS item_id
    FROM jsonb_array_elements(catalog.read_inventory_domestic_links()) AS link
    WHERE link->>'reviewState' = 'manual_selected' AND link->>'itemId' IS NOT NULL
  ), mapped AS (
    SELECT s.*, coalesce((array_agg(DISTINCT code.item_id))[1], (array_agg(DISTINCT r.item_id))[1]) AS item_id,
      count(DISTINCT code.item_id) > 1 OR count(DISTINCT r.item_id) > 1 AS ambiguous
    FROM source s
    LEFT JOIN catalog.catalog_item_code code ON upper(code.ice_code) = upper(s.sku)
    LEFT JOIN reviewed r ON r.sku = upper(s.sku)
    GROUP BY s.sku, s.line, s.actual, s.available, s.row_number
  ), products AS (
    SELECT m.*, c.ice_code, r.name_cn, count(*) OVER (PARTITION BY m.item_id) AS item_count
    FROM mapped m
    LEFT JOIN catalog.catalog_item_code c ON c.item_id = m.item_id
    LEFT JOIN catalog.item_current ic ON ic.item_id = m.item_id
    LEFT JOIN catalog.item_revision r ON r.item_id = ic.item_id AND r.revision = ic.revision
  )
  SELECT jsonb_agg(to_jsonb(products)) FILTER (WHERE ice_code IS NOT NULL),
    min(sku) FILTER (WHERE ambiguous OR (item_id IS NOT NULL AND item_count > 1))
  INTO v_rows, v_invalid FROM products;

  IF v_invalid IS NOT NULL THEN
    RAISE EXCEPTION 'DOMESTIC_PRODUCT_MAPPING' USING ERRCODE='22023', DETAIL=v_invalid;
  END IF;

  IF v_rows IS NULL THEN
    RAISE EXCEPTION 'DOMESTIC_NO_MATCHED_ROWS' USING ERRCODE='22023';
  END IF;

  INSERT INTO catalog.scm_domestic_snapshot_batch(file_name, file_sha256, created_by)
  VALUES (p_file, p_sha, v_actor) RETURNING id INTO v_batch;

  INSERT INTO catalog.scm_domestic_snapshot_row
    (batch_id, product_item_id, sku, ice_code, name_cn, source_row, on_hand, available)
  SELECT v_batch, item_id, sku, ice_code, name_cn, line, actual, available
  FROM jsonb_to_recordset(v_rows) AS x(
    item_id uuid, sku text, ice_code text, name_cn text, line integer, actual integer, available integer
  );
  GET DIAGNOSTICS v_imported = ROW_COUNT;

  INSERT INTO catalog.scm_domestic_inventory_alert(batch_id, product_item_id, prev_on_hand, curr_on_hand, delta)
  SELECT v_batch, curr.product_item_id, prev.on_hand, curr.on_hand, curr.on_hand - prev.on_hand
  FROM catalog.scm_domestic_snapshot_row curr
  JOIN catalog.scm_domestic_snapshot_row prev ON prev.batch_id = v_prev AND prev.product_item_id = curr.product_item_id
  WHERE curr.batch_id = v_batch AND curr.on_hand <> prev.on_hand;
  GET DIAGNOSTICS v_alerts = ROW_COUNT;
  SELECT coalesce(jsonb_agg(c.ice_code ORDER BY c.ice_code), '[]'::jsonb) INTO v_missing
  FROM catalog.catalog_item_code c
  WHERE NOT EXISTS (
    SELECT 1 FROM catalog.scm_domestic_snapshot_row r
    WHERE r.batch_id = v_batch AND r.ice_code = c.ice_code
  );
  RETURN jsonb_build_object('imported', v_imported, 'skipped', jsonb_array_length(p_rows) - v_imported,
    'alerts', v_alerts, 'missingCodes', v_missing);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_bigseller_upload_target() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_account uuid := catalog.inventory_bound_account_id();
BEGIN
  PERFORM catalog.require_admin();
  RETURN (
    SELECT jsonb_build_object('label', a.account_label, 'warehouses', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'externalId', w.external_warehouse_id, 'name', w.external_name,
        'included', w.status = 'confirmed' AND w.id = ANY(s.warehouse_ids)
      ) ORDER BY w.external_warehouse_id), '[]'::jsonb)
      FROM catalog.inventory_warehouse w WHERE w.account_id = a.id AND w.status IN ('confirmed', 'candidate', 'excluded')
    ))
    FROM catalog.inventory_source_account a
    JOIN catalog.inventory_sync_settings settings ON settings.account_id = a.id
    JOIN catalog.inventory_scope s ON s.id = settings.scope_id
    WHERE a.id = v_account AND a.status <> 'disabled'
  );
END $$;

REVOKE ALL ON FUNCTION catalog.import_scm_domestic_snapshot(text,text,jsonb),
  catalog.read_bigseller_upload_target() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.import_scm_domestic_snapshot(text,text,jsonb),
  catalog.read_bigseller_upload_target() TO ice_p0_02_app_runner;

RESET ROLE;
