SET ROLE ice_p0_02_owner;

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
      FROM catalog.inventory_warehouse w WHERE w.account_id = a.id AND w.status IN ('confirmed', 'excluded')
    ))
    FROM catalog.inventory_source_account a
    JOIN catalog.inventory_sync_settings settings ON settings.account_id = a.id
    JOIN catalog.inventory_scope s ON s.id = settings.scope_id
    WHERE a.id = v_account AND a.status <> 'disabled'
  );
END $$;

CREATE OR REPLACE FUNCTION catalog.import_bigseller_workbook(
  p_account_label text, p_original_name text, p_observed timestamptz, p_payload jsonb, p_warehouses jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := catalog.require_admin();
  v_account uuid := catalog.inventory_bound_account_id();
  v_target jsonb := catalog.read_bigseller_upload_target();
  v_scope uuid;
  v_run uuid;
  v_lease uuid := gen_random_uuid();
  v_observed_warehouses jsonb;
  v_receipt jsonb;
  v_warehouse record;
  v_results jsonb := '[]'::jsonb;
BEGIN
  IF v_target IS NULL OR v_target->>'label' IS DISTINCT FROM p_account_label THEN
    RAISE EXCEPTION 'BIGSELLER_UPLOAD_ACCOUNT' USING ERRCODE='22023';
  END IF;
  IF p_observed IS NULL OR p_observed > now() THEN
    RAISE EXCEPTION 'BIGSELLER_UPLOAD_TIME' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_warehouses) = 0 THEN
    RAISE EXCEPTION 'BIGSELLER_UPLOAD_SCOPE' USING ERRCODE='22023';
  END IF;
  SELECT scope_id INTO v_scope FROM catalog.inventory_sync_settings WHERE account_id = v_account;
  SELECT jsonb_agg(warehouse) INTO v_observed_warehouses
  FROM jsonb_array_elements(v_target->'warehouses') AS warehouse
  WHERE EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_payload->'rows') AS line
    WHERE line->>'warehouseExternalId' = warehouse->>'externalId'
  );

  -- The upload uses the configured account and matches the workbook's warehouse names.
  -- Persist this separately from the normal worker's live session evidence.
  INSERT INTO catalog.inventory_sync_run (
    request_id, account_id, scope_id, trigger_kind, status, requested_by,
    started_at, lease_owner, lease_token, lease_expires_at, heartbeat_at, summary
  ) VALUES (
    gen_random_uuid(), v_account, v_scope, 'manual', 'publishing', v_actor,
    now(), 'excel-upload:' || v_actor, v_lease, now() + interval '120 seconds', now(),
    jsonb_build_object('source', 'manual_excel_upload', 'originalFileName', p_original_name,
      'accountVerification', 'configured_account', 'observationSource', 'workbook_created_at')
  ) RETURNING id INTO v_run;

  PERFORM catalog.register_inventory_export(v_run, v_lease, p_payload || jsonb_build_object(
    'exportFinishedAt', p_observed,
    'accountIdentity', jsonb_build_object('label', p_account_label, 'verified', true),
    'warehouseDiscovery', v_observed_warehouses
  ));

  FOR v_warehouse IN
    SELECT w.id, w.external_name, item->'rows' AS rows
    FROM jsonb_array_elements(p_warehouses) AS item
    LEFT JOIN catalog.inventory_warehouse w
      ON w.account_id = v_account AND w.external_warehouse_id = item->>'externalId'
  LOOP
    v_receipt := catalog.publish_inventory_warehouse(v_run, v_lease,
      jsonb_build_object('warehouseId', v_warehouse.id), v_warehouse.rows);
    v_results := v_results || jsonb_build_array(v_receipt || jsonb_build_object('warehouse', v_warehouse.external_name));
  END LOOP;

  PERFORM catalog.finish_inventory_run(v_run, v_lease, 'success', jsonb_build_object('uploadedWarehouses', v_results));
  PERFORM catalog.inventory_audit_write(v_actor, 'import_bigseller_workbook', v_run::text,
    jsonb_build_object('originalFileName', p_original_name, 'warehouses', v_results));
  RETURN v_results;
END $$;

REVOKE ALL ON FUNCTION catalog.read_bigseller_upload_target(),
  catalog.import_bigseller_workbook(text,text,timestamptz,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_bigseller_upload_target(),
  catalog.import_bigseller_workbook(text,text,timestamptz,jsonb,jsonb) TO ice_p0_02_app_runner;

RESET ROLE;
