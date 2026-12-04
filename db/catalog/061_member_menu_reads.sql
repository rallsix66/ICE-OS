SET ROLE ice_p0_02_owner;

-- 成员商品库只读取当前业务资料，复用 060 的底表属主读取策略。
CREATE OR REPLACE FUNCTION catalog.read_member_catalog_items(p_search text,p_page integer,p_item uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_search text:=lower(btrim(coalesce(p_search,''))); v_page integer; v_count integer; v_rows jsonb;
BEGIN
 PERFORM catalog.require_menu_read('catalog');
 WITH items AS (
  SELECT i.id,c.ice_code,r.name_cn,
   r.fields->'englishName'->>'raw' AS english_name,
   r.fields->'specification'->>'raw' AS specification,
   r.fields->'barcode'->>'raw' AS barcode
  FROM catalog.catalog_item i
  JOIN catalog.item_current ic ON ic.item_id=i.id
  JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  LEFT JOIN catalog.catalog_item_code c ON c.item_id=i.id
  WHERE i.first_release_id IS NOT NULL AND (p_item IS NULL OR i.id=p_item)
 ), filtered AS (
  SELECT * FROM items
  WHERE p_item IS NOT NULL OR v_search='' OR
   strpos(lower(concat_ws(' ',ice_code,name_cn,english_name,specification,barcode)),v_search)>0
 ), count_result AS (
  SELECT count(*)::integer AS total,
   least(greatest(1,coalesce(p_page,1)),greatest(1,ceil(count(*)/50.0)::integer)) AS page
  FROM filtered
 ), paged AS (
  SELECT * FROM filtered ORDER BY ice_code NULLS LAST,name_cn,id
  LIMIT 50 OFFSET (SELECT 50*(page-1) FROM count_result)
 )
 SELECT total,page,coalesce((SELECT jsonb_agg(jsonb_build_object(
  'itemId',i.id,'iceCode',i.ice_code,'nameCn',i.name_cn,'englishName',i.english_name,
  'specification',i.specification,'barcode',i.barcode) ORDER BY i.ice_code NULLS LAST,i.name_cn,i.id)
  FROM paged i),'[]'::jsonb)
 INTO v_count,v_page,v_rows FROM count_result;
 RETURN jsonb_build_object('total',v_count,'page',v_page,'rows',v_rows);
END $$;

-- 成员可回看自己提交的建议及处理状态。管理员的全量业务和权限审计仍走原函数。
CREATE OR REPLACE FUNCTION catalog.read_member_operation_records(
 p_from timestamptz,p_to timestamptz,p_search text,p_page integer
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_search text:=lower(btrim(coalesce(p_search,''))); v_page integer; v_count integer; v_rows jsonb;
BEGIN
 v_actor:=catalog.require_menu_read('operations');
 WITH records AS (
  SELECT s.id,s.external_sku,s.submitted_at,s.status,w.external_name,c.ice_code,r.name_cn
  FROM catalog.inventory_mapping_suggestion s
  JOIN catalog.inventory_warehouse w ON w.id=s.warehouse_id
  LEFT JOIN catalog.catalog_item_code c ON c.item_id=s.item_id
  LEFT JOIN catalog.item_current ic ON ic.item_id=s.item_id
  LEFT JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  WHERE s.profile_id=v_actor
   AND (p_from IS NULL OR s.submitted_at>=p_from)
   AND (p_to IS NULL OR s.submitted_at<p_to)
   AND (v_search='' OR strpos(lower(concat_ws(' ',s.external_sku,w.external_name,c.ice_code,r.name_cn)),v_search)>0)
 ), count_result AS (
  SELECT count(*)::integer AS total,
   least(greatest(1,coalesce(p_page,1)),greatest(1,ceil(count(*)/50.0)::integer)) AS page
  FROM records
 ), paged AS (
  SELECT * FROM records ORDER BY submitted_at DESC,id DESC
  LIMIT 50 OFFSET (SELECT 50*(page-1) FROM count_result)
 )
 SELECT total,page,coalesce((SELECT jsonb_agg(jsonb_build_object(
  'id',r.id,'externalSku',r.external_sku,'at',r.submitted_at,'status',r.status,
  'warehouseName',r.external_name,'iceCode',r.ice_code,'nameCn',r.name_cn) ORDER BY r.submitted_at DESC,r.id DESC)
  FROM paged r),'[]'::jsonb)
 INTO v_count,v_page,v_rows FROM count_result;
 RETURN jsonb_build_object('total',v_count,'page',v_page,'rows',v_rows);
END $$;

-- 按来源提供概览状态，不返回商品/货票、仓库列表、日志、路径或凭据。
CREATE OR REPLACE FUNCTION catalog.read_member_sync_status()
 RETURNS TABLE(source text,status text,observed_at timestamptz)
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_account uuid;
BEGIN
 PERFORM catalog.require_menu_read('sync');
 v_account:=catalog.inventory_bound_account_id();
 RETURN QUERY
 SELECT 'overseas_inventory'::text,
  (SELECT r.status FROM catalog.inventory_sync_run r WHERE r.account_id=v_account
    ORDER BY r.created_at DESC,r.id DESC LIMIT 1),
  (SELECT max(b.observation_at) FROM catalog.inventory_batch b
    JOIN catalog.inventory_warehouse w ON w.id=b.warehouse_id WHERE w.account_id=v_account)
 UNION ALL
 SELECT 'shipment',r.last_result,r.last_read_at FROM catalog.shipment_auto_reader r WHERE r.id
 UNION ALL
 SELECT 'item_price',r.last_status,r.last_read_at FROM catalog.item_price_source_state r WHERE r.source_key='feishu_cost_sheet';
END $$;

REVOKE ALL ON FUNCTION catalog.read_member_catalog_items(text,integer,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_member_operation_records(timestamptz,timestamptz,text,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_member_sync_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_member_catalog_items(text,integer,uuid) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_member_operation_records(timestamptz,timestamptz,text,integer) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_member_sync_status() TO ice_p0_02_app_runner;

RESET ROLE;
