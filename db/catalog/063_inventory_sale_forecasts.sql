-- BigSeller forecasts belong to the registered export row. The reader joins them
-- to the exact batch row currently adopted by the warehouse, so partial syncs
-- retain the stock and predictions from the same observation.
SET ROLE ice_p0_02_owner;

ALTER TABLE catalog.inventory_run_row
 ADD COLUMN IF NOT EXISTS forecast_daily_sales numeric CHECK (forecast_daily_sales >= 0),
 ADD COLUMN IF NOT EXISTS estimated_sellable_days numeric CHECK (estimated_sellable_days >= 0);

DO $patch$
DECLARE definition text;
 old_columns constant text := 'activity_reserved_text,in_transit_text,row_hash,parse_status,reason)';
 new_columns constant text := 'activity_reserved_text,in_transit_text,row_hash,parse_status,reason,
   forecast_daily_sales,estimated_sellable_days)';
 old_values constant text := replace($old$   nullif(btrim(coalesce(v_e->>'reason','')),''));
  v_amt:=$old$,E'\r','');
 new_values constant text := replace($new$   nullif(btrim(coalesce(v_e->>'reason','')),''),
   CASE WHEN jsonb_typeof(v_e->'forecastDailySales')='number' THEN (v_e->>'forecastDailySales')::numeric END,
   CASE WHEN jsonb_typeof(v_e->'estimatedSellableDays')='number' THEN (v_e->>'estimatedSellableDays')::numeric END);
  v_amt:=$new$,E'\r','');
BEGIN
 definition:=replace(pg_get_functiondef('catalog.register_inventory_export(uuid,uuid,jsonb)'::regprocedure),E'\r','');
 IF strpos(definition,new_values)>0 THEN RETURN; END IF;
 IF length(definition)-length(replace(definition,old_columns,''))<>length(old_columns)
    OR length(definition)-length(replace(definition,old_values,''))<>length(old_values) THEN
  RAISE EXCEPTION 'INVENTORY_FORECAST_REGISTER_PATCH';
 END IF;
 EXECUTE replace(replace(definition,old_columns,new_columns),old_values,new_values);
END
$patch$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_sale_forecasts(p_items uuid[])
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_account uuid; v_scope uuid[]; v_rows jsonb;
BEGIN
 PERFORM catalog.require_inventory_read();
 v_account:=catalog.inventory_bound_account_id();
 IF v_account IS NULL THEN RETURN '[]'::jsonb; END IF;
 v_scope:=ARRAY(
  SELECT w.id FROM catalog.inventory_warehouse w
  JOIN jsonb_array_elements_text(catalog.inventory_scope_payload(v_account)->'warehouseIds') allowed(id)
   ON w.id=allowed.id::uuid
  WHERE w.account_id=v_account AND w.status='confirmed');

 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'itemId',e.item_id,'iceCode',c.ice_code,'itemName',r.name_cn,
  'warehouseId',e.warehouse_id,'warehouseName',e.warehouse_name,'market',e.market,
  'externalSku',e.external_sku,'unit',e.unit,'onHand',e.on_hand,'warehouseAvailable',e.warehouse_available,
  'batchId',e.batch_id,'observedAt',e.observed_at,
  'forecastDailySales',rr.forecast_daily_sales,'estimatedSellableDays',rr.estimated_sellable_days)
  ORDER BY e.item_id,e.market NULLS LAST,e.warehouse_name,e.external_sku),'[]'::jsonb)
 INTO v_rows
 FROM catalog.inventory_effective_rows(v_account,v_scope) e
 JOIN catalog.inventory_batch b ON b.id=e.batch_id
 LEFT JOIN catalog.inventory_run_row rr ON rr.run_id=b.run_id AND rr.excel_row=e.excel_row
 LEFT JOIN catalog.catalog_item_code c ON c.item_id=e.item_id
 LEFT JOIN catalog.item_current cur ON cur.item_id=e.item_id
 LEFT JOIN catalog.item_revision r ON r.item_id=cur.item_id AND r.revision=cur.revision
 WHERE p_items IS NULL OR e.item_id=ANY(p_items);
 RETURN v_rows;
END $$;

REVOKE ALL ON FUNCTION catalog.read_inventory_sale_forecasts(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_sale_forecasts(uuid[]) TO ice_p0_02_app_runner;

RESET ROLE;
