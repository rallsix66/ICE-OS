-- 商品库列表批量读取可显示的图片版本，不返回飞书文件标识或图片原文件。
SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.read_catalog_list_images(p_item_ids uuid[])
RETURNS TABLE(item_id uuid, image_version text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_admin();
  RETURN QUERY
    SELECT r.item_id, extract(epoch FROM r.updated_at)::text
    FROM catalog.item_image_ref r
    WHERE r.item_id = ANY(p_item_ids) AND r.status = 'available' AND r.file_token IS NOT NULL;
END $$;

REVOKE ALL ON FUNCTION catalog.read_catalog_list_images(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_catalog_list_images(uuid[]) TO ice_p0_02_app_runner;

RESET ROLE;
