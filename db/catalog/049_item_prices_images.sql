-- 049 飞书成本价格 + 商品实图接入（价格历史 / 发货时单价依据 / 图片引用与缓存）。
--
-- 业务口径（2026-11-26 确认）：
--   * 按飞书商品表「聚水潭内部货号」对应 ICE 商品，只取「成本价格」；运营价格、单品运费不参与估值；
--   * 每款商品保存价格与生效时间；有明确调价时间用该时间，只能观察到变化时记录首次发现时间，
--     管理员可按实际约定修正生效时间；
--   * 首次接入时，把商品主资料里有依据的历史成本价冻结成 legacy 价（1970 起生效），
--     旧票/旧批次沿用；没有依据的商品不造 0，页面显示成本待核；
--   * 在途货值 = 当前剩余在途数量 × 发货时单价；发货时单价由读取层按票的「发出时间」在价格历史里选；
--   * 图片按「聚水潭内部货号」对应；同号多行且图片不一致时不猜选，标 ambiguous，页面显示暂无图片。
--
-- 不建业务写入前端可直接访问的表权限；只通过 SECURITY DEFINER 函数读写。

SET ROLE ice_p0_02_owner;

-- ---------------------------------------------------------------------------
-- 1. 表
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS catalog.item_price (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES catalog.catalog_item(id) ON DELETE RESTRICT,
  unit_price_cny numeric(14,4) NOT NULL,
  effective_at timestamptz NOT NULL,
  -- explicit=飞书明确调价时间；first_seen=首次观察变化；manual=管理员修正；legacy=首次接入历史价
  effective_source text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  source_code text,
  source_row integer,
  note text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT item_price_amount_check CHECK (unit_price_cny >= 0),
  CONSTRAINT item_price_source_check CHECK (effective_source IN ('explicit','first_seen','manual','legacy'))
);
CREATE INDEX IF NOT EXISTS item_price_item_effective ON catalog.item_price (item_id, effective_at DESC, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS item_price_legacy_unique ON catalog.item_price (item_id) WHERE effective_source='legacy';

CREATE TABLE IF NOT EXISTS catalog.item_price_source_state (
  source_key text PRIMARY KEY,
  cutoff_at timestamptz,
  last_read_at timestamptz,
  last_status text,
  last_error text,
  last_revision integer,
  last_counts jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS catalog.item_image_ref (
  item_id uuid PRIMARY KEY REFERENCES catalog.catalog_item(id) ON DELETE CASCADE,
  file_token text,
  status text NOT NULL,
  width integer,
  height integer,
  source_code text,
  source_row integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT item_image_ref_status_check CHECK (status IN ('available','ambiguous','missing','failed'))
);

CREATE TABLE IF NOT EXISTS catalog.item_image (
  item_id uuid PRIMARY KEY REFERENCES catalog.catalog_item(id) ON DELETE CASCADE,
  file_token text NOT NULL,
  content_type text NOT NULL,
  image_bytes bytea NOT NULL,
  sha256 text NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT item_image_bytes_check CHECK (octet_length(image_bytes) > 0)
);

ALTER TABLE catalog.item_price ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_price FORCE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_price_source_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_price_source_state FORCE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_image_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_image_ref FORCE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_image ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.item_image FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS enabled_admin ON catalog.item_price;
CREATE POLICY enabled_admin ON catalog.item_price FOR ALL
  USING (current_user <> 'ice_p0_02_owner' AND catalog.is_admin())
  WITH CHECK (current_user <> 'ice_p0_02_owner' AND catalog.is_admin());
DROP POLICY IF EXISTS price_definer_owner ON catalog.item_price;
CREATE POLICY price_definer_owner ON catalog.item_price FOR ALL
  USING (current_user = 'ice_p0_02_owner') WITH CHECK (current_user = 'ice_p0_02_owner');

DROP POLICY IF EXISTS enabled_admin ON catalog.item_price_source_state;
CREATE POLICY enabled_admin ON catalog.item_price_source_state FOR ALL
  USING (current_user <> 'ice_p0_02_owner' AND catalog.is_admin())
  WITH CHECK (current_user <> 'ice_p0_02_owner' AND catalog.is_admin());
DROP POLICY IF EXISTS price_state_definer_owner ON catalog.item_price_source_state;
CREATE POLICY price_state_definer_owner ON catalog.item_price_source_state FOR ALL
  USING (current_user = 'ice_p0_02_owner') WITH CHECK (current_user = 'ice_p0_02_owner');

DROP POLICY IF EXISTS enabled_admin ON catalog.item_image_ref;
CREATE POLICY enabled_admin ON catalog.item_image_ref FOR ALL
  USING (current_user <> 'ice_p0_02_owner' AND catalog.is_admin())
  WITH CHECK (current_user <> 'ice_p0_02_owner' AND catalog.is_admin());
DROP POLICY IF EXISTS image_ref_definer_owner ON catalog.item_image_ref;
CREATE POLICY image_ref_definer_owner ON catalog.item_image_ref FOR ALL
  USING (current_user = 'ice_p0_02_owner') WITH CHECK (current_user = 'ice_p0_02_owner');

DROP POLICY IF EXISTS enabled_admin ON catalog.item_image;
CREATE POLICY enabled_admin ON catalog.item_image FOR ALL
  USING (current_user <> 'ice_p0_02_owner' AND catalog.is_admin())
  WITH CHECK (current_user <> 'ice_p0_02_owner' AND catalog.is_admin());
DROP POLICY IF EXISTS image_definer_owner ON catalog.item_image;
CREATE POLICY image_definer_owner ON catalog.item_image FOR ALL
  USING (current_user = 'ice_p0_02_owner') WITH CHECK (current_user = 'ice_p0_02_owner');

-- ---------------------------------------------------------------------------
-- 2. 商品主资料里有依据的历史成本价（只读，用于首次接入冻结 legacy 价）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION catalog.item_legacy_price(p_item uuid) RETURNS numeric
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT CASE
   WHEN f.payload->'cost'->>'state'='observed'
    AND (f.payload->'cost'->>'raw') ~ '^[0-9]+(\.[0-9]+)?$'
   THEN (f.payload->'cost'->>'raw')::numeric
   ELSE NULL END
 FROM catalog.item_current c
 JOIN catalog_private.item_financial_revision f
   ON f.item_id=c.item_id AND f.financial_revision=c.financial_revision
 WHERE c.item_id=p_item
 $$;

-- ---------------------------------------------------------------------------
-- 3. 读取：商品货号索引 / 价格上下文 / 价格历史 / 图片来源
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION catalog.read_item_code_index() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN jsonb_build_object('items',(
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'itemId',c.item_id,'iceCode',c.ice_code,
    'nameCn',(SELECT r.name_cn FROM catalog.item_current ic
      JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
      WHERE ic.item_id=c.item_id))
   ORDER BY c.ice_code),'[]'::jsonb)
  FROM catalog.catalog_item_code c));
END $$;

-- 物流按发货时间计价用：一次取指定商品的全部价格历史 + 首次接入 cutoff。
-- 入口守卫仍是物流读取权限；是否展示金额由服务端按成员角色（canViewShipmentValue）另行裁剪。
CREATE OR REPLACE FUNCTION catalog.read_item_price_context(p_items uuid[]) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_items uuid[]; v_state catalog.item_price_source_state;
BEGIN
 PERFORM catalog.require_shipment_read();
 v_items:=ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_items,'{}'::uuid[])) x WHERE x IS NOT NULL);
 SELECT * INTO v_state FROM catalog.item_price_source_state s WHERE s.source_key='feishu_cost_sheet';
 RETURN jsonb_build_object(
  'cutoffAt',v_state.cutoff_at,
  'lastReadAt',v_state.last_read_at,
  'prices',(SELECT coalesce(jsonb_agg(jsonb_build_object(
     'priceId',p.id,'itemId',p.item_id,'unitPrice',p.unit_price_cny,
     'effectiveAt',p.effective_at,'effectiveSource',p.effective_source,
     'observedAt',p.observed_at,'sourceRow',p.source_row)
     ORDER BY p.item_id,p.effective_at,p.created_at),'[]'::jsonb)
   FROM catalog.item_price p WHERE p.item_id=ANY(v_items)));
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_price_history(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_state catalog.item_price_source_state;
BEGIN
 PERFORM catalog.require_admin();
 SELECT * INTO v_state FROM catalog.item_price_source_state s WHERE s.source_key='feishu_cost_sheet';
 RETURN jsonb_build_object(
  'itemId',p_item,'cutoffAt',v_state.cutoff_at,'lastReadAt',v_state.last_read_at,
  'prices',(SELECT coalesce(jsonb_agg(jsonb_build_object(
     'priceId',p.id,'unitPrice',p.unit_price_cny,'effectiveAt',p.effective_at,
     'effectiveSource',p.effective_source,'observedAt',p.observed_at,
     'sourceCode',p.source_code,'sourceRow',p.source_row,'note',p.note,
     'createdAt',p.created_at,'updatedAt',p.updated_at)
     ORDER BY p.effective_at DESC,p.created_at DESC),'[]'::jsonb)
   FROM catalog.item_price p WHERE p.item_id=p_item));
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_price_source_state() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_state catalog.item_price_source_state;
BEGIN
 PERFORM catalog.require_admin();
 SELECT * INTO v_state FROM catalog.item_price_source_state s WHERE s.source_key='feishu_cost_sheet';
 RETURN coalesce(jsonb_build_object(
  'cutoffAt',v_state.cutoff_at,'lastReadAt',v_state.last_read_at,'lastStatus',v_state.last_status,
  'lastError',v_state.last_error,'lastRevision',v_state.last_revision,'lastCounts',v_state.last_counts),
  '{}'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_image_ref(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_ref catalog.item_image_ref; v_cached boolean:=false;
BEGIN
 PERFORM catalog.require_admin();
 SELECT * INTO v_ref FROM catalog.item_image_ref r WHERE r.item_id=p_item;
 SELECT EXISTS(SELECT 1 FROM catalog.item_image i WHERE i.item_id=p_item) INTO v_cached;
 IF v_ref.item_id IS NULL THEN
  RETURN jsonb_build_object('itemId',p_item,'status','missing','cached',false);
 END IF;
 RETURN jsonb_build_object('itemId',p_item,'status',v_ref.status,'fileToken',v_ref.file_token,
  'width',v_ref.width,'height',v_ref.height,'cached',v_cached,'updatedAt',v_ref.updated_at);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_image(p_item uuid)
 RETURNS TABLE(content_type text,image_bytes bytea,sha256 text)
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN QUERY SELECT i.content_type,i.image_bytes,i.sha256 FROM catalog.item_image i WHERE i.item_id=p_item;
END $$;

-- ---------------------------------------------------------------------------
-- 4. 写入：飞书成本表导入（价格历史 + 图片引用）
-- p_payload = { readAt, revision, docTitle, rawSha256, rows:[{itemId,code,price,effectiveAt,
--   effectiveSource,sourceRow,imageToken,imageStatus,imageWidth,imageHeight}],
--   unmatchedCodes, ambiguousCodes, duplicateCodes }
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION catalog.apply_item_price_import(p_payload jsonb) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid; v_read_at timestamptz; v_first boolean; v_cutoff timestamptz;
 v_row jsonb; v_item uuid; v_price numeric(14,4); v_effective timestamptz; v_source text;
 v_latest catalog.item_price; v_state catalog.item_price_source_state;
 v_inserted integer:=0; v_effective_updated integer:=0; v_unchanged integer:=0;
 v_legacy integer:=0; v_images integer:=0; v_prices_missing integer:=0; v_skipped integer:=0;
 v_counts jsonb;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_payload IS NULL OR jsonb_typeof(p_payload)<>'object' THEN
  RAISE EXCEPTION 'ITEM_PRICE_PAYLOAD_INVALID' USING ERRCODE='22023'; END IF;
 v_read_at:=nullif(btrim(coalesce(p_payload->>'readAt','')),'')::timestamptz;
 IF v_read_at IS NULL THEN RAISE EXCEPTION 'ITEM_PRICE_READ_AT_REQUIRED' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_payload->'rows')<>'array' THEN
  RAISE EXCEPTION 'ITEM_PRICE_ROWS_REQUIRED' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_state FROM catalog.item_price_source_state s WHERE s.source_key='feishu_cost_sheet' FOR UPDATE;
 v_first:=NOT FOUND OR v_state.cutoff_at IS NULL;
 v_cutoff:=coalesce(v_state.cutoff_at,v_read_at);
 IF v_state.source_key IS NULL THEN
  INSERT INTO catalog.item_price_source_state(source_key,cutoff_at,updated_at)
  VALUES('feishu_cost_sheet',v_cutoff,now());
 ELSE
  UPDATE catalog.item_price_source_state SET cutoff_at=v_cutoff,updated_at=now()
  WHERE source_key='feishu_cost_sheet';
 END IF;

 -- 首次接入：把商品主资料里有依据的历史成本价冻结为 legacy 价（1970 起生效，旧的发货时间都能选中）。
 IF v_first THEN
  INSERT INTO catalog.item_price(item_id,unit_price_cny,effective_at,effective_source,observed_at,note,created_by)
  SELECT c.item_id,p.price,'1970-01-01 00:00:00+00'::timestamptz,'legacy',v_read_at,
   '首次接入飞书成本表时，沿用商品主资料中有依据的历史成本价格',v_actor
  FROM catalog.item_current c
  JOIN catalog_private.item_financial_revision f
    ON f.item_id=c.item_id AND f.financial_revision=c.financial_revision
  CROSS JOIN LATERAL (SELECT CASE
    WHEN f.payload->'cost'->>'state'='observed'
     AND (f.payload->'cost'->>'raw') ~ '^[0-9]+(\.[0-9]+)?$'
    THEN (f.payload->'cost'->>'raw')::numeric ELSE NULL END AS price) p
  WHERE p.price IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM catalog.item_price x
     WHERE x.item_id=c.item_id AND x.effective_source='legacy');
  GET DIAGNOSTICS v_legacy=ROW_COUNT;
 END IF;

 FOR v_row IN SELECT x FROM jsonb_array_elements(p_payload->'rows') x LOOP
  BEGIN
   v_item:=nullif(btrim(coalesce(v_row->>'itemId','')),'')::uuid;
  EXCEPTION WHEN OTHERS THEN v_item:=NULL; END;
  IF v_item IS NULL OR NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=v_item) THEN
   v_skipped:=v_skipped+1; CONTINUE;
  END IF;

  -- 图片引用：同号多行不一致时 status='ambiguous'，不保留 token，也不猜选。
  IF (v_row->>'imageStatus') IS NOT NULL THEN
   INSERT INTO catalog.item_image_ref(item_id,file_token,status,width,height,source_code,source_row,updated_at)
   VALUES(v_item,
    CASE WHEN v_row->>'imageStatus'='available' THEN nullif(v_row->>'imageToken','') ELSE NULL END,
    CASE WHEN v_row->>'imageStatus' IN ('available','ambiguous','missing','failed')
      THEN v_row->>'imageStatus' ELSE 'missing' END,
    nullif(v_row->>'imageWidth','')::integer,nullif(v_row->>'imageHeight','')::integer,
    nullif(v_row->>'code',''),nullif(v_row->>'sourceRow','')::integer,now())
   ON CONFLICT (item_id) DO UPDATE SET
    file_token=excluded.file_token,status=excluded.status,width=excluded.width,height=excluded.height,
    source_code=excluded.source_code,source_row=excluded.source_row,updated_at=now()
   WHERE catalog.item_image_ref.file_token IS DISTINCT FROM excluded.file_token
      OR catalog.item_image_ref.status IS DISTINCT FROM excluded.status;
   IF FOUND THEN
    v_images:=v_images+1;
    DELETE FROM catalog.item_image i WHERE i.item_id=v_item
      AND (i.file_token IS DISTINCT FROM nullif(v_row->>'imageToken',''));
   END IF;
  END IF;

  -- 价格
  v_price:=NULL;
  IF (v_row->>'price') IS NOT NULL AND (v_row->>'price') ~ '^[0-9]+(\.[0-9]+)?$' THEN
   v_price:=(v_row->>'price')::numeric;
  END IF;
  IF v_price IS NULL THEN
   v_prices_missing:=v_prices_missing+1; CONTINUE;
  END IF;
  v_effective:=nullif(btrim(coalesce(v_row->>'effectiveAt','')),'')::timestamptz;
  v_source:=CASE WHEN v_effective IS NOT NULL THEN 'explicit' ELSE 'first_seen' END;
  -- 比较上次从飞书保存的价格。生效时间可补填或回溯，不能用它判断导入先后。
  SELECT * INTO v_latest FROM catalog.item_price p
   WHERE p.item_id=v_item AND p.effective_source<>'legacy'
   ORDER BY p.created_at DESC,p.id DESC LIMIT 1 FOR UPDATE;
  IF v_latest.id IS NOT NULL AND v_latest.unit_price_cny=v_price THEN
   IF v_effective IS NOT NULL AND v_latest.effective_source<>'manual' AND
     (v_latest.effective_source<>'explicit' OR v_latest.effective_at IS DISTINCT FROM v_effective) THEN
    UPDATE catalog.item_price p SET effective_at=v_effective,effective_source='explicit',
      source_code=nullif(v_row->>'code',''),source_row=nullif(v_row->>'sourceRow','')::integer,
      note='飞书明确调价时间',updated_at=now()
    WHERE p.id=v_latest.id;
    v_effective_updated:=v_effective_updated+1;
   ELSE
    v_unchanged:=v_unchanged+1;
   END IF;
  ELSE
   INSERT INTO catalog.item_price(item_id,unit_price_cny,effective_at,effective_source,
     observed_at,source_code,source_row,note,created_by)
   VALUES(v_item,v_price,coalesce(v_effective,v_read_at),v_source,v_read_at,
     nullif(v_row->>'code',''),nullif(v_row->>'sourceRow','')::integer,
     CASE WHEN v_effective IS NULL THEN '首次观察到该价格变化' ELSE '飞书明确调价时间' END,
     v_actor);
   v_inserted:=v_inserted+1;
  END IF;
 END LOOP;

 v_counts:=jsonb_build_object(
  'inserted',v_inserted,'effectiveUpdated',v_effective_updated,'unchanged',v_unchanged,'legacySeeded',v_legacy,
  'images',v_images,'priceMissing',v_prices_missing,'skipped',v_skipped,
  'unmatchedCodes',coalesce(p_payload->'unmatchedCodes','[]'::jsonb),
  'ambiguousCodes',coalesce(p_payload->'ambiguousCodes','[]'::jsonb),
  'duplicateCodes',coalesce(p_payload->'duplicateCodes','[]'::jsonb));
 UPDATE catalog.item_price_source_state SET
  last_read_at=v_read_at,last_status='success',last_error=NULL,
  last_revision=nullif(p_payload->>'revision','')::integer,
  last_counts=v_counts,cutoff_at=v_cutoff,updated_at=now()
 WHERE source_key='feishu_cost_sheet';
 PERFORM catalog.inventory_audit_write(v_actor,'item_price_import','item_price_source:feishu_cost_sheet',
  v_counts||jsonb_build_object('docTitle',p_payload->>'docTitle','rawSha256',p_payload->>'rawSha256'));
 RETURN jsonb_build_object('ok',true,'cutoffAt',v_cutoff,'counts',v_counts);
END $$;

-- 管理员按实际约定修正生效时间（只改时间，不改价格数值；每次修正留审计）。
CREATE OR REPLACE FUNCTION catalog.update_item_price_effective(p_price uuid,p_effective_at timestamptz,p_note text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_before catalog.item_price; v_note text;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_price IS NULL OR p_effective_at IS NULL THEN
  RAISE EXCEPTION 'ITEM_PRICE_EFFECTIVE_REQUIRED' USING ERRCODE='22023'; END IF;
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF v_note IS NOT NULL AND length(v_note)>200 THEN
  RAISE EXCEPTION 'ITEM_PRICE_NOTE_TOO_LONG' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_before FROM catalog.item_price p WHERE p.id=p_price FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ITEM_PRICE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_before.effective_source='legacy' THEN
  RAISE EXCEPTION 'ITEM_PRICE_LEGACY_IMMUTABLE' USING ERRCODE='22023'; END IF;
 UPDATE catalog.item_price p SET effective_at=p_effective_at,effective_source='manual',
  note=coalesce(v_note,p.note),updated_at=now()
 WHERE p.id=p_price;
 PERFORM catalog.inventory_audit_write(v_actor,'item_price_effective_updated','item_price:'||p_price::text,
  jsonb_build_object('priceId',p_price,'itemId',v_before.item_id,
   'before',v_before.effective_at,'after',p_effective_at,'note',v_note));
 RETURN jsonb_build_object('ok',true,'priceId',p_price,'effectiveAt',p_effective_at);
END $$;

-- 图片缓存写入（服务端首次访问时从飞书下载后保存，后续直接复用）。
CREATE OR REPLACE FUNCTION catalog.save_item_image(p_item uuid,p_file_token text,p_content_type text,
 p_image_bytes bytea,p_sha256 text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_ref catalog.item_image_ref;
BEGIN
 v_actor:=catalog.require_admin();
 IF p_item IS NULL OR nullif(btrim(coalesce(p_file_token,'')),'') IS NULL
  OR p_image_bytes IS NULL OR octet_length(p_image_bytes)=0
  OR nullif(btrim(coalesce(p_content_type,'')),'') IS NULL
  OR nullif(btrim(coalesce(p_sha256,'')),'') IS NULL THEN
  RAISE EXCEPTION 'ITEM_IMAGE_INVALID' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_ref FROM catalog.item_image_ref r WHERE r.item_id=p_item;
 IF v_ref.item_id IS NULL OR v_ref.file_token IS DISTINCT FROM p_file_token THEN
  RAISE EXCEPTION 'ITEM_IMAGE_TOKEN_MISMATCH' USING ERRCODE='22023'; END IF;
 INSERT INTO catalog.item_image(item_id,file_token,content_type,image_bytes,sha256,fetched_at)
 VALUES(p_item,p_file_token,p_content_type,p_image_bytes,p_sha256,now())
 ON CONFLICT (item_id) DO UPDATE SET file_token=excluded.file_token,
  content_type=excluded.content_type,image_bytes=excluded.image_bytes,
  sha256=excluded.sha256,fetched_at=now();
 RETURN jsonb_build_object('ok',true,'itemId',p_item,'bytes',octet_length(p_image_bytes));
END $$;

-- ---------------------------------------------------------------------------
-- 5. 权限
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE catalog.item_price FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;
REVOKE ALL ON TABLE catalog.item_price_source_state FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;
REVOKE ALL ON TABLE catalog.item_image_ref FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;
REVOKE ALL ON TABLE catalog.item_image FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;

REVOKE ALL ON FUNCTION catalog.item_legacy_price(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_code_index() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_price_context(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_price_history(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_price_source_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_image_ref(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_image(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.apply_item_price_import(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.update_item_price_effective(uuid,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.save_item_image(uuid,text,text,bytea,text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION catalog.read_item_code_index() TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_item_price_context(uuid[]) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_item_price_history(uuid) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_item_price_source_state() TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_item_image_ref(uuid) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_item_image(uuid) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.apply_item_price_import(jsonb) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.update_item_price_effective(uuid,timestamptz,text) TO ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.save_item_image(uuid,text,text,bytea,text) TO ice_p0_02_app_runner;

RESET ROLE;
