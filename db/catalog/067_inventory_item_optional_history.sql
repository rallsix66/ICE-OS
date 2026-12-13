-- 商品库只消费当前库存投影。它的只读事务可跳过库存历史计算。
-- 普通库存详情继续返回原有 50 条。函数签名、权限和其余字段均沿用 059。
SET ROLE ice_p0_02_owner;

DO $patch$
DECLARE
  definition text := replace(pg_get_functiondef('catalog.read_inventory_item(uuid,text,text,boolean)'::regprocedure), E'\r\n', E'\n');
  history_start constant text := E'\n WITH recent AS MATERIALIZED (';
  history_end constant text := 'recent.item_id,recent.observation_at,recent.published_at,recent.batch_id)) pb ON true) t;';
  guard constant text := E'\n IF current_setting(''catalog.skip_inventory_item_history'', true) IS DISTINCT FROM ''on'' THEN';
BEGIN
  IF position(guard IN definition) > 0 THEN RETURN; END IF;
  IF position('history-limit-before-previous' IN definition) = 0
     OR (length(definition)-length(replace(definition,history_start,'')))/length(history_start) <> 1
     OR (length(definition)-length(replace(definition,history_end,'')))/length(history_end) <> 1 THEN
    RAISE EXCEPTION 'ITEM_OPTIONAL_HISTORY_PATCH_MISMATCH';
  END IF;
  definition := replace(definition, history_start, guard || history_start);
  definition := replace(definition, history_end, history_end || E'\n ELSE\n  v_history:=''[]''::jsonb;\n END IF;');
  EXECUTE definition;
END
$patch$;

RESET ROLE;
