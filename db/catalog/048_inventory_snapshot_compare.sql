-- 048 海外库存历史快照「按 ICE 货号比较两次已发布批次」只读读取。
--
-- 业务口径（2026-11-26 确认）：
--   * 用户选定一个有权查看的海外仓、输入 ICE 货号、选择两个已发布批次；
--   * 按各批次当时保存的商品归属（inventory_batch_row.item_id）与单位比较，不用当前映射改写历史；
--   * 返回两侧观测时间、来源 SKU、实物（on_hand）与可售（warehouse_available）原数；
--   * 一侧未见、归属改变、单位不一致时保留原数，由页面说明原因，不伪造 0、不强行相减；
--   * 同仓同款多个来源 SKU 沿用现有「待核」口径：原数照列，不把多个 SKU 合成一个可比较数；
--   * 只读 SECURITY DEFINER + search_path='' + require_inventory_read；成员只能读取被授权的仓。
--
-- 不建表、不改 001-047、不写任何业务数据行。

SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.read_inventory_snapshot_compare(
  p_warehouse uuid,p_code text,p_batch_a uuid,p_batch_b uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_aid uuid; v_wh catalog.inventory_warehouse; v_code text; v_item_id uuid; v_name_cn text;
 v_a catalog.inventory_batch; v_b catalog.inventory_batch;
BEGIN
 PERFORM catalog.require_inventory_read();
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN
  RETURN jsonb_build_object('ok',false,'status','no_account');
 END IF;
 IF p_warehouse IS NULL THEN
  RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023';
 END IF;
 SELECT * INTO v_wh FROM catalog.inventory_warehouse w
  WHERE w.id=p_warehouse AND w.account_id=v_aid
   AND (catalog.is_admin() OR w.id=ANY(catalog.access_member_warehouse_ids()));
 IF NOT FOUND THEN
  RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023';
 END IF;
 v_code:=upper(btrim(coalesce(p_code,'')));
 IF v_code='' THEN
  RAISE EXCEPTION 'INVENTORY_SNAPSHOT_COMPARE_CODE_REQUIRED' USING ERRCODE='22023';
 END IF;
 IF p_batch_a IS NULL OR p_batch_b IS NULL THEN
  RAISE EXCEPTION 'INVENTORY_SNAPSHOT_COMPARE_BATCH_REQUIRED' USING ERRCODE='22023';
 END IF;
 SELECT i.id INTO v_item_id
  FROM catalog.catalog_item_code c JOIN catalog.catalog_item i ON i.id=c.item_id
  WHERE upper(btrim(c.ice_code))=v_code
  ORDER BY i.id LIMIT 1;
 SELECT r.name_cn INTO v_name_cn
  FROM catalog.item_current ic JOIN catalog.item_revision r
    ON r.item_id=ic.item_id AND r.revision=ic.revision
  WHERE ic.item_id=v_item_id;
 IF v_name_cn IS NULL AND v_item_id IS NOT NULL THEN
  SELECT r.name_cn INTO v_name_cn FROM catalog.item_revision r
   WHERE r.item_id=v_item_id ORDER BY r.revision DESC LIMIT 1;
 END IF;
 IF v_item_id IS NULL THEN
  RETURN jsonb_build_object('ok',false,'status','code_not_found','code',v_code,
   'warehouse',jsonb_build_object('warehouseId',v_wh.id,'warehouseName',v_wh.external_name,'market',v_wh.market));
 END IF;
 SELECT * INTO v_a FROM catalog.inventory_batch b WHERE b.id=p_batch_a AND b.warehouse_id=v_wh.id;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'status','batch_not_found','which','a',
   'code',v_code,'warehouse',jsonb_build_object('warehouseId',v_wh.id,'warehouseName',v_wh.external_name,'market',v_wh.market));
 END IF;
 SELECT * INTO v_b FROM catalog.inventory_batch b WHERE b.id=p_batch_b AND b.warehouse_id=v_wh.id;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'status','batch_not_found','which','b',
   'code',v_code,'warehouse',jsonb_build_object('warehouseId',v_wh.id,'warehouseName',v_wh.external_name,'market',v_wh.market));
 END IF;

 RETURN (
  WITH a AS (
   SELECT br.external_sku,br.unit,br.on_hand,br.warehouse_available,br.order_locked,
     br.item_revision,br.excel_row,br.status
   FROM catalog.inventory_batch_row br
   WHERE br.batch_id=v_a.id AND br.item_id=v_item_id
  ), b AS (
   SELECT br.external_sku,br.unit,br.on_hand,br.warehouse_available,br.order_locked,
     br.item_revision,br.excel_row,br.status
   FROM catalog.inventory_batch_row br
   WHERE br.batch_id=v_b.id AND br.item_id=v_item_id
  ), a_units AS (
   SELECT unit,count(*)::integer AS row_count,
    CASE WHEN count(on_hand)=count(*) THEN sum(on_hand) ELSE NULL END AS on_hand,
    CASE WHEN count(warehouse_available)=count(*) THEN sum(warehouse_available) ELSE NULL END AS available,
    count(*) FILTER (WHERE on_hand IS NULL)::integer AS on_hand_missing,
    count(*) FILTER (WHERE warehouse_available IS NULL)::integer AS available_missing
   FROM a GROUP BY unit ORDER BY unit NULLS FIRST
  ), b_units AS (
   SELECT unit,count(*)::integer AS row_count,
    CASE WHEN count(on_hand)=count(*) THEN sum(on_hand) ELSE NULL END AS on_hand,
    CASE WHEN count(warehouse_available)=count(*) THEN sum(warehouse_available) ELSE NULL END AS available,
    count(*) FILTER (WHERE on_hand IS NULL)::integer AS on_hand_missing,
    count(*) FILTER (WHERE warehouse_available IS NULL)::integer AS available_missing
   FROM b GROUP BY unit ORDER BY unit NULLS FIRST
  ), a_skus AS (
   SELECT external_sku FROM a GROUP BY external_sku
  ), b_skus AS (
   SELECT external_sku FROM b GROUP BY external_sku
  ), cross_rows AS (
   -- A 批里出现了 B 批该商品的来源 SKU，但在 A 批归到了别的商品（归属改变）
   SELECT 'a'::text AS side,br.external_sku,br.item_id,
    (SELECT c.ice_code FROM catalog.catalog_item_code c WHERE c.item_id=br.item_id LIMIT 1) AS ice_code,
    (SELECT r.name_cn FROM catalog.item_current ic
      JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
      WHERE ic.item_id=br.item_id) AS name_cn
   FROM catalog.inventory_batch_row br
   WHERE br.batch_id=v_a.id
     AND br.external_sku IN (SELECT external_sku FROM b_skus)
     AND br.item_id IS DISTINCT FROM v_item_id
   UNION ALL
   SELECT 'b'::text,br.external_sku,br.item_id,
    (SELECT c.ice_code FROM catalog.catalog_item_code c WHERE c.item_id=br.item_id LIMIT 1),
    (SELECT r.name_cn FROM catalog.item_current ic
      JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
      WHERE ic.item_id=br.item_id)
   FROM catalog.inventory_batch_row br
   WHERE br.batch_id=v_b.id
     AND br.external_sku IN (SELECT external_sku FROM a_skus)
     AND br.item_id IS DISTINCT FROM v_item_id
  )
  SELECT jsonb_build_object(
   'ok',true,'status','ok','code',v_code,
   'item',jsonb_build_object('itemId',v_item_id,'iceCode',v_code,'nameCn',v_name_cn),
   'warehouse',jsonb_build_object('warehouseId',v_wh.id,'warehouseName',v_wh.external_name,'market',v_wh.market),
   'a',jsonb_build_object(
     'batchId',v_a.id,'observationAt',v_a.observation_at,'publishedAt',v_a.published_at,
     'seen',EXISTS(SELECT 1 FROM a),
     'rows',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'externalSku',x.external_sku,'unit',x.unit,'onHand',x.on_hand,
        'warehouseAvailable',x.warehouse_available,'orderLocked',x.order_locked,
        'itemRevision',x.item_revision,'excelRow',x.excel_row,'status',x.status)
        ORDER BY x.excel_row),'[]'::jsonb) FROM a x),
     'units',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'unit',u.unit,'rowCount',u.row_count,'onHand',u.on_hand,'available',u.available,
        'onHandMissing',u.on_hand_missing,'availableMissing',u.available_missing)
        ORDER BY u.unit NULLS FIRST),'[]'::jsonb) FROM a_units u),
     'skuCount',(SELECT count(*)::integer FROM a_skus)),
   'b',jsonb_build_object(
     'batchId',v_b.id,'observationAt',v_b.observation_at,'publishedAt',v_b.published_at,
     'seen',EXISTS(SELECT 1 FROM b),
     'rows',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'externalSku',x.external_sku,'unit',x.unit,'onHand',x.on_hand,
        'warehouseAvailable',x.warehouse_available,'orderLocked',x.order_locked,
        'itemRevision',x.item_revision,'excelRow',x.excel_row,'status',x.status)
        ORDER BY x.excel_row),'[]'::jsonb) FROM b x),
     'units',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'unit',u.unit,'rowCount',u.row_count,'onHand',u.on_hand,'available',u.available,
        'onHandMissing',u.on_hand_missing,'availableMissing',u.available_missing)
        ORDER BY u.unit NULLS FIRST),'[]'::jsonb) FROM b_units u),
     'skuCount',(SELECT count(*)::integer FROM b_skus)),
   'crossAttribution',(SELECT coalesce(jsonb_agg(jsonb_build_object(
      'side',c.side,'externalSku',c.external_sku,'itemId',c.item_id,
      'iceCode',c.ice_code,'nameCn',c.name_cn) ORDER BY c.side,c.external_sku),'[]'::jsonb)
    FROM cross_rows c)
  )
 );
END $$;

REVOKE ALL ON FUNCTION catalog.read_inventory_snapshot_compare(uuid,text,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_snapshot_compare(uuid,text,uuid,uuid) TO ice_p0_02_app_runner;

RESET ROLE;
