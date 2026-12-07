-- Expose the forecasts from the export row already joined to each warehouse batch row.
-- A mapping with no observation in the current batch has no current forecast.
SET ROLE ice_p0_02_owner;

DO $patch$
DECLARE
 definition text := pg_get_functiondef('catalog.read_inventory_warehouse_rows(text,text,text)'::regprocedure);
 part record;
BEGIN
 IF strpos(definition, '''forecastDailySales'',forecast_daily_sales') > 0 THEN RETURN; END IF;
 FOR part IN SELECT * FROM (VALUES
  ('rr.on_hand_text AS run_on_hand_text', 'rr.forecast_daily_sales,rr.estimated_sellable_days,', 1),
  ('x.observation_at,x.batch_id,x.excel_row,', 'x.forecast_daily_sales,x.estimated_sellable_days,', 4),
  ('NULL::timestamptz,ws.last_batch_id,NULL::integer,', 'NULL::numeric,NULL::numeric,', 1),
  ('''observationAt'',observation_at,''batchId'',batch_id,''excelRow'',excel_row,',
   '''forecastDailySales'',forecast_daily_sales,''estimatedSellableDays'',estimated_sellable_days,', 1)
 ) AS fragments(anchor, addition, expected_count)
 LOOP
  IF length(definition) - length(replace(definition,part.anchor,'')) <> length(part.anchor)*part.expected_count THEN
   RAISE EXCEPTION 'WAREHOUSE_FORECAST_PATCH: %', part.anchor;
  END IF;
  definition := replace(definition,part.anchor,part.addition || part.anchor);
 END LOOP;
 EXECUTE definition;
END
$patch$;

RESET ROLE;
