-- 商品库列表只读取已经生成的缩略图，原图仍由详情入口单独读取。
SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS catalog.item_image_thumbnail (
  item_id uuid PRIMARY KEY REFERENCES catalog.catalog_item(id) ON DELETE CASCADE,
  file_token text NOT NULL,
  image_bytes bytea NOT NULL CHECK (octet_length(image_bytes) > 0),
  sha256 text NOT NULL
);

ALTER TABLE catalog.item_image_thumbnail ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_image_thumbnail FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS thumbnail_definer_owner ON catalog.item_image_thumbnail;
CREATE POLICY thumbnail_definer_owner ON catalog.item_image_thumbnail FOR ALL TO ice_p0_02_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE catalog.item_image_thumbnail FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;

CREATE OR REPLACE FUNCTION catalog.read_catalog_list_thumbnails(p_item_ids uuid[])
RETURNS TABLE(item_id uuid, image_version text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_admin();
  RETURN QUERY
    SELECT t.item_id,t.sha256
    FROM catalog.item_image_thumbnail t
    JOIN catalog.item_image_ref r ON r.item_id=t.item_id AND r.file_token=t.file_token
    WHERE t.item_id=ANY(p_item_ids) AND r.status='available';
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_image_thumbnail(p_item uuid,p_version text)
RETURNS TABLE(image_bytes bytea,sha256 text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_admin();
  RETURN QUERY
    SELECT t.image_bytes,t.sha256
    FROM catalog.item_image_thumbnail t
    JOIN catalog.item_image_ref r ON r.item_id=t.item_id AND r.file_token=t.file_token
    WHERE t.item_id=p_item AND r.status='available' AND (p_version IS NULL OR t.sha256=p_version);
END $$;

CREATE OR REPLACE FUNCTION catalog.list_catalog_thumbnail_jobs(p_item_ids uuid[],p_cached_only boolean)
RETURNS TABLE(item_id uuid,file_token text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_admin();
  RETURN QUERY
    SELECT r.item_id,r.file_token
    FROM catalog.item_image_ref r
    LEFT JOIN catalog.item_image_thumbnail t ON t.item_id=r.item_id AND t.file_token=r.file_token
    WHERE r.status='available' AND r.file_token IS NOT NULL AND t.item_id IS NULL
      AND (p_item_ids IS NULL OR r.item_id=ANY(p_item_ids))
      AND (NOT p_cached_only OR EXISTS (
        SELECT 1 FROM catalog.item_image i WHERE i.item_id=r.item_id AND i.file_token=r.file_token
      ))
    ORDER BY r.item_id;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_catalog_thumbnail_original(p_item uuid,p_file_token text)
RETURNS TABLE(content_type text,image_bytes bytea,sha256 text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_admin();
  RETURN QUERY
    SELECT i.content_type,i.image_bytes,i.sha256
    FROM catalog.item_image i
    WHERE i.item_id=p_item AND i.file_token=p_file_token;
END $$;

CREATE OR REPLACE FUNCTION catalog.save_catalog_image_thumbnail(
  p_item uuid,p_file_token text,p_thumb bytea,p_thumb_sha text,
  p_original_type text,p_original_bytes bytea,p_original_sha text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_admin();
  -- 下载和编码在事务外。保存时确认仍是当前图片，并与来源换图串行。
  PERFORM 1 FROM catalog.item_image_ref r
    WHERE r.item_id=p_item AND r.file_token=p_file_token AND r.status='available'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_original_bytes IS NOT NULL THEN
    PERFORM catalog.save_item_image(p_item,p_file_token,p_original_type,p_original_bytes,p_original_sha);
  END IF;
  INSERT INTO catalog.item_image_thumbnail(item_id,file_token,image_bytes,sha256)
  VALUES(p_item,p_file_token,p_thumb,p_thumb_sha)
  ON CONFLICT (item_id) DO UPDATE SET
    file_token=excluded.file_token,image_bytes=excluded.image_bytes,sha256=excluded.sha256;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION catalog.read_catalog_list_thumbnails(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_image_thumbnail(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.list_catalog_thumbnail_jobs(uuid[],boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_catalog_thumbnail_original(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.save_catalog_image_thumbnail(uuid,text,bytea,text,text,bytea,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_catalog_list_thumbnails(uuid[]) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_item_image_thumbnail(uuid,text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.list_catalog_thumbnail_jobs(uuid[],boolean) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_catalog_thumbnail_original(uuid,text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.save_catalog_image_thumbnail(uuid,text,bytea,text,text,bytea,text) TO ice_p0_02_app_runner;

RESET ROLE;
