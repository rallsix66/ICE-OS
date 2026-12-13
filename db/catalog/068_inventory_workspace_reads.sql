-- Add scoped read variants after the shipped warehouse permission and forecast patches.
-- The existing signatures remain available for mixed-source sorting and older callers.
SET ROLE ice_p0_02_owner;

DO $install$
DECLARE
 warehouse_sql text:=pg_get_functiondef('catalog.read_inventory_warehouse_rows(text,text,text)'::regprocedure);
 transit_sql text:=pg_get_functiondef('catalog.read_shipment_market_summary_v2(text)'::regprocedure);
 warehouse_head text:='catalog.read_inventory_warehouse_rows(p_search text, p_warehouse text, p_market text)';
 transit_head text:='catalog.read_shipment_market_summary_v2(p_market text)';
 select_at integer;
 json_at integer;
 order_at integer;
 filter_at integer;
 return_at integer;
 statement text;
BEGIN
 warehouse_sql:=replace(warehouse_sql,E'\r\n',E'\n');
 transit_sql:=replace(transit_sql,E'\r\n',E'\n');
 IF strpos(warehouse_sql, warehouse_head)=0 OR strpos(transit_sql, transit_head)=0 THEN
  RAISE EXCEPTION 'INVENTORY_WORKSPACE_READ_SIGNATURE';
 END IF;
 select_at:=strpos(warehouse_sql,' SELECT count(*)::integer,');
 json_at:=strpos(warehouse_sql,'  coalesce(jsonb_agg(jsonb_build_object(' || chr(10) || '   ''source'',source');
 order_at:=strpos(warehouse_sql,'   ORDER BY warehouse_external_id,');
 filter_at:=strpos(warehouse_sql,' FROM rows' || chr(10) || ' WHERE v_search IS NULL');
 return_at:=strpos(warehouse_sql,'''total'',v_total,''offset'',0,''limit'',v_total');
 IF NOT (select_at>0 AND select_at<json_at AND json_at<order_at AND order_at<filter_at AND filter_at<return_at) THEN
  RAISE EXCEPTION 'INVENTORY_WORKSPACE_READ_PAGE_ANCHOR';
 END IF;
 statement:='
 , filtered AS MATERIALIZED (
  SELECT *' || split_part(substr(warehouse_sql,filter_at),';',1) || '
 ), counted AS (
  SELECT count(*)::integer AS total,
   count(*) FILTER (WHERE status=''adopted'')::integer AS adopted,
   count(*) FILTER (WHERE status=''unmapped'')::integer AS unmapped,
   count(*) FILTER (WHERE status=''pending_adoption'')::integer AS pending,
   count(*) FILTER (WHERE status=''inactive'')::integer AS inactive,
   NOT coalesce(bool_or(concat(warehouse_name,item_name,source_name,external_sku)
    ~ U&''[\+010000-\+10FFFF]''),false) AS can_page
  FROM filtered
 ), page_info AS (
  SELECT *, CASE WHEN can_page THEN greatest(1,least(coalesce(p_limit,50),200)) ELSE NULL END AS page_limit
  FROM counted
 ), page_bounds AS (
  SELECT *, least(greatest(1,coalesce(p_page,1))-1,(greatest(total,1)-1)/page_limit)*page_limit AS page_offset
  FROM page_info
 ), sorted AS (
  SELECT f.*, row_number() OVER (ORDER BY
   coalesce(CASE WHEN btrim(warehouse_name,v_spaces)<>'''' THEN warehouse_name END,''未命名仓库'') COLLATE "C",
   coalesce(CASE WHEN btrim(item_name,v_spaces)<>'''' THEN item_name END,
    CASE WHEN btrim(source_name,v_spaces)<>'''' THEN source_name END,'''') COLLATE "C",
   coalesce(CASE WHEN btrim(external_sku,v_spaces)<>'''' THEN external_sku END,'''') COLLATE "C",warehouse_external_id,
   CASE status WHEN ''adopted'' THEN 0 WHEN ''pending_adoption'' THEN 1 WHEN ''inactive'' THEN 2 ELSE 3 END,
   excel_row NULLS LAST,external_sku) AS display_order
  FROM filtered f
 )
 SELECT p.total,p.adopted,p.unmapped,p.pending,p.inactive,p.can_page,
  CASE WHEN p.can_page THEN coalesce(p.page_offset,0) ELSE 0 END,coalesce(p.page_limit,p.total),
  (SELECT ' || substring(warehouse_sql FROM json_at FOR order_at-json_at) ||
   ' ORDER BY display_order),''[]''::jsonb)
   FROM (SELECT * FROM sorted ORDER BY display_order
    LIMIT (SELECT page_limit FROM page_bounds)
    OFFSET (SELECT CASE WHEN can_page THEN coalesce(page_offset,0) ELSE 0 END FROM page_bounds)) result_page)
 INTO v_total,v_adopted,v_unmapped,v_pending,v_inactive,v_can_page,v_offset,v_limit,v_rows
 FROM page_bounds p;';
 warehouse_sql:=substring(warehouse_sql FROM 1 FOR select_at-1) || statement ||
  substr(warehouse_sql,filter_at+length(split_part(substr(warehouse_sql,filter_at),';',1))+1);
 warehouse_sql:=replace(warehouse_sql,warehouse_head,
  'catalog.read_inventory_warehouse_rows_page(p_search text, p_warehouse text, p_market text, p_limit integer, p_page integer)');
 warehouse_sql:=replace(warehouse_sql,' v_total integer:=0;', $decl$
 v_spaces constant text:=U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
 v_can_page boolean:=false; v_offset integer:=0; v_limit integer:=0; v_total integer:=0;$decl$);
 warehouse_sql:=replace(warehouse_sql,'''total'',v_total,''offset'',0,''limit'',v_total',
  '''total'',v_total,''offset'',v_offset,''limit'',v_limit,''paged'',v_can_page');
 EXECUTE warehouse_sql;

 statement:='   WHERE (v_latest IS NULL OR s.last_seen_snapshot_id=v_latest)';
 IF strpos(transit_sql,statement)=0 THEN
  statement:='   WHERE (v_latest IS NULL OR s.last_seen_snapshot_id=v_latest OR s.source_key=''domestic_dispatch'')';
 END IF;
 IF strpos(transit_sql,statement)=0 THEN RAISE EXCEPTION 'INVENTORY_WORKSPACE_TRANSIT_ANCHOR'; END IF;
 transit_sql:=replace(transit_sql,transit_head,
  'catalog.read_shipment_market_summary_v2(p_market text, p_products uuid[])');
 transit_sql:=replace(transit_sql,statement,
  statement || chr(10) || '    AND i.product_id=ANY(p_products)');
 EXECUTE transit_sql;
END
$install$;

REVOKE ALL ON FUNCTION catalog.read_inventory_warehouse_rows_page(text,text,text,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_shipment_market_summary_v2(text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_warehouse_rows_page(text,text,text,integer,integer) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_market_summary_v2(text,uuid[]) TO ice_p0_02_app_runner;

RESET ROLE;
