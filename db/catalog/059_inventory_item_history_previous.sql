-- 059 商品详情历史「上一手数量」：
--   read_inventory_item 仍按原来的顺序取最近 50 条库存历史，
--   但只对这 50 条计算上一手数量。旧写法把 inventory_previous_batch_row
--   放在 LIMIT 之前，优化器会对筛选范围内的每一条历史都调用一次。
--
-- 幂等：函数体里已有 history-limit-before-previous 则跳过。
-- 旧片段必须恰好出现一次，否则整段报错，不留下半截替换。
-- 只替换这段历史查询，不改入口守卫、仓库范围或绑定/候选条件。
-- 依赖 016 的 catalog.read_inventory_item(uuid,text,text,boolean)。

SET ROLE ice_p0_02_owner;

DO $patch$
DECLARE d text; n integer;
  old_sql constant text := $old$
 -- F2: previousOnHand is derived from the adjacent earlier observation (never the frozen current
 -- pointer); historical rows themselves are not rewritten.
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'batchId',t.batch_id,'warehouseName',t.warehouse_name,'runId',t.run_id,
   'publishedAt',t.published_at,'observationAt',t.observation_at,
   'excelRow',t.excel_row,'externalSku',t.external_sku,
   'onHand',t.on_hand,'previousOnHand',t.previous_on_hand,
   'unit',t.unit,'itemRevision',t.item_revision,'rowStatus',t.status)
   ORDER BY t.observation_at DESC,t.published_at DESC,t.batch_id DESC,t.excel_row),'[]'::jsonb)
 INTO v_history FROM (
  SELECT br.batch_id,b.warehouse_name_snapshot AS warehouse_name,b.run_id,b.published_at,
   b.observation_at,br.excel_row,br.external_sku,br.on_hand,pb.on_hand AS previous_on_hand,
   br.unit,br.item_revision,br.status
  FROM catalog.inventory_batch_row br
  JOIN catalog.inventory_batch b ON b.id=br.batch_id
  LEFT JOIN LATERAL (
   SELECT * FROM catalog.inventory_previous_batch_row(v_aid,b.warehouse_id,br.external_sku,
    br.item_id,b.observation_at,b.published_at,b.id)) pb ON true
  WHERE br.item_id=p_item AND b.warehouse_id=ANY(v_scope_wh)
  ORDER BY b.observation_at DESC,b.published_at DESC,b.id DESC,br.excel_row LIMIT 50) t;$old$;
  new_sql constant text := $new$
 -- F2: previousOnHand is derived from the adjacent earlier observation (never the frozen current
 -- pointer); historical rows themselves are not rewritten.
 -- history-limit-before-previous: select the latest 50 rows in the original order first,
 -- then compute previous-batch quantity only for those 50 rows.
 WITH recent AS MATERIALIZED (
  SELECT br.batch_id,b.warehouse_name_snapshot AS warehouse_name,b.run_id,b.published_at,
   b.observation_at,br.excel_row,br.external_sku,br.on_hand,br.unit,br.item_revision,br.status,
   b.warehouse_id,br.item_id
  FROM catalog.inventory_batch_row br
  JOIN catalog.inventory_batch b ON b.id=br.batch_id
  WHERE br.item_id=p_item AND b.warehouse_id=ANY(v_scope_wh)
  ORDER BY b.observation_at DESC,b.published_at DESC,b.id DESC,br.excel_row
  LIMIT 50)
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'batchId',t.batch_id,'warehouseName',t.warehouse_name,'runId',t.run_id,
   'publishedAt',t.published_at,'observationAt',t.observation_at,
   'excelRow',t.excel_row,'externalSku',t.external_sku,
   'onHand',t.on_hand,'previousOnHand',t.previous_on_hand,
   'unit',t.unit,'itemRevision',t.item_revision,'rowStatus',t.status)
   ORDER BY t.observation_at DESC,t.published_at DESC,t.batch_id DESC,t.excel_row),'[]'::jsonb)
 INTO v_history FROM (
  SELECT recent.batch_id,recent.warehouse_name,recent.run_id,recent.published_at,
   recent.observation_at,recent.excel_row,recent.external_sku,recent.on_hand,
   pb.on_hand AS previous_on_hand,recent.unit,recent.item_revision,recent.status
  FROM recent
  LEFT JOIN LATERAL (
   SELECT * FROM catalog.inventory_previous_batch_row(v_aid,recent.warehouse_id,recent.external_sku,
    recent.item_id,recent.observation_at,recent.published_at,recent.batch_id)) pb ON true) t;$new$;
BEGIN
  d:=pg_get_functiondef('catalog.read_inventory_item(uuid,text,text,boolean)'::regprocedure);
  IF position('history-limit-before-previous' in d)>0 THEN
    RETURN;
  END IF;
  n:=(length(d)-length(replace(d,old_sql,'')))/length(old_sql);
  IF n<>1 THEN
    RAISE EXCEPTION 'ITEM_HISTORY_PATCH_COUNT:%',n;
  END IF;
  EXECUTE replace(d,old_sql,new_sql);
END
$patch$;

RESET ROLE;
