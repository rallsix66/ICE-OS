SET ROLE ice_p0_02_owner;

-- The app role still uses RPCs. FORCE RLS remains in place for the owner too.
DO $policies$
DECLARE entry record; operation text; predicate text:=
 'current_user = ''ice_p0_02_owner'' AND catalog.has_permission(''catalog.edit'')';
BEGIN
 FOR entry IN SELECT * FROM (VALUES
  ('baseline_release',ARRAY['SELECT','INSERT']),
  ('catalog_item',ARRAY['SELECT','INSERT']),
  ('catalog_item_code',ARRAY['SELECT','INSERT']),
  ('item_revision',ARRAY['SELECT','INSERT']),
  ('item_current',ARRAY['SELECT','INSERT','UPDATE']),
  ('audit_event',ARRAY['SELECT','INSERT']),
  ('product_source_profile',ARRAY['SELECT','INSERT','UPDATE']),
  ('product_source_batch',ARRAY['SELECT','INSERT','UPDATE']),
  ('product_source_row',ARRAY['SELECT','INSERT']),
  ('product_source_binding',ARRAY['SELECT','INSERT','UPDATE']),
  ('product_source_adoption',ARRAY['SELECT','INSERT','UPDATE']),
  ('product_source_result',ARRAY['SELECT','INSERT']),
  ('product_source_issue',ARRAY['SELECT','INSERT','UPDATE']),
  ('product_source_request',ARRAY['SELECT','INSERT']),
  ('product_source_field_decision',ARRAY['SELECT','INSERT','UPDATE']),
  ('product_source_duplicate_decision',ARRAY['SELECT','INSERT','UPDATE'])
 ) AS allowed(table_name,operations)
 LOOP
  FOREACH operation IN ARRAY entry.operations LOOP
   EXECUTE format('DROP POLICY IF EXISTS %I ON catalog.%I','delegated_catalog_'||lower(operation),entry.table_name);
   EXECUTE format('CREATE POLICY %I ON catalog.%I FOR %s %s',
    'delegated_catalog_'||lower(operation),entry.table_name,operation,CASE operation
      WHEN 'SELECT' THEN 'USING ('||predicate||')'
      WHEN 'INSERT' THEN 'WITH CHECK ('||predicate||')'
      ELSE 'USING ('||predicate||') WITH CHECK ('||predicate||')' END);
  END LOOP;
 END LOOP;
END
$policies$;


CREATE OR REPLACE FUNCTION catalog.require_inventory_mapping_confirm(p_warehouse_id uuid DEFAULT NULL) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_permission('inventory.overseas.confirm_mapping');
BEGIN
 PERFORM catalog.require_permission('inventory.overseas.view');
 IF NOT catalog.is_admin() AND p_warehouse_id IS NOT NULL
   AND NOT p_warehouse_id=ANY(catalog.access_member_warehouse_ids()) THEN
  RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 RETURN actor;
END $$;

CREATE OR REPLACE FUNCTION catalog.require_inventory_mapping_request(p_action text,p_payload jsonb) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid; mapping_warehouse uuid;
BEGIN
 IF catalog.is_admin() OR p_action NOT IN ('confirm_inventory_mapping','replace_inventory_mapping',
   'recheck_inventory_mapping','disable_inventory_mapping') OR p_action IS NULL THEN
  RETURN catalog.require_admin();
 END IF;
 actor:=catalog.require_inventory_mapping_confirm();
 IF p_action='confirm_inventory_mapping' THEN
  IF EXISTS (
   SELECT 1 FROM jsonb_array_elements(p_payload->'mappings') line
   WHERE NOT EXISTS (SELECT 1 FROM catalog.inventory_warehouse w
    WHERE w.account_id=catalog.inventory_bound_account_id()
      AND w.external_warehouse_id=btrim(line->>'warehouseExternalId')
      AND w.id=ANY(catalog.access_member_warehouse_ids()))
  ) THEN RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501'; END IF;
 ELSE
  SELECT warehouse_id INTO mapping_warehouse FROM catalog.inventory_sku_mapping
   WHERE id=coalesce(p_payload->>'mappingId',p_payload->>'oldMappingId')::uuid;
  IF mapping_warehouse IS NULL THEN RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501'; END IF;
  PERFORM catalog.require_inventory_mapping_confirm(mapping_warehouse);
 END IF;
 RETURN actor;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_mapping_account() RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm();
 RETURN catalog.inventory_bound_account_id();
END $$;

CREATE OR REPLACE FUNCTION catalog.confirm_inventory_mapping(p_request uuid,p_intent text,p_mappings jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_aid uuid; v_e jsonb; v_applied integer:=0;
 v_skipped jsonb:='[]'::jsonb; v_committed jsonb:='[]'::jsonb; v_sku text; v_unit text; v_reason text;
 v_item uuid; v_wh_ext text; v_wh uuid; v_variant uuid; v_variant_key text;
 v_old catalog.inventory_sku_mapping; v_version integer; v_supersedes uuid; v_expected integer;
 v_verification boolean;
 v_result jsonb;
BEGIN
 v_actor:=catalog.require_inventory_mapping_confirm();
 v_prior:=catalog.inventory_request_prior(p_request,p_intent,'confirm_inventory_mapping',
  jsonb_build_object('mappings',p_mappings));
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RAISE EXCEPTION 'INVENTORY_ACCOUNT_MISSING' USING ERRCODE='22023'; END IF;
 PERFORM catalog.inventory_block_if_pending(v_aid,p_request,v_actor,'confirm_inventory_mapping',p_intent,
  jsonb_build_object('mappings',p_mappings));
 IF p_mappings IS NULL OR jsonb_typeof(p_mappings)<>'array' THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_INPUT:mappings' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory.mapping:'||v_aid::text,944));
 FOR v_e IN SELECT m.value FROM jsonb_array_elements(p_mappings) m LOOP
  v_sku:=NULL; v_unit:=NULL; v_reason:=NULL; v_wh_ext:=NULL;
  BEGIN
   IF jsonb_typeof(v_e)<>'object' THEN
    RAISE EXCEPTION 'INVENTORY_MAPPING_INVALID' USING ERRCODE='22023'; END IF;
   v_sku:=nullif(btrim(coalesce(v_e->>'externalSku','')),'');
   v_unit:=nullif(btrim(coalesce(v_e->>'unit','')),'');
   v_wh_ext:=nullif(btrim(coalesce(v_e->>'warehouseExternalId','')),'');
   v_reason:=nullif(btrim(coalesce(v_e->>'reason','')),'');
   v_variant_key:=coalesce(nullif(btrim(coalesce(v_e->>'variantKey','')),''),'default');
   v_item:=NULL;
   IF jsonb_typeof(v_e->'itemId')='string' AND (v_e->>'itemId')<>'' THEN
    BEGIN v_item:=(v_e->>'itemId')::uuid;
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'INVENTORY_MAPPING_INVALID:itemId' USING ERRCODE='22023'; END;
   END IF;
   v_expected:=catalog.inventory_int_or_null(v_e->'expectedVersion','expectedVersion');
   v_verification:=lower(coalesce(v_e->>'verification',''))='true';
   IF v_sku IS NULL OR v_unit IS NULL OR v_item IS NULL OR v_wh_ext IS NULL OR v_reason IS NULL
    OR length(v_unit)>20 OR length(v_reason)>500 THEN
    RAISE EXCEPTION 'INVENTORY_MAPPING_INVALID' USING ERRCODE='22023'; END IF;
   IF NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=v_item) THEN
    RAISE EXCEPTION 'INVENTORY_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
   SELECT w.id INTO v_wh FROM catalog.inventory_warehouse w
   WHERE w.account_id=v_aid AND w.external_warehouse_id=v_wh_ext;
   IF v_wh IS NULL THEN RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023'; END IF;
   SELECT v.id INTO v_variant FROM catalog.inventory_variant v
   WHERE v.item_id=v_item AND v.variant_key=v_variant_key;
   IF v_variant IS NULL THEN
    INSERT INTO catalog.inventory_variant(item_id,variant_key,unit)
    VALUES(v_item,v_variant_key,v_unit) RETURNING id INTO v_variant;
   ELSE
    IF (SELECT v.unit FROM catalog.inventory_variant v WHERE v.id=v_variant) IS NOT NULL
     AND (SELECT v.unit FROM catalog.inventory_variant v WHERE v.id=v_variant)<>v_unit THEN
     RAISE EXCEPTION 'INVENTORY_MAPPING_UNIT_CONFLICT' USING ERRCODE='22023'; END IF;
    UPDATE catalog.inventory_variant SET unit=v_unit WHERE id=v_variant AND unit IS NULL;
   END IF;
   SELECT * INTO v_old FROM catalog.inventory_sku_mapping m
   WHERE m.account_id=v_aid AND m.external_sku=v_sku AND m.warehouse_id=v_wh
   ORDER BY m.version DESC LIMIT 1 FOR UPDATE;
   IF v_old.id IS NOT NULL THEN
    -- Any existing row (confirmed/disabled/recheck) must be re-confirmed with the exact version the
    -- operator saw. A missing expectedVersion is only valid for the first mapping of this key.
    IF v_expected IS NULL OR v_expected<>v_old.version THEN
     RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
    IF v_old.status='confirmed' AND v_old.item_id=v_item AND v_old.unit=v_unit THEN
     RAISE EXCEPTION 'INVENTORY_MAPPING_UNCHANGED' USING ERRCODE='22023'; END IF;
    v_supersedes:=v_old.id; v_version:=v_old.version+1;
    IF v_old.status='confirmed' THEN
     UPDATE catalog.inventory_sku_mapping SET status='disabled' WHERE id=v_old.id;
    END IF;
   ELSE
    IF v_expected IS NOT NULL THEN
     RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
    v_version:=1;
   END IF;
   INSERT INTO catalog.inventory_sku_mapping(account_id,warehouse_id,external_sku,item_id,
    variant_id,unit,status,version,supersedes_id,evidence,note,actor_id)
   VALUES(v_aid,v_wh,v_sku,v_item,v_variant,v_unit,'confirmed',v_version,v_supersedes,
    jsonb_build_object('source',CASE WHEN v_verification THEN 'manual_confirm_validation' ELSE 'manual_confirm' END,
     'actorId',v_actor,'reason',v_reason,'variantKey',v_variant_key,
     'verification',v_verification,
     'unitConfirmed',CASE WHEN v_verification THEN false ELSE true END),v_reason,v_actor);
   UPDATE catalog.inventory_mapping_candidate c
   SET status='confirmed',resolved_at=now(),
    resolved_mapping_id=(SELECT m.id FROM catalog.inventory_sku_mapping m
     WHERE m.account_id=v_aid AND m.warehouse_id=v_wh AND m.external_sku=v_sku AND m.status='confirmed')
   WHERE c.account_id=v_aid AND c.warehouse_id=v_wh AND c.external_sku=v_sku;
   v_applied:=v_applied+1;
   v_committed:=v_committed||jsonb_build_array(jsonb_build_object(
    'mappingId',(SELECT m.id FROM catalog.inventory_sku_mapping m
      WHERE m.account_id=v_aid AND m.warehouse_id=v_wh AND m.external_sku=v_sku AND m.status='confirmed'),
    'externalSku',v_sku,'warehouseExternalId',v_wh_ext,'itemId',v_item,'unit',v_unit,
    'version',v_version,'effectiveAt','next_batch'));
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS v_reason=MESSAGE_TEXT;
   IF SQLSTATE NOT IN('22023','40001','23505') THEN RAISE; END IF;
   v_skipped:=v_skipped||jsonb_build_array(jsonb_build_object(
    'externalSku',v_sku,'warehouseExternalId',v_wh_ext,
    'reason',coalesce(split_part(v_reason,':',1),'INVENTORY_MAPPING_INVALID')));
  END;
 END LOOP;
 v_result:=jsonb_build_object('ok',true,'applied',v_applied,'skipped',v_skipped,'committed',v_committed);
 PERFORM catalog.inventory_record_request(p_request,p_intent,'confirm_inventory_mapping',
  jsonb_build_object('mappings',p_mappings),NULL,v_result,v_actor);
 PERFORM catalog.inventory_audit_write(v_actor,'confirm_inventory_mapping',v_aid::text,
  jsonb_build_object('applied',v_applied,'skipped',v_skipped,'committed',v_committed));
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.recheck_inventory_mapping(p_request uuid,p_intent text,
 p_mapping_id uuid,p_note text,p_expected_version integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_map catalog.inventory_sku_mapping; v_result jsonb;
BEGIN
 v_actor:=catalog.require_inventory_mapping_confirm();
 v_prior:=catalog.inventory_request_prior(p_request,p_intent,'recheck_inventory_mapping',
  jsonb_build_object('mappingId',p_mapping_id,'expectedVersion',p_expected_version,'reason',p_note));
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_mapping_id IS NULL OR p_expected_version IS NULL OR p_expected_version<=0
  OR (p_note IS NOT NULL AND length(p_note)>1000) THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory.mapping:'||p_mapping_id::text,945));
 SELECT * INTO v_map FROM catalog.inventory_sku_mapping m WHERE m.id=p_mapping_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_FOUND' USING ERRCODE='22023'; END IF;
 PERFORM catalog.inventory_block_if_pending(v_map.account_id,p_request,v_actor,'recheck_inventory_mapping',p_intent,
  jsonb_build_object('mappingId',p_mapping_id,'expectedVersion',p_expected_version,'reason',p_note));
 IF v_map.version<>p_expected_version THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
 IF v_map.status<>'confirmed' THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_CONFIRMED' USING ERRCODE='22023'; END IF;
 UPDATE catalog.inventory_sku_mapping SET status='recheck',note=coalesce(p_note,note)
 WHERE id=p_mapping_id;
 v_result:=jsonb_build_object('ok',true,'mappingId',v_map.id,'status','recheck',
  'externalSku',v_map.external_sku,'warehouseId',v_map.warehouse_id,'itemId',v_map.item_id,
  'version',v_map.version,'effectiveAt','immediate');
 PERFORM catalog.inventory_record_request(p_request,p_intent,'recheck_inventory_mapping',
  jsonb_build_object('mappingId',p_mapping_id,'note',p_note,'expectedVersion',p_expected_version),
  NULL,v_result,v_actor);
 PERFORM catalog.inventory_audit_write(v_actor,'recheck_inventory_mapping',p_mapping_id::text,v_result);
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.disable_inventory_mapping(p_request uuid,p_intent text,p_mapping_id uuid,
 p_note text,p_expected_version integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_map catalog.inventory_sku_mapping; v_result jsonb;
BEGIN
 v_actor:=catalog.require_inventory_mapping_confirm();
 v_prior:=catalog.inventory_request_prior(p_request,p_intent,'disable_inventory_mapping',
  jsonb_build_object('mappingId',p_mapping_id,'expectedVersion',p_expected_version,'reason',p_note));
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_mapping_id IS NULL OR p_expected_version IS NULL OR p_expected_version<=0
  OR (p_note IS NOT NULL AND length(p_note)>1000) THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory.mapping:'||p_mapping_id::text,945));
 SELECT * INTO v_map FROM catalog.inventory_sku_mapping m WHERE m.id=p_mapping_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_FOUND' USING ERRCODE='22023'; END IF;
 PERFORM catalog.inventory_block_if_pending(v_map.account_id,p_request,v_actor,'disable_inventory_mapping',p_intent,
  jsonb_build_object('mappingId',p_mapping_id,'expectedVersion',p_expected_version,'reason',p_note));
 IF v_map.version<>p_expected_version THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
 IF v_map.status='disabled' THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_CONFIRMED' USING ERRCODE='22023'; END IF;
 UPDATE catalog.inventory_sku_mapping SET status='disabled',
  note=coalesce(nullif(btrim(coalesce(p_note,'')),''),note)
 WHERE id=p_mapping_id;
 v_result:=jsonb_build_object('ok',true,'mappingId',v_map.id,'status','disabled',
  'externalSku',v_map.external_sku,'warehouseId',v_map.warehouse_id,'itemId',v_map.item_id,
  'version',v_map.version);
 PERFORM catalog.inventory_record_request(p_request,p_intent,'disable_inventory_mapping',
  jsonb_build_object('mappingId',p_mapping_id,'note',p_note,'expectedVersion',p_expected_version),
  NULL,v_result,v_actor);
 PERFORM catalog.inventory_audit_write(v_actor,'disable_inventory_mapping',p_mapping_id::text,v_result);
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.replace_inventory_mapping(p_request uuid,p_intent text,
 p_old_mapping_id uuid,p_old_expected_version integer,p_item uuid,p_new_sku text,
 p_unit text,p_reason text,p_note text,p_new_expected_version integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_aid uuid; v_old catalog.inventory_sku_mapping;
 v_wh uuid; v_sku text; v_unit text; v_reason text; v_note text; v_payload jsonb;
 v_variant uuid; v_variant_key text:='default';
 v_new catalog.inventory_sku_mapping; v_new_id uuid; v_new_version integer:=NULL; v_supersedes uuid;
 v_released_only boolean:=false; v_result jsonb;
BEGIN
 v_actor:=catalog.require_inventory_mapping_confirm();
 v_payload:=jsonb_build_object(
  'oldMappingId',p_old_mapping_id,'expectedOldVersion',p_old_expected_version,
  'itemId',p_item,'newExternalSku',p_new_sku,'expectedNewVersion',p_new_expected_version,
  'unit',p_unit,'reason',p_reason,'note',p_note);
 v_prior:=catalog.inventory_request_prior(p_request,p_intent,'replace_inventory_mapping',v_payload);
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RAISE EXCEPTION 'INVENTORY_ACCOUNT_MISSING' USING ERRCODE='22023'; END IF;
 PERFORM catalog.inventory_block_if_pending(v_aid,p_request,v_actor,'replace_inventory_mapping',
  p_intent,v_payload);
 v_sku:=nullif(btrim(coalesce(p_new_sku,'')),'');
 v_unit:=nullif(btrim(coalesce(p_unit,'')),'');
 v_reason:=nullif(btrim(coalesce(p_reason,'')),'');
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF p_request IS NULL OR p_intent IS NULL OR p_intent!~'^[a-f0-9]{64}$'
  OR p_old_mapping_id IS NULL OR p_old_expected_version IS NULL OR p_old_expected_version<=0
  OR p_item IS NULL OR v_sku IS NULL OR v_unit IS NULL OR v_reason IS NULL
  OR length(v_sku)>200 OR length(v_unit)>20 OR length(v_reason)>500
  OR length(coalesce(v_note,''))>500 THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=p_item) THEN
  RAISE EXCEPTION 'INVENTORY_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory.mapping:'||v_aid::text,944));
 SELECT * INTO v_old FROM catalog.inventory_sku_mapping m WHERE m.id=p_old_mapping_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_old.account_id<>v_aid OR v_old.warehouse_id IS NULL THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_old.version<>p_old_expected_version THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
 IF v_old.status<>'confirmed' THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_NOT_CONFIRMED' USING ERRCODE='22023'; END IF;
 IF v_old.item_id<>p_item THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_ITEM_MISMATCH' USING ERRCODE='22023'; END IF;
 v_wh:=v_old.warehouse_id;
 IF v_old.external_sku=v_sku THEN
  RAISE EXCEPTION 'INVENTORY_MAPPING_UNCHANGED' USING ERRCODE='22023'; END IF;
 -- 目标 SKU 必须是该仓最后完整成功批次里的真实来源行，不接受任意字符串。
 IF NOT EXISTS(
   SELECT 1 FROM catalog.inventory_warehouse_read_state(v_aid,ARRAY[v_wh]) st
   JOIN catalog.inventory_batch_row br ON br.batch_id=st.last_batch_id AND br.external_sku=v_sku
   WHERE st.warehouse_id=v_wh) THEN
  RAISE EXCEPTION 'INVENTORY_SOURCE_UNKNOWN' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_new FROM catalog.inventory_sku_mapping m
  WHERE m.account_id=v_aid AND m.warehouse_id=v_wh AND m.external_sku=v_sku
  ORDER BY m.version DESC, m.created_at DESC LIMIT 1 FOR UPDATE;
 IF v_new.id IS NOT NULL THEN
  IF p_new_expected_version IS NULL OR p_new_expected_version<>v_new.version THEN
   RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
  IF v_new.status='confirmed' AND v_new.item_id=p_item THEN
   -- 目标已经就是 A：只退出 S1，保持 S2 现有关系与版本。
   v_released_only:=true;
  ELSE
   v_supersedes:=v_new.id; v_new_version:=v_new.version+1;
   IF v_new.status='confirmed' THEN
    UPDATE catalog.inventory_sku_mapping SET status='disabled' WHERE id=v_new.id; END IF;
  END IF;
 ELSE
  IF p_new_expected_version IS NOT NULL THEN
   RAISE EXCEPTION 'INVENTORY_MAPPING_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
  v_new_version:=1; v_supersedes:=NULL;
 END IF;
 IF NOT v_released_only THEN
  SELECT v.id INTO v_variant FROM catalog.inventory_variant v
   WHERE v.item_id=p_item AND v.variant_key=v_variant_key;
  IF v_variant IS NULL THEN
   INSERT INTO catalog.inventory_variant(item_id,variant_key,unit)
   VALUES(p_item,v_variant_key,v_unit) RETURNING id INTO v_variant;
  ELSE
   IF (SELECT v.unit FROM catalog.inventory_variant v WHERE v.id=v_variant) IS NOT NULL
    AND (SELECT v.unit FROM catalog.inventory_variant v WHERE v.id=v_variant)<>v_unit THEN
    RAISE EXCEPTION 'INVENTORY_MAPPING_UNIT_CONFLICT' USING ERRCODE='22023'; END IF;
   UPDATE catalog.inventory_variant SET unit=v_unit WHERE id=v_variant AND unit IS NULL;
  END IF;
  INSERT INTO catalog.inventory_sku_mapping(account_id,warehouse_id,external_sku,item_id,
   variant_id,unit,status,version,supersedes_id,evidence,note,actor_id)
  VALUES(v_aid,v_wh,v_sku,p_item,v_variant,v_unit,'confirmed',v_new_version,v_supersedes,
   jsonb_build_object('source','inline_binding_edit','actorId',v_actor,'reason',v_reason,
    'variantKey',v_variant_key,'unitConfirmed',true,
    'replacedMappingId',v_old.id,'replacedExternalSku',v_old.external_sku),
   v_reason,v_actor) RETURNING id INTO v_new_id;
  UPDATE catalog.inventory_mapping_candidate c
  SET status='confirmed',resolved_at=now(),resolved_mapping_id=v_new_id
  WHERE c.account_id=v_aid AND c.warehouse_id=v_wh AND c.external_sku=v_sku;
 END IF;
 UPDATE catalog.inventory_sku_mapping SET status='disabled',
  note=coalesce(v_note,note)
 WHERE id=v_old.id;
 v_result:=jsonb_build_object('ok',true,'applied',1,
  'releasedOnly',v_released_only,
  'oldMappingId',v_old.id,'oldExternalSku',v_old.external_sku,
  'newMappingId',coalesce(v_new_id,v_new.id),'newExternalSku',v_sku,
  'itemId',p_item,'warehouseId',v_wh,
  'newVersion',CASE WHEN v_released_only THEN v_new.version ELSE v_new_version END,
  'effectiveAt','next_batch');
 PERFORM catalog.inventory_record_request(p_request,p_intent,'replace_inventory_mapping',
  v_payload,NULL,v_result,v_actor);
 PERFORM catalog.inventory_audit_write(v_actor,'replace_inventory_mapping',v_wh::text,v_result);
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.inventory_request_prior(p_request uuid,p_intent text,p_action text,
 p_payload jsonb DEFAULT NULL) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_row catalog.inventory_request;
BEGIN
 v_actor:=catalog.require_inventory_mapping_request(p_action,p_payload);
 IF p_request IS NULL OR p_intent IS NULL OR p_intent!~'^[a-f0-9]{64}$' OR p_action IS NULL THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_REQUEST' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request::text,940));
 SELECT * INTO v_row FROM catalog.inventory_request r WHERE r.request_id=p_request FOR UPDATE;
 IF FOUND THEN
  IF v_row.intent_hash<>p_intent OR v_row.action<>p_action
   OR (v_row.actor_id IS NOT NULL AND v_row.actor_id<>v_actor) THEN
   RAISE EXCEPTION 'INVENTORY_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
  -- Same request/intent must also carry the same complete content: a colliding old fingerprint is not
  -- allowed to substitute a different mapping set / settings payload.
  IF p_payload IS NOT NULL AND catalog.inventory_payload_key(p_action,v_row.payload)
   IS DISTINCT FROM catalog.inventory_payload_key(p_action,p_payload) THEN
   RAISE EXCEPTION 'INVENTORY_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
  IF v_row.response IS NULL THEN
   RAISE EXCEPTION 'INVENTORY_REQUEST_INCOMPLETE' USING ERRCODE='40001'; END IF;
  RETURN v_row.response;
 END IF;
 RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION catalog.begin_inventory_pending_action(p_request uuid,p_intent text,
 p_action text,p_payload jsonb) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_aid uuid; v_row catalog.inventory_pending_action;
BEGIN
 v_actor:=catalog.require_inventory_mapping_request(p_action,p_payload);
 IF p_request IS NULL OR p_intent IS NULL OR p_intent!~'^[a-f0-9]{64}$'
  OR p_action IS NULL OR length(btrim(p_action))=0 OR length(p_action)>100
  OR (p_payload IS NOT NULL AND jsonb_typeof(p_payload)<>'object') THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_REQUEST' USING ERRCODE='22023'; END IF;
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RAISE EXCEPTION 'INVENTORY_ACCOUNT_MISSING' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory.pending:'||v_aid::text,948));
 SELECT * INTO v_row FROM catalog.inventory_pending_action p WHERE p.request_id=p_request FOR UPDATE;
 IF v_row.request_id IS NOT NULL THEN
  IF v_row.actor_id IS DISTINCT FROM v_actor THEN
   RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501'; END IF;
  IF v_row.intent_hash<>p_intent OR v_row.action<>p_action THEN
   RAISE EXCEPTION 'INVENTORY_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
  -- The registered content is authoritative: re-registering the same requestId/intent with a
  -- different payload (e.g. an ambiguous legacy fingerprint) is rejected.
  IF catalog.inventory_payload_key(p_action,v_row.payload)
   IS DISTINCT FROM catalog.inventory_payload_key(p_action,coalesce(p_payload,'{}'::jsonb)) THEN
   RAISE EXCEPTION 'INVENTORY_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
  RETURN jsonb_build_object('ok',true,'requestId',v_row.request_id,'action',v_row.action,
   'status',v_row.status,'errorCode',v_row.error_code,'createdAt',v_row.created_at,'replayed',true,
   'actorId',v_row.actor_id,'accountId',v_row.account_id);
 END IF;
 IF EXISTS(SELECT 1 FROM catalog.inventory_pending_action p
   WHERE p.account_id=v_aid AND p.status='pending') THEN
  RAISE EXCEPTION 'INVENTORY_PENDING_RECOVERY_REQUIRED' USING ERRCODE='55000'; END IF;
 INSERT INTO catalog.inventory_pending_action(request_id,account_id,actor_id,action,intent_hash,
  payload,status,created_at,updated_at)
 VALUES(p_request,v_aid,v_actor,p_action,p_intent,coalesce(p_payload,'{}'::jsonb),'pending',now(),now())
 RETURNING * INTO v_row;
 PERFORM catalog.inventory_audit_write(v_actor,'begin_inventory_pending_action',p_request::text,
  jsonb_build_object('action',p_action,'intentHash',p_intent));
 RETURN jsonb_build_object('ok',true,'requestId',v_row.request_id,'action',v_row.action,
  'status',v_row.status,'createdAt',v_row.created_at,'replayed',false,
  'actorId',v_row.actor_id,'accountId',v_row.account_id);
END $$;

CREATE OR REPLACE FUNCTION catalog.complete_inventory_pending_action(p_request uuid,p_status text,
 p_response jsonb,p_error_code text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_row catalog.inventory_pending_action;
BEGIN
 IF p_request IS NULL OR p_status IS NULL OR p_status NOT IN('completed','failed') THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_INPUT:status' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_row FROM catalog.inventory_pending_action p WHERE p.request_id=p_request FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_PENDING_NOT_FOUND' USING ERRCODE='22023'; END IF;
 v_actor:=catalog.require_inventory_mapping_request(v_row.action,v_row.payload);
 -- Only the original operator may resolve the original pending request; another admin sees "busy"
 -- and cannot unlock it by knowing the requestId.
 IF v_row.actor_id IS DISTINCT FROM v_actor THEN
  RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF v_row.status<>'pending' THEN
  RAISE EXCEPTION 'INVENTORY_PENDING_ALREADY_RESOLVED' USING ERRCODE='55000'; END IF;
 -- A completed unlock requires the real business receipt of the same request/action/intent; a
 -- failure response never counts as "unlocked".
 IF p_status='completed' AND NOT EXISTS(
  SELECT 1 FROM catalog.inventory_request ir
  WHERE ir.request_id=p_request AND ir.response IS NOT NULL
   AND ir.action=v_row.action AND ir.intent_hash=v_row.intent_hash
   AND ir.actor_id IS NOT DISTINCT FROM v_actor) THEN
  RAISE EXCEPTION 'INVENTORY_RECEIPT_MISSING' USING ERRCODE='55000'; END IF;
 UPDATE catalog.inventory_pending_action SET status=p_status,
  response=CASE WHEN p_response IS NULL OR jsonb_typeof(p_response)<>'object' THEN NULL ELSE p_response END,
  error_code=left(coalesce(p_error_code,''),200),updated_at=now()
 WHERE request_id=p_request RETURNING * INTO v_row;
 PERFORM catalog.inventory_audit_write(v_actor,'complete_inventory_pending_action',p_request::text,
  jsonb_build_object('status',p_status,'errorCode',p_error_code));
 RETURN jsonb_build_object('ok',true,'requestId',v_row.request_id,'status',v_row.status,
  'errorCode',v_row.error_code,'updatedAt',v_row.updated_at);
END $$;

CREATE OR REPLACE FUNCTION catalog.settle_inventory_pending_action(p_request uuid,p_action text,
 p_intent text,p_payload jsonb,p_error_code text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_row catalog.inventory_pending_action; v_req catalog.inventory_request;
BEGIN
 v_actor:=catalog.require_inventory_mapping_request(p_action,p_payload);
 IF p_request IS NULL OR p_action IS NULL OR length(btrim(p_action))=0
  OR p_intent IS NULL OR p_intent!~'^[a-f0-9]{64}$'
  OR (p_payload IS NOT NULL AND jsonb_typeof(p_payload)<>'object') THEN
  RETURN jsonb_build_object('ok',false,'settled',false,'reason','INVALID_REQUEST'); END IF;
 SELECT * INTO v_row FROM catalog.inventory_pending_action p WHERE p.request_id=p_request FOR UPDATE;
 IF v_row.request_id IS NULL THEN
  -- No pending row: only "nothing was ever registered" can be called settled. A request row without a
  -- response is an incomplete/unknown execution, not a definitive failure.
  SELECT * INTO v_req FROM catalog.inventory_request r WHERE r.request_id=p_request;
  IF v_req.request_id IS NOT NULL THEN
   IF v_req.response IS NOT NULL THEN
    RETURN jsonb_build_object('ok',false,'settled',false,'reason','HAS_RECEIPT'); END IF;
   RETURN jsonb_build_object('ok',false,'settled',false,'reason','NOT_PENDING'); END IF;
  RETURN jsonb_build_object('ok',true,'settled',true,'reason','NO_PENDING'); END IF;
 IF v_row.actor_id IS DISTINCT FROM v_actor THEN
  RETURN jsonb_build_object('ok',false,'settled',false,'reason','FORBIDDEN'); END IF;
 IF v_row.action IS DISTINCT FROM p_action OR v_row.intent_hash IS DISTINCT FROM p_intent
  OR catalog.inventory_payload_key(p_action,v_row.payload)
   IS DISTINCT FROM catalog.inventory_payload_key(p_action,coalesce(p_payload,'{}'::jsonb)) THEN
  RETURN jsonb_build_object('ok',false,'settled',false,'reason','NOT_ORIGINAL'); END IF;
 IF v_row.status<>'pending' THEN
  RETURN jsonb_build_object('ok',false,'settled',false,'reason','NOT_PENDING'); END IF;
 -- A success receipt from the same request/action/intent must never be re-judged as failed.
 SELECT * INTO v_req FROM catalog.inventory_request r WHERE r.request_id=p_request;
 IF v_req.request_id IS NOT NULL THEN
  IF v_req.response IS NOT NULL THEN
   RETURN jsonb_build_object('ok',false,'settled',false,'reason','HAS_RECEIPT'); END IF;
  -- Incomplete business execution (no response yet) is an unknown outcome, not a definitive failure.
  RETURN jsonb_build_object('ok',false,'settled',false,'reason','NOT_PENDING'); END IF;
 UPDATE catalog.inventory_pending_action SET status='failed',response=NULL,
  error_code=left(coalesce(p_error_code,'INVALID_INPUT'),200),updated_at=now()
 WHERE request_id=p_request RETURNING * INTO v_row;
 PERFORM catalog.inventory_audit_write(v_actor,'settle_inventory_pending_action',p_request::text,
  jsonb_build_object('action',p_action,'intentHash',p_intent,'errorCode',p_error_code));
 RETURN jsonb_build_object('ok',true,'settled',true,'reason','SETTLED','status',v_row.status,
  'errorCode',v_row.error_code,'updatedAt',v_row.updated_at);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_pending_actions() RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_aid uuid; v_items jsonb; v_actor uuid;
BEGIN
 v_actor:=CASE WHEN catalog.is_admin() THEN catalog.require_admin() ELSE catalog.require_inventory_mapping_confirm() END;
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RETURN jsonb_build_object('items','[]'::jsonb); END IF;
 SELECT coalesce(jsonb_agg(x.obj ORDER BY x.created_at DESC),'[]'::jsonb)
 INTO v_items FROM (
  SELECT p.created_at,
   CASE WHEN p.actor_id IS NOT DISTINCT FROM v_actor THEN jsonb_build_object(
     'requestId',p.request_id,'action',p.action,'intentHash',p.intent_hash,'payload',p.payload,
     'actorId',p.actor_id,'accountId',p.account_id,'mine',true,
     'status',p.status,'response',p.response,'errorCode',p.error_code,
     'createdAt',p.created_at,'updatedAt',p.updated_at)
    ELSE jsonb_build_object('foreign',true,'mine',false,'action',p.action,
     'status',p.status,'createdAt',p.created_at,'updatedAt',p.updated_at) END AS obj
  FROM catalog.inventory_pending_action p
  WHERE p.account_id=v_aid AND p.status='pending' AND (catalog.is_admin() OR p.actor_id=v_actor)
  UNION ALL
  SELECT p.created_at,
   jsonb_build_object('requestId',p.request_id,'action',p.action,'intentHash',p.intent_hash,
    'payload',p.payload,'actorId',p.actor_id,'accountId',p.account_id,'mine',(p.actor_id IS NOT DISTINCT FROM v_actor),
    'status',p.status,'response',p.response,'errorCode',p.error_code,
    'createdAt',p.created_at,'updatedAt',p.updated_at)
  FROM catalog.inventory_pending_action p
  WHERE p.account_id=v_aid AND p.status<>'pending'
   AND p.actor_id IS NOT DISTINCT FROM v_actor
   AND p.updated_at>now()-interval '24 hours'
 ) x;
 RETURN jsonb_build_object('items',v_items);
END $$;

CREATE OR REPLACE FUNCTION catalog.reconcile_inventory_request(p_request uuid,p_intent text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_row catalog.inventory_request; v_actor uuid; v_pending catalog.inventory_pending_action;
 v_internal boolean;
BEGIN
 v_internal:=current_user='ice_p0_02_owner' AND session_user='ice_p0_02_sync_runner';
 IF v_internal THEN v_actor:=NULL; ELSE v_actor:=CASE WHEN catalog.is_admin() THEN catalog.require_admin() ELSE catalog.require_inventory_mapping_confirm() END; END IF;
 IF p_request IS NULL OR p_intent IS NULL OR p_intent!~'^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'INVENTORY_INVALID_REQUEST' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_row FROM catalog.inventory_request r WHERE r.request_id=p_request;
 IF v_row.request_id IS NULL THEN
  -- No business receipt yet. If someone else owns a pending request for this id, a different admin
  -- must not read it as their own "clear not found"; it is a busy/forbidden target.
  SELECT * INTO v_pending FROM catalog.inventory_pending_action p WHERE p.request_id=p_request;
  IF NOT v_internal AND v_pending.request_id IS NOT NULL AND v_pending.actor_id IS DISTINCT FROM v_actor THEN
   RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501'; END IF;
  -- Reconcile is bound to the complete persisted intent too: a different intent must not be reported
  -- as a clear "not found" that the UI may retry as if it were the original request.
  IF NOT v_internal AND v_pending.request_id IS NOT NULL
   AND v_pending.intent_hash IS DISTINCT FROM p_intent THEN
   RAISE EXCEPTION 'INVENTORY_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
  -- A failed terminal is a real, repeatable outcome of the same original request. It is not a business
  -- receipt and must never be retried, but it does release the recovery lock (no business effect happened).
  IF v_pending.request_id IS NOT NULL AND v_pending.status='failed' THEN
   RETURN jsonb_build_object('found',false,'response',NULL::jsonb,'terminal','failed',
    'terminalErrorCode',v_pending.error_code,'action',v_pending.action,
    'actorId',v_pending.actor_id,'createdAt',v_pending.created_at,'updatedAt',v_pending.updated_at); END IF;
  RETURN jsonb_build_object('found',false,'response',NULL::jsonb);
 END IF;
 IF NOT v_internal AND NOT catalog.is_admin() THEN
  PERFORM catalog.require_inventory_mapping_request(v_row.action,v_row.payload);
 END IF;
 IF v_row.intent_hash<>p_intent THEN
  RAISE EXCEPTION 'INVENTORY_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
 IF NOT v_internal AND v_row.actor_id IS NOT NULL AND v_row.actor_id IS DISTINCT FROM v_actor THEN
  RAISE EXCEPTION 'INVENTORY_FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('found',true,'response',v_row.response,'action',v_row.action,
  'runId',v_row.run_id,'actorId',v_row.actor_id,'createdAt',v_row.created_at);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_mapping_queue(p_search text,p_limit integer,p_offset integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_aid uuid; v_run uuid; v_run_at timestamptz; v_search text; v_limit integer; v_offset integer;
 v_items jsonb:='[]'::jsonb; v_total integer:=0; v_rec record;
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm();
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RETURN jsonb_build_object('items','[]'::jsonb,'total',0,'limit',0,'offset',0); END IF;
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 v_limit:=greatest(1,least(coalesce(p_limit,20),100));
 v_offset:=greatest(0,coalesce(p_offset,0));
 SELECT r.id,r.created_at INTO v_run,v_run_at FROM catalog.inventory_sync_run r
 WHERE r.account_id=v_aid
  AND EXISTS(SELECT 1 FROM catalog.inventory_run_row rr WHERE rr.run_id=r.id)
 ORDER BY r.created_at DESC, r.id DESC LIMIT 1;
 -- Queue = evidence candidates (all statuses, so the UI can distinguish pending/confirmed/
 -- dismissed) UNION pending (warehouse, sku) pairs from the latest run that has rows. A run is
 -- optional: on a fresh instance with only the 430 seeded candidates the queue is already usable.
 FOR v_rec IN
  WITH cand AS (
    SELECT c.id AS candidate_id,c.warehouse_id,c.external_sku,c.created_at AS cand_at,
     c.status AS cand_status,c.evidence AS cand_evidence
    FROM catalog.inventory_mapping_candidate c
    WHERE c.account_id=v_aid
   ), runpairs AS (
    SELECT w.id AS warehouse_id,rr.external_sku,count(*)::integer AS occurrences
    FROM catalog.inventory_run_row rr
    JOIN catalog.inventory_warehouse w
      ON w.account_id=v_aid AND w.external_warehouse_id=rr.warehouse_external_id
    WHERE v_run IS NOT NULL AND rr.run_id=v_run AND rr.parse_status='ok'
     AND rr.external_sku IS NOT NULL
    GROUP BY w.id,rr.external_sku
   ), src AS (
    SELECT c.warehouse_id,c.external_sku,c.candidate_id,c.cand_at,c.cand_status,
     c.cand_evidence,0 AS occurrences
    FROM cand c
    UNION ALL
    SELECT r.warehouse_id,r.external_sku,NULL::uuid,NULL::timestamptz,NULL::text,
     NULL::jsonb,r.occurrences
    FROM runpairs r
   ), merged AS (
    SELECT warehouse_id,external_sku,
     max(candidate_id::text)::uuid AS candidate_id,
     max(cand_at) AS cand_at,
     max(cand_status) AS cand_status,
     max(cand_evidence::text)::jsonb AS cand_evidence,
     sum(occurrences)::integer AS occurrences
    FROM src GROUP BY warehouse_id,external_sku
   ), filtered AS (
    SELECT m.* FROM merged m
    WHERE (catalog.is_admin() OR m.warehouse_id=ANY(catalog.access_member_warehouse_ids()))
     AND NOT EXISTS(SELECT 1 FROM catalog.inventory_sku_mapping sm
     WHERE sm.account_id=v_aid AND sm.warehouse_id IS NOT DISTINCT FROM m.warehouse_id
      AND sm.external_sku=m.external_sku AND sm.status='confirmed')
   ), enriched AS (
    SELECT f.warehouse_id,f.external_sku,f.candidate_id,f.cand_status,f.cand_evidence,
     f.occurrences,
     (SELECT w.external_warehouse_id FROM catalog.inventory_warehouse w WHERE w.id=f.warehouse_id) AS wh_ext,
     (SELECT w.external_name FROM catalog.inventory_warehouse w WHERE w.id=f.warehouse_id) AS wh_name,
     (SELECT w.market FROM catalog.inventory_warehouse w WHERE w.id=f.warehouse_id) AS wh_market,
     catalog.inventory_suggestion_for(v_aid,f.warehouse_id,f.external_sku) AS suggestion,
     CASE WHEN f.occurrences>0 THEN v_run_at ELSE NULL END AS latest_run_at,
     cm.id AS cm_id,cm.status AS cm_status,cm.version AS cm_version,
     cm.item_id AS cm_item_id,cm.unit AS cm_unit,cm.evidence AS cm_evidence,cm.note AS cm_note,
     (coalesce((cm.evidence->>'verification')='true',false)
      OR coalesce((f.cand_evidence->>'verification')='true',false)) AS verification,
     (coalesce((cm.evidence->>'unitConfirmed')='false',false)
      OR coalesce((f.cand_evidence->>'unitConfirmed')='false',false)) AS unit_unconfirmed
    FROM filtered f
    LEFT JOIN LATERAL (
     SELECT m.id,m.status,m.version,m.item_id,m.unit,m.evidence,m.note
     FROM catalog.inventory_sku_mapping m
     WHERE m.account_id=v_aid AND m.warehouse_id IS NOT DISTINCT FROM f.warehouse_id
      AND m.external_sku=f.external_sku
     ORDER BY m.version DESC,m.created_at DESC LIMIT 1) cm ON true
   )
   SELECT * FROM enriched e
  WHERE v_search IS NULL
   OR e.external_sku ILIKE '%'||v_search||'%'
   OR coalesce(e.wh_ext,'') ILIKE '%'||v_search||'%'
   OR coalesce(e.wh_name,'') ILIKE '%'||v_search||'%'
   OR coalesce(e.suggestion->>'iceCode','') ILIKE '%'||v_search||'%'
   OR coalesce(e.suggestion->>'nameCn','') ILIKE '%'||v_search||'%'
  ORDER BY e.wh_ext NULLS LAST,e.external_sku
 LOOP
  v_total:=v_total+1;
  IF v_total>v_offset AND v_total<=v_offset+v_limit THEN
   v_items:=v_items||jsonb_build_array(jsonb_build_object(
    'candidateId',v_rec.candidate_id,
    'externalSku',v_rec.external_sku,
    'warehouseId',v_rec.warehouse_id,
    'warehouseExternalId',v_rec.wh_ext,
    'warehouseName',v_rec.wh_name,
    'market',v_rec.wh_market,
    'occurrences',v_rec.occurrences,
    'latestRunAt',v_rec.latest_run_at,
    'latestWarehouseRunAt',v_rec.latest_run_at,
    'suggestion',v_rec.suggestion,
    'candidateStatus',v_rec.cand_status,
    'mappingStatus',v_rec.cm_status,
    'currentMapping',CASE WHEN v_rec.cm_id IS NULL THEN NULL ELSE jsonb_build_object(
      'id',v_rec.cm_id,'status',v_rec.cm_status,'version',v_rec.cm_version,
      'itemId',v_rec.cm_item_id,'unit',v_rec.cm_unit) END,
    'verification',v_rec.verification,
    'unitUnconfirmed',v_rec.unit_unconfirmed,
    'reason',CASE WHEN v_rec.verification
      THEN coalesce(v_rec.cm_note,v_rec.cand_evidence->>'label','修复验证数据，业务包装单位待确认')
      ELSE NULL END));
  END IF;
 END LOOP;
 RETURN jsonb_build_object('items',v_items,'total',v_total,'limit',v_limit,'offset',v_offset);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_binding_rows(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_aid uuid; v_scope_json jsonb; v_scope uuid[]:='{}'::uuid[];
 v_warehouses jsonb; v_bindings jsonb;
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm();
 IF p_item IS NULL THEN RAISE EXCEPTION 'INVENTORY_INVALID_INPUT:itemId' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=p_item) THEN
  RAISE EXCEPTION 'INVENTORY_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN
  RETURN jsonb_build_object('item',catalog.inventory_item_identity(p_item),
   'warehouses','[]'::jsonb,'bindings','[]'::jsonb); END IF;
 v_scope_json:=catalog.inventory_scope_payload(v_aid);
 v_scope:=ARRAY(SELECT w.id FROM catalog.inventory_warehouse w
   WHERE w.account_id=v_aid
    AND w.id=ANY(ARRAY(SELECT (x)::uuid FROM jsonb_array_elements_text(
      coalesce(v_scope_json->'warehouseIds','[]'::jsonb)) x))
    AND w.status='confirmed'
   ORDER BY w.external_warehouse_id);
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'warehouseId',w.id,'externalId',w.external_warehouse_id,'name',w.external_name,
   'market',w.market,'lastSuccessAt',rs.last_success_at,'lastBatchId',rs.last_batch_id,
   'failed',coalesce(rs.failed,false),'stale',coalesce(rs.stale,false))
   ORDER BY w.external_warehouse_id),'[]'::jsonb)
 INTO v_warehouses
 FROM catalog.inventory_warehouse w
 LEFT JOIN catalog.inventory_warehouse_read_state(v_aid,v_scope) rs ON rs.warehouse_id=w.id
 WHERE w.account_id=v_aid AND w.id=ANY(v_scope);

 -- 每个 (仓,SKU) 只取最新版本（不限状态），页面按状态决定是否可“更换绑定”。
 -- 事实来源（R4）：当前 confirmed 对应显示本仓最后完整成功批次的最新来源行（待采用语义）；
 -- 已停用/历史映射行显示该映射最后实际被采用的那条批次行（原数量/原观测时间），
 -- 不能按同仓同 SKU 套用新归属的最新批次，否则旧归属会串用新数量/新时间。
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'warehouseId',m.warehouse_id,
   'warehouseExternalId',w.external_warehouse_id,
   'warehouseName',w.external_name,
   'market',w.market,
   'externalSku',m.external_sku,
   'sourceName',nullif(btrim(coalesce(rr.product_name,'')),''),
   'gtin',br.gtin,
   'unit',m.unit,
   'mappingId',m.id,
   'mappingVersion',m.version,
   'mappingStatus',m.status,
   'onHand',CASE WHEN m.status='confirmed' THEN br.on_hand ELSE af.on_hand END,
   'observedAt',CASE WHEN m.status='confirmed'
     THEN coalesce(br.observation_at,b.observation_at)
     ELSE af.observed_at END,
   -- 与 022 权威口径一致：只有“本批采用时使用的对应版本”仍 confirmed 才算 adopted；
   -- 换绑后旧批次采用的是旧映射（已 disabled），显示为 inactive（保留原数量/原时间），
   -- 不能把旧批次数量改名成新商品或提前显示“已计入”。
   'adoption',CASE
     WHEN m.status='confirmed'
       AND af.batch_id IS NOT NULL AND af.batch_id=st.last_batch_id THEN 'adopted'
     WHEN m.status='confirmed' THEN 'pending_adoption'
     ELSE 'inactive' END)
   ORDER BY w.external_warehouse_id, m.external_sku),'[]'::jsonb)
 INTO v_bindings
 FROM (
   SELECT DISTINCT ON (mm.warehouse_id,mm.external_sku) mm.*
   FROM catalog.inventory_sku_mapping mm
   WHERE mm.account_id=v_aid AND mm.item_id=p_item AND mm.warehouse_id IS NOT NULL
    AND (catalog.is_admin() OR mm.warehouse_id=ANY(v_scope))
   ORDER BY mm.warehouse_id, mm.external_sku, mm.version DESC, mm.created_at DESC
 ) m
 JOIN catalog.inventory_warehouse w ON w.id=m.warehouse_id AND w.account_id=v_aid
 LEFT JOIN catalog.inventory_warehouse_read_state(v_aid,v_scope) st ON st.warehouse_id=m.warehouse_id
 LEFT JOIN catalog.inventory_batch b ON b.id=st.last_batch_id
 LEFT JOIN catalog.inventory_batch_row br ON br.batch_id=b.id AND br.external_sku=m.external_sku
 -- 该映射最后实际被采用的批次行（跨批次取最新；历史事实只读，不回写旧批次）。
 LEFT JOIN LATERAL (
   SELECT br2.batch_id,br2.on_hand,coalesce(br2.observation_at,b2.observation_at) AS observed_at
   FROM catalog.inventory_batch_row br2
   JOIN catalog.inventory_batch b2 ON b2.id=br2.batch_id
   WHERE br2.mapping_id=m.id AND br2.status='adopted'
   ORDER BY b2.observation_at DESC,b2.published_at DESC,b2.id DESC
   LIMIT 1
 ) af ON true
 LEFT JOIN catalog.inventory_run_row rr ON rr.run_id=b.run_id AND rr.excel_row=br.excel_row;
 RETURN jsonb_build_object('item',catalog.inventory_item_identity(p_item),
  'warehouses',coalesce(v_warehouses,'[]'::jsonb),'bindings',coalesce(v_bindings,'[]'::jsonb));
END $$;

CREATE OR REPLACE FUNCTION catalog.search_inventory_source_items(p_warehouse uuid,
 p_search text,p_limit integer DEFAULT 20) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_aid uuid; v_scope uuid[]:='{}'::uuid[]; v_wh catalog.inventory_warehouse;
 v_rs record; v_batch uuid; v_search text; v_limit integer; v_rows jsonb;
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm(p_warehouse);
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL OR p_warehouse IS NULL THEN
  RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023'; END IF;
 v_scope:=ARRAY(SELECT w.id FROM catalog.inventory_warehouse w
   WHERE w.account_id=v_aid AND w.status='confirmed');
 IF NOT(p_warehouse=ANY(v_scope)) THEN
  RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_wh FROM catalog.inventory_warehouse w WHERE w.id=p_warehouse;
 SELECT * INTO v_rs FROM catalog.inventory_warehouse_read_state(v_aid,v_scope) s
  WHERE s.warehouse_id=p_warehouse;
 v_batch:=v_rs.last_batch_id;
 -- 没有完整成功批次：返回空集（页面显示“该仓暂无完整来源批次”），不伪造来源。
 IF v_batch IS NULL THEN RETURN '[]'::jsonb; END IF;
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 v_limit:=greatest(1,least(coalesce(p_limit,20),50));
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'externalSku',x.external_sku,'sourceName',x.source_name,'onHand',x.on_hand,'unit',x.unit,
   'gtin',x.gtin,'excelRow',x.excel_row,'observedAt',x.observation_at,
   'mappingId',x.mapping_id,'mappingVersion',x.mapping_version,'mappingStatus',x.mapping_status,
   'boundItemId',x.bound_item_id,'boundIceCode',x.bound_ice_code,'boundNameCn',x.bound_name_cn)
   ORDER BY x.external_sku),'[]'::jsonb)
 INTO v_rows
 FROM (
  SELECT br.external_sku,
   nullif(btrim(coalesce(rr.product_name,'')),'') AS source_name,
   br.on_hand,br.unit,br.gtin,br.excel_row,b.observation_at,
   m.id AS mapping_id,m.version AS mapping_version,m.status AS mapping_status,
   bi.id AS bound_item_id,
   (SELECT c.ice_code FROM catalog.catalog_item_code c WHERE c.item_id=bi.id) AS bound_ice_code,
   (SELECT r.name_cn FROM catalog.item_current ic
     JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
     WHERE ic.item_id=bi.id) AS bound_name_cn
  FROM catalog.inventory_batch_row br
  JOIN catalog.inventory_batch b ON b.id=br.batch_id
  LEFT JOIN catalog.inventory_run_row rr ON rr.run_id=b.run_id AND rr.excel_row=br.excel_row
  LEFT JOIN LATERAL (
    SELECT mm.* FROM catalog.inventory_sku_mapping mm
    WHERE mm.account_id=v_aid AND mm.warehouse_id=p_warehouse AND mm.external_sku=br.external_sku
    ORDER BY mm.version DESC, mm.created_at DESC LIMIT 1
  ) m ON true
  LEFT JOIN catalog.catalog_item bi ON bi.id=m.item_id
  WHERE br.batch_id=v_batch
   AND (v_search IS NULL
     OR br.external_sku ILIKE '%'||v_search||'%'
     OR coalesce(rr.product_name,'') ILIKE '%'||v_search||'%'
     OR coalesce(br.gtin,'') ILIKE '%'||v_search||'%'
     OR coalesce((SELECT c.ice_code FROM catalog.catalog_item_code c WHERE c.item_id=bi.id),'')
        ILIKE '%'||v_search||'%'
     OR coalesce((SELECT r2.name_cn FROM catalog.item_current ic2
        JOIN catalog.item_revision r2 ON r2.item_id=ic2.item_id AND r2.revision=ic2.revision
        WHERE ic2.item_id=bi.id),'') ILIKE '%'||v_search||'%')
  ORDER BY br.external_sku LIMIT v_limit
 ) x;
 RETURN coalesce(v_rows,'[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_source_binding(p_warehouse uuid,
 p_external_sku text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_aid uuid; v_scope uuid[]:='{}'::uuid[]; v_wh catalog.inventory_warehouse;
 v_rs record; v_sku text; v_map catalog.inventory_sku_mapping; v_row record;
 v_item_ident jsonb; v_adoption text;
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm(p_warehouse);
 v_sku:=nullif(btrim(coalesce(p_external_sku,'')),'');
 IF v_sku IS NULL THEN RAISE EXCEPTION 'INVENTORY_INVALID_INPUT:externalSku' USING ERRCODE='22023'; END IF;
 v_aid:=catalog.inventory_bound_account_id();
 IF v_aid IS NULL THEN RETURN NULL; END IF;
 v_scope:=ARRAY(SELECT w.id FROM catalog.inventory_warehouse w
   WHERE w.account_id=v_aid AND w.status='confirmed');
 IF p_warehouse IS NULL OR NOT(p_warehouse=ANY(v_scope)) THEN
  RAISE EXCEPTION 'INVENTORY_WAREHOUSE_UNKNOWN' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_wh FROM catalog.inventory_warehouse w WHERE w.id=p_warehouse;
 SELECT * INTO v_rs FROM catalog.inventory_warehouse_read_state(v_aid,v_scope) s
  WHERE s.warehouse_id=p_warehouse;
 SELECT br.on_hand,br.unit,br.gtin,br.excel_row,b.observation_at,
  br.status AS row_status,br.mapping_id AS row_mapping_id
 INTO v_row
 FROM catalog.inventory_batch_row br
 JOIN catalog.inventory_batch b ON b.id=br.batch_id
 WHERE br.batch_id=v_rs.last_batch_id AND br.external_sku=v_sku;
 SELECT * INTO v_map FROM catalog.inventory_sku_mapping m
 WHERE m.account_id=v_aid AND m.warehouse_id=p_warehouse AND m.external_sku=v_sku
 ORDER BY m.version DESC, m.created_at DESC LIMIT 1;
 IF v_map.id IS NOT NULL THEN v_item_ident:=catalog.inventory_item_identity(v_map.item_id); END IF;
 -- 采用状态按本仓最后完整批次的真实事实判断（不能对已采用行固定写“待采用”）：
 -- 本批采用的就是该映射且仍 confirmed → adopted；否则 confirmed 等待下一批 → pending_adoption；
 -- 映射已停用/重核（历史行）→ inactive，仍保留该行本批来源数量/时间。
 IF v_map.id IS NULL THEN v_adoption:=NULL;
 ELSIF v_map.status='confirmed' AND v_row.row_status='adopted' AND v_row.row_mapping_id=v_map.id
  THEN v_adoption:='adopted';
 ELSIF v_map.status='confirmed' THEN v_adoption:='pending_adoption';
 ELSE v_adoption:='inactive'; END IF;
 RETURN jsonb_build_object(
  'warehouseId',v_wh.id,'warehouseExternalId',v_wh.external_warehouse_id,
  'warehouseName',v_wh.external_name,'market',v_wh.market,
  'externalSku',v_sku,
  'unit',coalesce(v_map.unit,v_row.unit),
  'onHand',v_row.on_hand,
  'gtin',coalesce(v_row.gtin,NULL),
  'observedAt',v_row.observation_at,
  'adoption',v_adoption,
  'mapping',CASE WHEN v_map.id IS NULL THEN NULL ELSE jsonb_build_object(
    'mappingId',v_map.id,'version',v_map.version,'status',v_map.status,
    'itemId',v_map.item_id,'iceCode',v_item_ident->'iceCode','nameCn',v_item_ident->'nameCn') END);
END $$;

CREATE OR REPLACE FUNCTION catalog.search_inventory_items_v2(p_search text,p_limit integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_search text; v_limit integer; v_items jsonb;
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm();
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 v_limit:=greatest(1,least(coalesce(p_limit,20),50));
 SELECT coalesce(jsonb_agg(jsonb_build_object('itemId',t.item_id,'iceCode',t.ice_code,
   'nameCn',t.name_cn,'gtin',t.gtin,'specification',t.specification,'unit',t.unit)
   ORDER BY t.ice_code NULLS LAST, t.item_id),'[]'::jsonb)
 INTO v_items FROM (
  SELECT i.id AS item_id,
   (SELECT c.ice_code FROM catalog.catalog_item_code c WHERE c.item_id=i.id) AS ice_code,
   (SELECT r.name_cn FROM catalog.item_current ic JOIN catalog.item_revision r
     ON r.item_id=ic.item_id AND r.revision=ic.revision WHERE ic.item_id=i.id) AS name_cn,
   (SELECT br.gtin FROM catalog.inventory_batch_row br JOIN catalog.inventory_batch b ON b.id=br.batch_id
     WHERE br.item_id=i.id AND br.gtin IS NOT NULL
      AND (catalog.is_admin() OR b.warehouse_id=ANY(catalog.access_member_warehouse_ids()))
     ORDER BY b.published_at DESC, b.id DESC LIMIT 1) AS gtin,
   (SELECT nullif(btrim(coalesce(r.fields->'specification'->>'raw','')),'')
     FROM catalog.item_current ic JOIN catalog.item_revision r
       ON r.item_id=ic.item_id AND r.revision=ic.revision
     WHERE ic.item_id=i.id) AS specification,
    -- 该商品已确认的默认单位：绑定时直接沿用，避免“个/件”标签冲突让用户反复填单位。
    (SELECT v.unit FROM catalog.inventory_variant v
      WHERE v.item_id=i.id AND v.variant_key='default') AS unit
  FROM catalog.catalog_item i
  WHERE v_search IS NULL
   OR EXISTS(SELECT 1 FROM catalog.catalog_item_code c
     WHERE c.item_id=i.id AND c.ice_code ILIKE '%'||v_search||'%')
   OR EXISTS(SELECT 1 FROM catalog.item_current ic JOIN catalog.item_revision r
     ON r.item_id=ic.item_id AND r.revision=ic.revision
     WHERE ic.item_id=i.id AND r.name_cn ILIKE '%'||v_search||'%')
   OR EXISTS(SELECT 1 FROM catalog.inventory_batch_row br JOIN catalog.inventory_batch b ON b.id=br.batch_id
     WHERE br.item_id=i.id AND (catalog.is_admin() OR b.warehouse_id=ANY(catalog.access_member_warehouse_ids())) AND coalesce(br.gtin,'') ILIKE '%'||v_search||'%')
   OR EXISTS(SELECT 1 FROM catalog.inventory_sku_mapping m
     WHERE m.item_id=i.id AND (catalog.is_admin() OR m.warehouse_id=ANY(catalog.access_member_warehouse_ids())) AND m.external_sku ILIKE '%'||v_search||'%')
  ORDER BY ice_code NULLS LAST, i.id LIMIT v_limit) t;
 RETURN v_items;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_inventory_pending_suggestions() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_inventory_mapping_confirm();
 RETURN jsonb_build_object('suggestions',(
  SELECT coalesce(jsonb_agg(jsonb_build_object(
   'suggestionId',s.id,'profileId',s.profile_id,'memberName',p.display_name,
   'warehouseId',s.warehouse_id,'warehouseName',w.external_name,'market',w.market,
   'externalSku',s.external_sku,'itemId',s.item_id,'iceCode',c.ice_code,'nameCn',r.name_cn,
   'unit',s.unit,'reason',s.reason,'submittedAt',s.submitted_at)
   ORDER BY s.submitted_at DESC,s.id),'[]'::jsonb)
  FROM catalog.inventory_mapping_suggestion s
  JOIN public.profiles p ON p.id=s.profile_id
  JOIN catalog.inventory_warehouse w ON w.id=s.warehouse_id
  JOIN catalog.catalog_item_code c ON c.item_id=s.item_id
  LEFT JOIN catalog.item_current ic ON ic.item_id=s.item_id
  LEFT JOIN catalog.item_revision r ON r.item_id=ic.item_id AND r.revision=ic.revision
  WHERE s.status='pending' AND (catalog.is_admin() OR s.warehouse_id=ANY(catalog.access_member_warehouse_ids()))));
END $$;

CREATE OR REPLACE FUNCTION catalog.decide_inventory_mapping_suggestion(p_request uuid,p_intent text,
 p_suggestion uuid,p_decision text,p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_s catalog.inventory_mapping_suggestion; v_wh_ext text; v_note text;
 v_result jsonb; v_applied integer; v_intent text; v_mapping_status text; v_mapping_version integer;
BEGIN
 v_actor:=catalog.require_inventory_mapping_confirm();
 IF p_request IS NULL OR p_intent IS NULL OR btrim(p_intent)='' THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_REQUEST_REQUIRED' USING ERRCODE='22023'; END IF;
 -- confirm_inventory_mapping 要求 64 位十六进制 intent；这里由建议 + 决定派生，页面无需自己算哈希。
 v_intent:=md5(p_intent||':'||p_suggestion::text)||md5(p_intent||':'||p_suggestion::text||':2');
 IF p_decision NOT IN ('approve','reject') THEN
  RAISE EXCEPTION 'INVENTORY_SUGGESTION_DECISION_INVALID' USING ERRCODE='22023'; END IF;
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 SELECT * INTO v_s FROM catalog.inventory_mapping_suggestion s WHERE s.id=p_suggestion FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'INVENTORY_SUGGESTION_NOT_FOUND' USING ERRCODE='22023'; END IF;
 PERFORM catalog.require_inventory_mapping_confirm(v_s.warehouse_id);
 IF v_s.status<>'pending' THEN RAISE EXCEPTION 'INVENTORY_SUGGESTION_ALREADY_DECIDED' USING ERRCODE='22023'; END IF;
 IF p_decision='reject' THEN
  UPDATE catalog.inventory_mapping_suggestion s SET status='rejected',reviewed_at=now(),
   reviewed_by=v_actor,review_note=v_note WHERE s.id=p_suggestion;
  PERFORM catalog.inventory_audit_write(v_actor,'inventory_mapping_suggestion_rejected',
   'inventory_suggestion:'||p_suggestion::text,
   jsonb_build_object('suggestionId',p_suggestion,'warehouseId',v_s.warehouse_id,
    'externalSku',v_s.external_sku,'itemId',v_s.item_id,'note',v_note));
  RETURN jsonb_build_object('ok',true,'status','rejected');
 END IF;
 SELECT external_warehouse_id INTO v_wh_ext FROM catalog.inventory_warehouse w WHERE w.id=v_s.warehouse_id;
 SELECT m.status,m.version INTO v_mapping_status,v_mapping_version
 FROM catalog.inventory_sku_mapping m
 WHERE m.account_id=v_s.account_id AND m.warehouse_id=v_s.warehouse_id AND m.external_sku=v_s.external_sku
 ORDER BY m.version DESC LIMIT 1;
 IF v_mapping_status='confirmed' THEN
  RETURN jsonb_build_object('ok',false,'status','pending','message','该来源 SKU 已有正式对应，请核对现有对应。');
 END IF;
 BEGIN
  v_result:=catalog.confirm_inventory_mapping(p_request,v_intent,jsonb_build_array(jsonb_build_object(
   'externalSku',v_s.external_sku,'warehouseExternalId',v_wh_ext,'itemId',v_s.item_id,
   'unit',v_s.unit,'reason','管理员确认成员建议：'||v_s.reason,'variantKey','default',
   'expectedVersion',v_mapping_version)));
  v_applied:=coalesce((v_result->>'applied')::integer,0);
  IF v_applied<>1 THEN
   RAISE EXCEPTION 'INVENTORY_SUGGESTION_MAPPING_NOT_APPLIED' USING ERRCODE='22023'; END IF;
 EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_note=MESSAGE_TEXT;
  RETURN jsonb_build_object('ok',false,'status','pending','message',v_note);
 END;
 UPDATE catalog.inventory_mapping_suggestion s SET status='approved',reviewed_at=now(),
  reviewed_by=v_actor,review_note=v_note WHERE s.id=p_suggestion;
 PERFORM catalog.inventory_audit_write(v_actor,'inventory_mapping_suggestion_approved',
  'inventory_suggestion:'||p_suggestion::text,
  jsonb_build_object('suggestionId',p_suggestion,'warehouseId',v_s.warehouse_id,
   'externalSku',v_s.external_sku,'itemId',v_s.item_id,'note',v_note,'mappingResult',v_result));
 RETURN jsonb_build_object('ok',true,'status','approved');
END $$;


CREATE OR REPLACE FUNCTION catalog.require_shipment_edit(p_shipment_id uuid DEFAULT NULL) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_permission('shipment.edit');
BEGIN
 PERFORM catalog.require_permission('shipment.view');
 IF NOT catalog.is_admin() AND p_shipment_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM catalog.shipment s WHERE s.id=p_shipment_id AND s.market=ANY(catalog.access_member_markets())
 ) THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 RETURN actor;
END $$;

CREATE OR REPLACE FUNCTION catalog.shipment_mapping_apply_core(p_source_key text,p_actor uuid)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_item catalog.shipment_item; v_shipment catalog.shipment;
 v_product uuid; v_fields jsonb; v_new_revision integer;
 v_adopted integer:=0; v_items jsonb:='[]'::jsonb; v_latest uuid;
BEGIN
 v_latest:=catalog.shipment_latest_success_snapshot_id(p_source_key);
 IF v_latest IS NULL THEN
  RETURN jsonb_build_object('adopted',0,'items','[]'::jsonb); END IF;
 FOR v_item IN
  SELECT i.* FROM catalog.shipment_item i
  JOIN catalog.shipment s ON s.id=i.shipment_id
  WHERE i.source_key=p_source_key AND i.last_seen_snapshot_id=v_latest
    AND s.market IS NOT NULL
    AND (catalog.access_profile_id() IS NULL OR catalog.is_admin() OR s.market=ANY(catalog.access_member_markets()))
    AND (
      (i.product_id IS NULL AND i.association_method IS NULL)
      OR (i.product_id IS NOT NULL AND i.association_method='normalized_name_exact'
        AND catalog.shipment_mapping_lookup(i.source_key,i.product_name_norm,s.market)
          IS DISTINCT FROM i.product_id)
    )
  ORDER BY i.shipment_id,i.sort_index,i.id
  FOR UPDATE OF i
 LOOP
  SELECT * INTO v_shipment FROM catalog.shipment s WHERE s.id=v_item.shipment_id;
  v_product:=catalog.shipment_mapping_lookup(v_item.source_key,v_item.product_name_norm,
   v_shipment.market);
  CONTINUE WHEN v_product IS NULL;
  v_new_revision:=v_item.revision+1;
  UPDATE catalog.shipment_item SET product_id=v_product,association_status='auto',
   association_method='confirmed_mapping',associated_by=p_actor,associated_at=now(),
   revision=v_new_revision,updated_at=now()
  WHERE id=v_item.id;
  v_fields:=jsonb_build_object(
   'product_name_raw',v_item.product_name_raw,'product_name_norm',v_item.product_name_norm,
   'shipped_quantity',v_item.shipped_quantity,'received_quantity',v_item.received_quantity,
   'receipt_basis',v_item.receipt_basis,'source_note',v_item.source_note,
   'unit_text',v_item.unit_text,'source_sku',v_item.source_sku,
   'product_id',v_product,'association_status','auto',
   'association_method','confirmed_mapping');
  INSERT INTO catalog.shipment_item_revision(shipment_item_id,revision,snapshot_id,fields,
   recorded_at,recorded_by)
  VALUES(v_item.id,v_new_revision,v_item.last_seen_snapshot_id,v_fields,now(),p_actor);
  INSERT INTO catalog.shipment_item_association_revision(item_id,revision,product_id,
   previous_product_id,method,actor_id,reason,recorded_at)
  VALUES(v_item.id,v_new_revision,v_product,v_item.product_id,'auto',
   p_actor,'已确认对应（confirmed_mapping）',now());
  v_adopted:=v_adopted+1;
  v_items:=v_items||jsonb_build_array(jsonb_build_object('itemId',v_item.id,
   'previousProductId',v_item.product_id,'productId',v_product));
 END LOOP;
 RETURN jsonb_build_object('adopted',v_adopted,'items',v_items);
END $$;

CREATE OR REPLACE FUNCTION catalog.save_domestic_shipment_details(p_shipment_id uuid,p_data jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_shipment_edit(p_shipment_id);
BEGIN
 UPDATE catalog.scm_dispatch_order SET
  purchase_inbound_no=p_data->>'purchaseOrder',logistics_no=p_data->>'waybills',updated_at=now()
 WHERE stage='archived' AND synced_shipment_id=p_shipment_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 UPDATE catalog.shipment SET purchase_order=nullif(p_data->>'purchaseOrder',''),
  waybills_text=nullif(p_data->>'waybills',''),vessel=nullif(p_data->>'vessel',''),
  transport_text=nullif(p_data->>'transport',''),arrival_text=nullif(p_data->>'arrival','')
 WHERE id=p_shipment_id AND source_key='domestic_dispatch';
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 PERFORM catalog.inventory_audit_write(actor,'shipment_details_updated','shipment:'||p_shipment_id,
  jsonb_build_object('shipmentId',p_shipment_id));
END $$;

CREATE OR REPLACE FUNCTION catalog.update_shipment_item_association(p_item_id uuid,
 p_product_id uuid,p_expected_revision integer,p_reason text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid;
BEGIN
 v_actor:=catalog.require_shipment_edit(coalesce((SELECT shipment_id FROM catalog.shipment_item WHERE id=p_item_id),'00000000-0000-0000-0000-000000000000'::uuid));
 RETURN catalog.update_shipment_item_association_core(p_item_id,p_product_id,
  p_expected_revision,p_reason,v_actor);
END $$;

CREATE OR REPLACE FUNCTION catalog.save_shipment_item_association_with_mapping(p_item_id uuid,
 p_product_id uuid,p_expected_revision integer,p_reason text,p_remember boolean)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_item catalog.shipment_item; v_market text;
 v_result jsonb; v_mapping_saved boolean:=false; v_applied jsonb:=jsonb_build_object('adopted',0);
 v_rule_adopted integer:=0; v_basis text;
BEGIN
 v_actor:=catalog.require_shipment_edit(coalesce((SELECT shipment_id FROM catalog.shipment_item WHERE id=p_item_id),'00000000-0000-0000-0000-000000000000'::uuid));
 v_result:=catalog.update_shipment_item_association_core(p_item_id,p_product_id,
  p_expected_revision,p_reason,v_actor);
 IF p_remember IS NOT TRUE OR v_result->>'ok'<>'true' OR p_product_id IS NULL THEN
  RETURN v_result||jsonb_build_object('mappingSaved',false,'adoptedCount',0,'ruleAdoptedCount',0); END IF;
 SELECT * INTO v_item FROM catalog.shipment_item i WHERE i.id=p_item_id;
 SELECT s.market INTO v_market FROM catalog.shipment s WHERE s.id=v_item.shipment_id;
 IF v_market IS NULL THEN
  RETURN v_result||jsonb_build_object('mappingSaved',false,'adoptedCount',0,'ruleAdoptedCount',0,
   'mappingNote','市场未提供，未保存通用对应'); END IF;
 v_basis:=left(coalesce(nullif(btrim(coalesce(p_reason,'')),''),
  '人工确认：同来源、同品名、同市场沿用'),500);
 PERFORM catalog.shipment_mapping_upsert(v_item.source_key,v_item.product_name_norm,
  v_market,p_product_id,v_basis,v_actor);
 v_mapping_saved:=true;
 v_applied:=catalog.shipment_mapping_apply_core(v_item.source_key,v_actor);
 -- 只统计本规则（同来源 + 同规范品名 + 同市场 + 所选商品）在这次 apply 中实际改动的明细。
 SELECT count(*)::integer INTO v_rule_adopted
 FROM catalog.shipment_item i
 JOIN catalog.shipment s ON s.id=i.shipment_id
 WHERE i.id IN (
   SELECT (e->>'itemId')::uuid FROM jsonb_array_elements(v_applied->'items') e
  )
  AND i.product_name_norm=v_item.product_name_norm
  AND s.market=v_market
  AND i.product_id=p_product_id;
 RETURN v_result||jsonb_build_object('mappingSaved',v_mapping_saved,
  'adoptedCount',coalesce((v_applied->>'adopted')::integer,0),
  'ruleAdoptedCount',v_rule_adopted,
  'market',v_market);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_association_rule_preview_for_product(
 p_item_id uuid, p_product_id uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_item catalog.shipment_item; v_shipment catalog.shipment; v_latest uuid;
 v_market text; v_norm text; v_raw text;
 v_matching integer:=0; v_ticket integer:=0; v_unbound integer:=0; v_reassign integer:=0;
 v_samples jsonb:='[]'::jsonb;
BEGIN
 PERFORM catalog.require_shipment_edit(coalesce((SELECT shipment_id FROM catalog.shipment_item WHERE id=p_item_id),'00000000-0000-0000-0000-000000000000'::uuid));
 IF p_item_id IS NULL OR p_product_id IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:item/product' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_item FROM catalog.shipment_item i WHERE i.id=p_item_id;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'itemId',p_item_id,'market',NULL,'nameNorm',NULL,
   'productNameRaw',NULL,'selectedProductId',p_product_id,'matchingCount',0,'ticketCount',0,
   'sampleTickets','[]'::jsonb,'unboundCount',0,'reassignCount',0,'note','明细不存在');
 END IF;
 SELECT * INTO v_shipment FROM catalog.shipment s WHERE s.id=v_item.shipment_id;
 v_market:=v_shipment.market;
 v_norm:=v_item.product_name_norm;
 v_raw:=v_item.product_name_raw;
 IF v_market IS NULL THEN
  RETURN jsonb_build_object('ok',true,'itemId',p_item_id,'market',NULL,'nameNorm',v_norm,
   'productNameRaw',v_raw,'selectedProductId',p_product_id,'matchingCount',0,'ticketCount',0,
   'sampleTickets','[]'::jsonb,'unboundCount',0,'reassignCount',0,
   'note','市场未提供，不能保存沿用规则');
 END IF;
 v_latest:=catalog.shipment_latest_success_snapshot_id(v_item.source_key);
 IF v_latest IS NULL THEN
  RETURN jsonb_build_object('ok',true,'itemId',p_item_id,'market',v_market,'nameNorm',v_norm,
   'productNameRaw',v_raw,'selectedProductId',p_product_id,'matchingCount',0,'ticketCount',0,
   'sampleTickets','[]'::jsonb,'unboundCount',0,'reassignCount',0,
   'note','来源最近一次成功读取不存在，无法预告');
 END IF;
 -- 与 027 shipment_mapping_apply_core 相同口径，但：
 --   * 已关联到所选商品（product_id = p_product_id）的明细不改，计 0；
 --   * 「将改关联」只统计会改成所选商品的明细。
 WITH hits AS (
  SELECT i.id,i.product_id,i.association_method,s.ticket_no,
   (i.product_id IS NULL AND i.association_method IS NULL) AS is_unbound,
   (i.product_id IS NOT NULL AND i.association_method='normalized_name_exact'
     AND i.product_id IS DISTINCT FROM p_product_id) AS is_reassign
  FROM catalog.shipment_item i
  JOIN catalog.shipment s ON s.id=i.shipment_id
  WHERE i.source_key=v_item.source_key
    AND i.product_name_norm=v_norm
    AND s.market=v_market
    AND i.last_seen_snapshot_id=v_latest
    AND i.id<>p_item_id
    AND i.product_id IS DISTINCT FROM p_product_id
    AND (
      (i.product_id IS NULL AND i.association_method IS NULL)
      OR (i.product_id IS NOT NULL AND i.association_method='normalized_name_exact'
        AND i.product_id IS DISTINCT FROM p_product_id)
    )
 )
 SELECT count(*)::integer,
   count(DISTINCT h.ticket_no)::integer,
   count(*) FILTER (WHERE h.is_unbound)::integer,
   count(*) FILTER (WHERE h.is_reassign)::integer,
   (SELECT coalesce(jsonb_agg(t.ticket_no ORDER BY t.ticket_no),'[]'::jsonb)
    FROM (SELECT DISTINCT h2.ticket_no FROM hits h2 ORDER BY h2.ticket_no LIMIT 3) t)
 INTO v_matching,v_ticket,v_unbound,v_reassign,v_samples
 FROM hits h;
 RETURN jsonb_build_object('ok',true,'itemId',p_item_id,'market',v_market,'nameNorm',v_norm,
  'productNameRaw',v_raw,'selectedProductId',p_product_id,'matchingCount',v_matching,
  'ticketCount',v_ticket,'sampleTickets',v_samples,'unboundCount',v_unbound,
  'reassignCount',v_reassign,'note',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_association_rule_preview(p_item_id uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_item catalog.shipment_item; v_shipment catalog.shipment; v_latest uuid;
 v_market text; v_norm text; v_raw text;
 v_matching integer:=0; v_ticket integer:=0; v_unbound integer:=0; v_reassign integer:=0;
 v_samples jsonb:='[]'::jsonb;
BEGIN
 PERFORM catalog.require_shipment_edit(coalesce((SELECT shipment_id FROM catalog.shipment_item WHERE id=p_item_id),'00000000-0000-0000-0000-000000000000'::uuid));
 IF p_item_id IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:item' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_item FROM catalog.shipment_item i WHERE i.id=p_item_id;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'itemId',p_item_id,'market',NULL,'nameNorm',NULL,
   'productNameRaw',NULL,'matchingCount',0,'ticketCount',0,'sampleTickets','[]'::jsonb,
   'unboundCount',0,'reassignCount',0,'note','明细不存在');
 END IF;
 SELECT * INTO v_shipment FROM catalog.shipment s WHERE s.id=v_item.shipment_id;
 v_market:=v_shipment.market;
 v_norm:=v_item.product_name_norm;
 v_raw:=v_item.product_name_raw;
 IF v_market IS NULL THEN
  -- 市场未提供：027 不采用对应，也不能保存沿用规则。
  RETURN jsonb_build_object('ok',true,'itemId',p_item_id,'market',NULL,'nameNorm',v_norm,
   'productNameRaw',v_raw,'matchingCount',0,'ticketCount',0,'sampleTickets','[]'::jsonb,
   'unboundCount',0,'reassignCount',0,'note','市场未提供，不能保存沿用规则');
 END IF;
 v_latest:=catalog.shipment_latest_success_snapshot_id(v_item.source_key);
 IF v_latest IS NULL THEN
  RETURN jsonb_build_object('ok',true,'itemId',p_item_id,'market',v_market,'nameNorm',v_norm,
   'productNameRaw',v_raw,'matchingCount',0,'ticketCount',0,'sampleTickets','[]'::jsonb,
   'unboundCount',0,'reassignCount',0,'note','来源最近一次成功读取不存在，无法预告');
 END IF;
 -- 与 027 shipment_mapping_apply_core 相同的命中集合（只读，不加行锁）。
 WITH hits AS (
  SELECT i.id,i.product_id,i.association_method,s.ticket_no,
   (i.product_id IS NULL AND i.association_method IS NULL) AS is_unbound,
   (i.product_id IS NOT NULL AND i.association_method='normalized_name_exact'
     AND catalog.shipment_mapping_lookup(i.source_key,i.product_name_norm,s.market)
       IS DISTINCT FROM i.product_id) AS is_reassign
  FROM catalog.shipment_item i
  JOIN catalog.shipment s ON s.id=i.shipment_id
  WHERE i.source_key=v_item.source_key
    AND i.product_name_norm=v_norm
    AND s.market=v_market
    AND i.last_seen_snapshot_id=v_latest
    AND i.id<>p_item_id
    AND (
      (i.product_id IS NULL AND i.association_method IS NULL)
      OR (i.product_id IS NOT NULL AND i.association_method='normalized_name_exact'
        AND catalog.shipment_mapping_lookup(i.source_key,i.product_name_norm,s.market)
          IS DISTINCT FROM i.product_id)
    )
 )
 SELECT count(*)::integer,
   count(DISTINCT h.ticket_no)::integer,
   count(*) FILTER (WHERE h.is_unbound)::integer,
   count(*) FILTER (WHERE h.is_reassign)::integer,
   (SELECT coalesce(jsonb_agg(t.ticket_no ORDER BY t.ticket_no),'[]'::jsonb)
    FROM (SELECT DISTINCT h2.ticket_no FROM hits h2 ORDER BY h2.ticket_no LIMIT 3) t)
 INTO v_matching,v_ticket,v_unbound,v_reassign,v_samples
 FROM hits h;
 RETURN jsonb_build_object('ok',true,'itemId',p_item_id,'market',v_market,'nameNorm',v_norm,
  'productNameRaw',v_raw,'matchingCount',v_matching,'ticketCount',v_ticket,
  'sampleTickets',v_samples,'unboundCount',v_unbound,'reassignCount',v_reassign,'note',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.apply_shipment_item_manual_correction(p_item_id uuid,
 p_status text,p_cumulative_shelved integer,p_expected_manual_revision integer,p_actor_name text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_item catalog.shipment_item; v_shipment catalog.shipment;
 v_latest uuid; v_actor_name text; v_status text; v_cumulative integer;
 v_received integer; v_remaining integer; v_revision integer;
BEGIN
 v_actor:=catalog.require_shipment_edit(coalesce((SELECT shipment_id FROM catalog.shipment_item WHERE id=p_item_id),'00000000-0000-0000-0000-000000000000'::uuid));
 IF p_item_id IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:itemId' USING ERRCODE='22023'; END IF;
 v_actor_name:=nullif(left(btrim(coalesce(p_actor_name,'')),200),'');
 IF v_actor_name IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:actorName' USING ERRCODE='22023'; END IF;
 v_status:=nullif(btrim(coalesce(p_status,'')),'');
 IF v_status IS NULL OR v_status NOT IN('in_transit','arrived_pending_shelving',
   'fully_shelved','partial_shelved','unknown') THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:status' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_item FROM catalog.shipment_item i WHERE i.id=p_item_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'itemId',p_item_id,'manualStatus',NULL,
   'manualShelvedQuantity',NULL,'receivedQuantity',NULL,'remainingQuantity',NULL,
   'receiptBasis','pending','manualRevision',0,'manualActorName',NULL,'manualAt',NULL,
   'reviewNeeded',false,'errorCode','SHIPMENT_ITEM_NOT_FOUND','errorMessage','货票明细不存在');
 END IF;
 SELECT * INTO v_shipment FROM catalog.shipment s WHERE s.id=v_item.shipment_id;
 v_latest:=catalog.shipment_latest_success_snapshot(v_item.source_key);
 IF v_latest IS NULL
  OR v_item.last_seen_snapshot_id IS DISTINCT FROM v_latest
  OR v_shipment.last_seen_snapshot_id IS DISTINCT FROM v_latest THEN
  RETURN jsonb_build_object('ok',false,'itemId',v_item.id,'manualStatus',v_item.manual_status,
   'manualShelvedQuantity',v_item.manual_shelved_quantity,
   'receivedQuantity',v_item.received_quantity,
   'remainingQuantity',CASE WHEN v_item.received_quantity IS NULL
     OR v_item.received_quantity>v_item.shipped_quantity THEN NULL
    ELSE v_item.shipped_quantity-v_item.received_quantity END,
   'receiptBasis',v_item.receipt_basis,'manualRevision',v_item.manual_revision,
   'manualActorName',v_item.manual_actor_name,'manualAt',v_item.manual_at,
   'reviewNeeded',v_item.manual_review_needed,
   'errorCode','SHIPMENT_ITEM_NOT_CURRENT',
   'errorMessage','该明细已不在当前来源结果里，不能修改');
 END IF;
 IF v_item.manual_revision IS DISTINCT FROM greatest(coalesce(p_expected_manual_revision,-1),0) THEN
  RETURN jsonb_build_object('ok',false,'itemId',v_item.id,'manualStatus',v_item.manual_status,
   'manualShelvedQuantity',v_item.manual_shelved_quantity,
   'receivedQuantity',v_item.received_quantity,
   'remainingQuantity',CASE WHEN v_item.received_quantity IS NULL
     OR v_item.received_quantity>v_item.shipped_quantity THEN NULL
    ELSE v_item.shipped_quantity-v_item.received_quantity END,
   'receiptBasis',v_item.receipt_basis,'manualRevision',v_item.manual_revision,
   'manualActorName',v_item.manual_actor_name,'manualAt',v_item.manual_at,
   'reviewNeeded',v_item.manual_review_needed,
   'errorCode','SHIPMENT_MANUAL_CONFLICT',
   'errorMessage','该明细的人工修正已被更新，请刷新后重试');
 END IF;
 v_cumulative:=CASE WHEN v_status='partial_shelved' THEN p_cumulative_shelved ELSE NULL END;
 IF v_status='partial_shelved' THEN
  IF v_cumulative IS NULL OR v_cumulative<0 OR v_cumulative>v_item.shipped_quantity THEN
   RETURN jsonb_build_object('ok',false,'itemId',v_item.id,'manualStatus',v_item.manual_status,
    'manualShelvedQuantity',v_item.manual_shelved_quantity,
    'receivedQuantity',v_item.received_quantity,
    'remainingQuantity',CASE WHEN v_item.received_quantity IS NULL
      OR v_item.received_quantity>v_item.shipped_quantity THEN NULL
     ELSE v_item.shipped_quantity-v_item.received_quantity END,
    'receiptBasis',v_item.receipt_basis,'manualRevision',v_item.manual_revision,
    'manualActorName',v_item.manual_actor_name,'manualAt',v_item.manual_at,
    'reviewNeeded',v_item.manual_review_needed,
    'errorCode','SHIPMENT_MANUAL_INVALID_QUANTITY',
    'errorMessage','累计已上架必须是 0 到发货量之间的整数');
  END IF;
 ELSIF p_cumulative_shelved IS NOT NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:cumulativeShelved' USING ERRCODE='22023'; END IF;
 v_received:=CASE v_status
  WHEN 'in_transit' THEN 0
  WHEN 'arrived_pending_shelving' THEN 0
  WHEN 'fully_shelved' THEN v_item.shipped_quantity
  WHEN 'partial_shelved' THEN v_cumulative
  ELSE NULL END;
 v_remaining:=CASE WHEN v_received IS NULL THEN NULL
  ELSE v_item.shipped_quantity-v_received END;
 v_revision:=v_item.manual_revision+1;
 UPDATE catalog.shipment_item SET
  received_quantity=v_received,
  receipt_basis='manual_correction',
  manual_status=v_status,
  manual_shelved_quantity=v_cumulative,
  manual_actor_id=v_actor,
  manual_actor_name=v_actor_name,
  manual_at=now(),
  manual_shipped_quantity=v_item.shipped_quantity,
  manual_revision=v_revision,
  manual_arrival_snapshot=v_shipment.arrival_text,
  manual_review_needed=false,
  manual_review_note=NULL,
  updated_at=now()
 WHERE id=v_item.id;
 INSERT INTO catalog.shipment_item_manual_revision(item_id,revision,action,manual_status,
  manual_shelved_quantity,previous_manual_status,previous_manual_shelved_quantity,
  received_quantity,remaining_quantity,actor_id,actor_name,note)
 VALUES(v_item.id,v_revision,'apply',v_status,v_cumulative,
  v_item.manual_status,v_item.manual_shelved_quantity,
  v_received,v_remaining,v_actor,v_actor_name,NULL);
 RETURN jsonb_build_object('ok',true,'itemId',v_item.id,'manualStatus',v_status,
  'manualShelvedQuantity',v_cumulative,'receivedQuantity',v_received,
  'remainingQuantity',v_remaining,'receiptBasis','manual_correction',
  'manualRevision',v_revision,'manualActorName',v_actor_name,'manualAt',now(),
  'manualShippedQuantity',v_item.shipped_quantity,'manualConflict',false,
  'reviewNeeded',false,'errorCode',NULL,'errorMessage',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.restore_shipment_item_source_judgement(p_item_id uuid,
 p_expected_manual_revision integer,p_actor_name text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_item catalog.shipment_item; v_actor_name text;
 v_received integer; v_remaining integer; v_revision integer;
BEGIN
 v_actor:=catalog.require_shipment_edit(coalesce((SELECT shipment_id FROM catalog.shipment_item WHERE id=p_item_id),'00000000-0000-0000-0000-000000000000'::uuid));
 IF p_item_id IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:itemId' USING ERRCODE='22023'; END IF;
 v_actor_name:=nullif(left(btrim(coalesce(p_actor_name,'')),200),'');
 IF v_actor_name IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:actorName' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_item FROM catalog.shipment_item i WHERE i.id=p_item_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'itemId',p_item_id,'manualStatus',NULL,
   'manualShelvedQuantity',NULL,'receivedQuantity',NULL,'remainingQuantity',NULL,
   'receiptBasis','pending','manualRevision',0,'manualActorName',NULL,'manualAt',NULL,
   'reviewNeeded',false,'errorCode','SHIPMENT_ITEM_NOT_FOUND','errorMessage','货票明细不存在');
 END IF;
 IF v_item.manual_status IS NULL THEN
  RETURN jsonb_build_object('ok',false,'itemId',v_item.id,'manualStatus',NULL,
   'manualShelvedQuantity',NULL,'receivedQuantity',v_item.received_quantity,
   'remainingQuantity',CASE WHEN v_item.received_quantity IS NULL
     OR v_item.received_quantity>v_item.shipped_quantity THEN NULL
    ELSE v_item.shipped_quantity-v_item.received_quantity END,
   'receiptBasis',v_item.receipt_basis,'manualRevision',v_item.manual_revision,
   'manualActorName',v_item.manual_actor_name,'manualAt',v_item.manual_at,
   'reviewNeeded',v_item.manual_review_needed,
   'errorCode','SHIPMENT_MANUAL_NOT_APPLIED','errorMessage','该明细没有人工修正可恢复');
 END IF;
 IF v_item.manual_revision IS DISTINCT FROM greatest(coalesce(p_expected_manual_revision,-1),0) THEN
  RETURN jsonb_build_object('ok',false,'itemId',v_item.id,'manualStatus',v_item.manual_status,
   'manualShelvedQuantity',v_item.manual_shelved_quantity,
   'receivedQuantity',v_item.received_quantity,
   'remainingQuantity',CASE WHEN v_item.received_quantity IS NULL
     OR v_item.received_quantity>v_item.shipped_quantity THEN NULL
    ELSE v_item.shipped_quantity-v_item.received_quantity END,
   'receiptBasis',v_item.receipt_basis,'manualRevision',v_item.manual_revision,
   'manualActorName',v_item.manual_actor_name,'manualAt',v_item.manual_at,
   'reviewNeeded',v_item.manual_review_needed,
   'errorCode','SHIPMENT_MANUAL_CONFLICT',
   'errorMessage','该明细的人工修正已被更新，请刷新后重试');
 END IF;
 v_received:=v_item.source_received_quantity;
 v_remaining:=CASE WHEN v_received IS NULL THEN NULL
  ELSE v_item.shipped_quantity-v_received END;
 v_revision:=v_item.manual_revision+1;
 UPDATE catalog.shipment_item SET
  received_quantity=v_received,
  receipt_basis=v_item.source_receipt_basis,
  manual_status=NULL,
  manual_shelved_quantity=NULL,
  manual_actor_id=NULL,
  manual_actor_name=NULL,
  manual_at=NULL,
  manual_shipped_quantity=NULL,
  manual_revision=v_revision,
  manual_arrival_snapshot=NULL,
  manual_review_needed=false,
  manual_review_note=NULL,
  updated_at=now()
 WHERE id=v_item.id;
 INSERT INTO catalog.shipment_item_manual_revision(item_id,revision,action,manual_status,
  manual_shelved_quantity,previous_manual_status,previous_manual_shelved_quantity,
  received_quantity,remaining_quantity,actor_id,actor_name,note)
 VALUES(v_item.id,v_revision,'restore',NULL,NULL,
  v_item.manual_status,v_item.manual_shelved_quantity,
  v_received,v_remaining,v_actor,v_actor_name,NULL);
 RETURN jsonb_build_object('ok',true,'itemId',v_item.id,'manualStatus',NULL,
  'manualShelvedQuantity',NULL,'receivedQuantity',v_received,
  'remainingQuantity',v_remaining,'receiptBasis',v_item.source_receipt_basis,
  'manualRevision',v_revision,'manualActorName',NULL,'manualAt',NULL,
  'manualShippedQuantity',NULL,'manualConflict',false,
  'reviewNeeded',false,'errorCode',NULL,'errorMessage',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.search_products_for_shipment(p_search text,p_limit integer)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_search text; v_limit integer; v_rows jsonb;
BEGIN
 PERFORM catalog.require_shipment_edit();
 v_search:=nullif(btrim(coalesce(p_search,'')),'');
 v_limit:=greatest(1,least(coalesce(p_limit,10),20));
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'itemId',x.item_id,'iceCode',x.ice_code,'nameCn',x.name_cn,
   'specification',x.specification,'identifiers',x.identifiers) ORDER BY x.ice_code NULLS LAST,x.item_id),'[]'::jsonb)
 INTO v_rows
 FROM (
  SELECT i.id AS item_id,c.ice_code,r.name_cn,r.fields->'specification'->>'raw' AS specification,
   CASE WHEN catalog.is_admin() THEN (SELECT coalesce(jsonb_agg(g.gtin),'[]'::jsonb) FROM (
     SELECT DISTINCT br.gtin FROM catalog.inventory_batch_row br
     WHERE br.item_id=i.id AND br.gtin IS NOT NULL) g) ELSE '[]'::jsonb END AS identifiers
  FROM catalog.catalog_item i JOIN catalog.item_current ic ON ic.item_id=i.id
  JOIN catalog.item_revision r ON r.item_id=i.id AND r.revision=ic.revision
  LEFT JOIN catalog.catalog_item_code c ON c.item_id=i.id
  WHERE v_search IS NULL OR strpos(lower(concat_ws(' ',c.ice_code,r.name_cn,
   r.fields->'specification'->>'raw',r.fields->'barcode'->>'raw')),lower(v_search))>0
  ORDER BY c.ice_code NULLS LAST,i.id LIMIT v_limit
 ) x;
 RETURN v_rows;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_manual_history(p_shipment_id uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_shipment_edit(p_shipment_id);
 IF p_shipment_id IS NULL THEN RETURN '[]'::jsonb; END IF;
 RETURN (
  SELECT coalesce(jsonb_agg(jsonb_build_object(
   'itemId',x.item_id,'productNameRaw',x.product_name_raw,'revision',x.revision,
   'action',x.action,'manualStatus',x.manual_status,
   'manualShelvedQuantity',x.manual_shelved_quantity,
   'previousManualStatus',x.previous_manual_status,
   'previousManualShelvedQuantity',x.previous_manual_shelved_quantity,
   'receivedQuantity',x.received_quantity,'remainingQuantity',x.remaining_quantity,
   'actorName',x.actor_name,'note',x.note,'recordedAt',x.recorded_at)
   ORDER BY x.recorded_at DESC,x.revision DESC),'[]'::jsonb)
  FROM (
   SELECT r.item_id,i.product_name_raw,r.revision,r.action,r.manual_status,
    r.manual_shelved_quantity,r.previous_manual_status,r.previous_manual_shelved_quantity,
    r.received_quantity,r.remaining_quantity,r.actor_name,r.note,r.recorded_at
   FROM catalog.shipment_item_manual_revision r
   JOIN catalog.shipment_item i ON i.id=r.item_id
   WHERE i.shipment_id=p_shipment_id
   ORDER BY r.recorded_at DESC,r.revision DESC
   LIMIT 30) x);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_duplicate_reviews() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_shipment_edit();
 RETURN (SELECT jsonb_build_object(
     'pending', coalesce(jsonb_agg(entry ORDER BY created_at, id)
       FILTER (WHERE approved_at IS NULL), '[]'::jsonb),
     'active', coalesce(jsonb_agg(entry ORDER BY approved_at DESC, id)
       FILTER (WHERE approved_at IS NOT NULL), '[]'::jsonb))
   FROM (SELECT id, created_at, approved_at, jsonb_build_object(
       'id', id, 'ticketNo', ticket_no, 'market', market, 'tickets', tickets) AS entry
     FROM catalog.shipment_duplicate_review WHERE revoked_at IS NULL AND (catalog.is_admin() OR market=ANY(catalog.access_member_markets()))) r);
END $$;

CREATE OR REPLACE FUNCTION catalog.set_shipment_duplicate_decision(p_id uuid, p_approve boolean)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid := catalog.require_shipment_edit();
BEGIN
 IF NOT catalog.is_admin() AND NOT EXISTS (
  SELECT 1 FROM catalog.shipment_duplicate_review WHERE id=p_id AND market=ANY(catalog.access_member_markets())
 ) THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF p_approve IS TRUE THEN
   UPDATE catalog.shipment_duplicate_review SET approved_by = v_actor, approved_at = now()
     WHERE id = p_id AND approved_at IS NULL;
 ELSIF p_approve IS FALSE THEN
   UPDATE catalog.shipment_duplicate_review SET revoked_by = v_actor, revoked_at = now()
     WHERE id = p_id AND approved_at IS NOT NULL AND revoked_at IS NULL;
 ELSE
   RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:duplicateDecision' USING ERRCODE='22023';
 END IF;
 RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION catalog.existing_request(p_request uuid,p_intent text,p_action text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a catalog.audit_event; v_actor uuid;
BEGIN
 v_actor:=CASE WHEN p_action IN ('assign_initial_code','append_nonprice_revision','apply_product_source_batch',
  'assign_source_code','resolve_source_issue','defer_source_field','override_source_field',
  'restore_source_field','decide_duplicate_source_row','restore_duplicate_source_decision','interpret_source_field')
  THEN catalog.require_permission('catalog.edit') ELSE catalog.require_admin() END;
 IF p_request IS NULL OR p_intent IS NULL OR p_intent !~ '^[a-f0-9]{64}$' OR p_action IS NULL THEN
  RAISE EXCEPTION 'CATALOG_INVALID_REQUEST' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request::text, 922));
 SELECT * INTO a FROM catalog.audit_event WHERE request_id=p_request;
 IF FOUND THEN
  IF a.intent_sha256<>p_intent OR a.actor_id<>v_actor OR a.action<>p_action THEN RAISE EXCEPTION 'CATALOG_REQUEST_CONFLICT' USING ERRCODE='23505'; END IF;
  RETURN a.result;
 END IF;
 RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION catalog.assign_initial_code(p_request uuid,p_intent text,p_item uuid,p_expected integer,p_code text,p_reason text,p_evidence text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid; prior jsonb; c catalog.item_current; v catalog.item_revision; result jsonb;
BEGIN
 actor:=catalog.require_permission('catalog.edit'); IF EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=p_item AND i.creation_decision_id IS NOT NULL) THEN RAISE EXCEPTION 'NEW_ITEM_SCOPED_ACTION_REQUIRED' USING ERRCODE='42501'; END IF; prior:=catalog.existing_request(p_request,p_intent,'assign_initial_code'); IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF p_item IS NULL OR p_expected IS NULL OR p_expected<=0 OR p_code IS NULL OR length(p_code)>50 OR length(btrim(p_code))=0 OR btrim(p_code)<>p_code
 OR p_code ~ '^[[:space:]]|[[:space:]]$' OR p_reason IS NULL OR length(btrim(p_reason))=0 OR length(p_reason)>1000
 OR p_evidence IS NULL OR length(btrim(p_evidence))=0 OR length(p_evidence)>500 THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO STRICT c FROM catalog.item_current WHERE item_id=p_item FOR UPDATE;
 IF c.revision<>p_expected THEN RAISE EXCEPTION 'CATALOG_REVISION_CONFLICT' USING ERRCODE='40001'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.catalog_item_code WHERE item_id=p_item) THEN RAISE EXCEPTION 'CATALOG_CODE_IMMUTABLE' USING ERRCODE='23505'; END IF;
 SELECT * INTO STRICT v FROM catalog.item_revision WHERE item_id=p_item AND revision=c.revision;
 INSERT INTO catalog.catalog_item_code(item_id,ice_code,evidence_ref,request_id) VALUES(p_item,p_code,p_evidence,p_request);
 INSERT INTO catalog.item_revision(item_id,revision,previous_revision,ice_code_snapshot,name_cn,fields,evidence_ref,reason,actor_id)
 VALUES(p_item,c.revision+1,c.revision,p_code,v.name_cn,v.fields,p_evidence,p_reason,actor);
 UPDATE catalog.item_current SET revision=c.revision+1 WHERE item_id=p_item;
 result:=jsonb_build_object('itemId',p_item,'revision',c.revision+1,'iceCode',p_code);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result) VALUES(p_request,p_intent,actor,'assign_initial_code',p_item,result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION catalog.append_nonprice_revision(p_request uuid,p_intent text,p_item uuid,p_expected integer,p_fields jsonb,p_reason text,p_evidence text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid; prior jsonb; c catalog.item_current; v catalog.item_revision; result jsonb; e record; new_name text;
BEGIN
 actor:=catalog.require_permission('catalog.edit'); IF EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=p_item AND i.creation_decision_id IS NOT NULL) THEN RAISE EXCEPTION 'NEW_ITEM_SCOPED_ACTION_REQUIRED' USING ERRCODE='42501'; END IF; prior:=catalog.existing_request(p_request,p_intent,'append_nonprice_revision'); IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF p_item IS NULL OR p_expected IS NULL OR p_expected<=0 OR p_fields IS NULL OR jsonb_typeof(p_fields)<>'object' OR p_fields='{}'::jsonb
 OR p_reason IS NULL OR length(btrim(p_reason))=0 OR length(p_reason)>1000 OR p_evidence IS NULL OR length(btrim(p_evidence))=0 OR length(p_evidence)>500
 THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 FOR e IN SELECT * FROM jsonb_each(p_fields) LOOP
  IF NOT e.key=ANY(ARRAY['nameCn','specification','factory','imageRef','barcode','packaging','cartonQuantity','englishName']) OR NOT coalesce(catalog.valid_field(e.value),false) THEN
   RAISE EXCEPTION 'CATALOG_INVALID_NONPRICE_FIELD' USING ERRCODE='22023'; END IF;
 END LOOP;
 SELECT * INTO STRICT c FROM catalog.item_current WHERE item_id=p_item FOR UPDATE;
 IF c.revision<>p_expected THEN RAISE EXCEPTION 'CATALOG_REVISION_CONFLICT' USING ERRCODE='40001'; END IF;
 SELECT * INTO STRICT v FROM catalog.item_revision WHERE item_id=p_item AND revision=c.revision;
 new_name:=CASE WHEN p_fields?'nameCn' THEN p_fields->'nameCn'->>'raw' ELSE v.name_cn END;
 IF new_name IS NULL OR length(new_name)=0 THEN RAISE EXCEPTION 'CATALOG_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
 INSERT INTO catalog.item_revision(item_id,revision,previous_revision,ice_code_snapshot,name_cn,fields,evidence_ref,reason,actor_id)
 VALUES(p_item,c.revision+1,c.revision,v.ice_code_snapshot,new_name,v.fields||p_fields,p_evidence,p_reason,actor);
 UPDATE catalog.item_current SET revision=c.revision+1 WHERE item_id=p_item;
 result:=jsonb_build_object('itemId',p_item,'revision',c.revision+1,'iceCode',v.ice_code_snapshot);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result) VALUES(p_request,p_intent,actor,'append_nonprice_revision',p_item,result);
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_amounts(p_item uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb; BEGIN PERFORM catalog.require_permission('catalog.view_cost');
 SELECT f.payload INTO result FROM catalog.item_current c JOIN catalog_private.item_financial_revision f USING(item_id,financial_revision) WHERE c.item_id=p_item;
 RETURN result; END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_price_history(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_state catalog.item_price_source_state;
BEGIN
 PERFORM catalog.require_permission('catalog.view_cost');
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

CREATE OR REPLACE FUNCTION catalog.resolve_product_source_issue(p_request uuid,p_intent text,p_issue uuid,p_resolution text,p_note text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_issue catalog.product_source_issue; v_profile_id uuid; v_result jsonb;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'resolve_source_issue');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_issue IS NULL OR p_resolution IS NULL OR p_resolution NOT IN('resolved','ignored')
  OR (p_note IS NOT NULL AND length(p_note)>1000) THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_issue FROM catalog.product_source_issue WHERE id=p_issue FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_issue.review_state<>'open' THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_OPEN' USING ERRCODE='22023'; END IF;
 SELECT b.profile_id INTO v_profile_id FROM catalog.product_source_batch b WHERE b.id=v_issue.batch_id;
 UPDATE catalog.product_source_issue SET review_state=p_resolution,resolved_at=now(),resolved_by=v_actor,resolution_note=p_note
  WHERE id=p_issue;
 v_result:=jsonb_build_object('issueId',v_issue.id,'sourceKey',v_issue.source_key,'issueKind',v_issue.issue_kind,
  'reviewState',p_resolution,'itemId',v_issue.item_id,'batchId',v_issue.batch_id);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,'resolve_source_issue',v_issue.item_id,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile_id,'resolve_source_issue',p_intent,v_issue.batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.assign_product_source_code(p_request uuid,p_intent text,p_item uuid,p_expected integer,
 p_code text,p_reason text,p_evidence text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_cur catalog.item_current; v_prev catalog.item_revision;
 v_profile_id uuid; v_batch_id uuid; v_row catalog.product_source_row; v_result jsonb; v_rev integer;
 v_closed integer:=0; v_closed_candidates integer:=0;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'assign_source_code');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_item IS NULL OR p_expected IS NULL OR p_expected<=0 OR p_code IS NULL OR length(p_code)>50
  OR length(btrim(p_code))=0 OR btrim(p_code)<>p_code
  OR p_reason IS NULL OR length(btrim(p_reason))=0 OR length(p_reason)>1000
  OR p_evidence IS NULL OR length(btrim(p_evidence))=0 OR length(p_evidence)>500 THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 IF upper(p_code) LIKE 'TEST-%' THEN
  RAISE EXCEPTION 'CATALOG_CODE_INVALID' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_cur FROM catalog.item_current WHERE item_id=p_item FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_cur.revision<>p_expected THEN RAISE EXCEPTION 'CATALOG_REVISION_CONFLICT' USING ERRCODE='40001'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.catalog_item_code c WHERE c.item_id=p_item) THEN
  RAISE EXCEPTION 'CATALOG_CODE_IMMUTABLE' USING ERRCODE='23505'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.catalog_item_code c WHERE c.ice_code=p_code) THEN
  RAISE EXCEPTION 'CATALOG_CODE_CONFLICT' USING ERRCODE='23505'; END IF;
 SELECT p.id INTO v_profile_id FROM catalog.product_source_profile p
  WHERE p.profile_key='feishu.ice-product-library.sheet1';
 IF v_profile_id IS NULL THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT:profile' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM catalog.product_source_binding b
   WHERE b.profile_id=v_profile_id AND b.ice_code=p_code AND b.item_id<>p_item) THEN
  RAISE EXCEPTION 'CATALOG_CODE_CONFLICT' USING ERRCODE='23505'; END IF;
 SELECT r.* INTO v_row
 FROM catalog.product_source_row r JOIN catalog.product_source_batch b ON b.id=r.batch_id
 WHERE b.profile_id=v_profile_id AND r.ice_code_raw=p_code AND r.is_empty=false
 ORDER BY b.captured_at DESC,b.received_at DESC,r.row_number LIMIT 1;
 IF FOUND THEN v_batch_id:=v_row.batch_id; END IF;
 SELECT * INTO v_prev FROM catalog.item_revision WHERE item_id=p_item AND revision=v_cur.revision;
 v_rev:=v_cur.revision+1;
 INSERT INTO catalog.catalog_item_code(item_id,ice_code,evidence_ref,request_id) VALUES(p_item,p_code,p_evidence,p_request);
 INSERT INTO catalog.item_revision(item_id,revision,previous_revision,ice_code_snapshot,name_cn,fields,artifact_id,evidence_ref,reason,actor_id)
 VALUES(p_item,v_rev,v_cur.revision,p_code,v_prev.name_cn,v_prev.fields,v_prev.artifact_id,p_evidence,
  '来源编号补录',v_actor);
 UPDATE catalog.item_current SET revision=v_rev WHERE item_id=p_item;
 INSERT INTO catalog.product_source_binding(profile_id,item_id,ice_code,state,created_batch_id,last_seen_batch_id)
 VALUES(v_profile_id,p_item,p_code,'active',v_batch_id,v_batch_id)
 ON CONFLICT(profile_id,item_id) DO UPDATE SET ice_code=EXCLUDED.ice_code,state='active',
  last_seen_batch_id=coalesce(EXCLUDED.last_seen_batch_id,catalog.product_source_binding.last_seen_batch_id);
 IF v_row.id IS NOT NULL AND jsonb_typeof(v_row.fields)='object' AND v_row.fields<>'{}'::jsonb THEN
  PERFORM catalog.upsert_product_source_adoptions(v_profile_id,p_item,v_batch_id,
   catalog.product_source_observations_from_fields(v_row.fields));
 END IF;
 -- item 级“货号待确认”闭环（036 行为）。
 UPDATE catalog.product_source_issue SET review_state='resolved',resolved_at=now(),
  resolved_by=v_actor,resolution_note='已人工补录正式货号 '||p_code
  WHERE item_id=p_item AND review_state='open' AND scope='item'
   AND issue_kind IN('missing_code','missing_code_candidate');
 GET DIAGNOSTICS v_closed=ROW_COUNT;
 -- 037 新增：batch 级候选关系闭环（同码缺码事项 + 该商品的 missing_code_candidate）。
 UPDATE catalog.product_source_issue i SET review_state='resolved',resolved_at=now(),
  resolved_by=v_actor,resolution_note='已人工确认候选关系并补录正式货号 '||p_code
  WHERE i.review_state='open' AND i.scope='batch'
   AND i.issue_kind IN('missing_code','missing_code_candidate')
   AND i.batch_id IN(SELECT b.id FROM catalog.product_source_batch b WHERE b.profile_id=v_profile_id)
   AND (i.source_key='code:'||p_code
    OR (i.issue_kind='missing_code_candidate' AND i.item_id=p_item));
 GET DIAGNOSTICS v_closed_candidates=ROW_COUNT;
 v_result:=jsonb_build_object('itemId',p_item,'revision',v_rev,'iceCode',p_code,
  'batchId',v_batch_id,'closedPendingIssues',v_closed,
  'closedCandidateIssues',v_closed_candidates);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,'assign_source_code',p_item,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile_id,'assign_source_code',p_intent,v_batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_product_source_field_interpretation(p_request uuid,p_intent text,
 p_item uuid,p_field text,p_rule text,p_reason text,p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_item catalog.catalog_item;
 v_profile_id uuid; v_code text; v_field text; v_rule text; v_reason text; v_note text;
 v_decision catalog.product_source_field_decision; v_batch_id uuid; v_closed integer:=0; v_result jsonb;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'interpret_source_field');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 v_field:=nullif(btrim(coalesce(p_field,'')),'');
 v_rule:=nullif(btrim(coalesce(p_rule,'')),'');
 v_reason:=nullif(btrim(coalesce(p_reason,'')),'');
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF p_item IS NULL OR v_field IS NULL OR v_rule IS NULL THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 IF NOT(v_field=ANY(catalog.product_source_field_keys())) THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_FIELD_INVALID' USING ERRCODE='22023'; END IF;
 IF NOT((v_field='unitWeight' AND v_rule='unit_weight_per_unit_fragment')
   OR (v_field='cartonWeight' AND v_rule='confirmed_source_value')) THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_FIELD_RULE_INVALID' USING ERRCODE='22023'; END IF;
 IF v_reason IS NULL OR length(v_reason)>500 OR (v_note IS NOT NULL AND length(v_note)>1000) THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_item FROM catalog.catalog_item WHERE id=p_item;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT p.id INTO v_profile_id FROM catalog.product_source_profile p
  WHERE p.profile_key='feishu.ice-product-library.sheet1';
 IF v_profile_id IS NULL THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT:profile' USING ERRCODE='22023'; END IF;
 SELECT c.ice_code INTO v_code FROM catalog.catalog_item_code c WHERE c.item_id=p_item;
 -- 同一商品+字段同时只有一个生效决定。
 SELECT * INTO v_decision FROM catalog.product_source_field_decision d
  WHERE d.profile_id=v_profile_id AND d.item_id=p_item AND d.field_key=v_field AND d.state='active'
  FOR UPDATE;
 IF FOUND THEN
  UPDATE catalog.product_source_field_decision SET state='superseded',superseded_at=now()
   WHERE id=v_decision.id;
 END IF;
 INSERT INTO catalog.product_source_field_decision(profile_id,item_id,ice_code,field_key,action,
  value_raw,rule,reason,note,state,source_issue_id,request_id,decided_by)
 VALUES(v_profile_id,p_item,v_code,v_field,'interpret',NULL,v_rule,v_reason,v_note,'active',NULL,
  p_request,v_actor)
 RETURNING * INTO v_decision;
 -- 该商品+字段的 open 字段类事项按新口径关闭（不写商品字段）。
 UPDATE catalog.product_source_issue i SET
  review_state='ignored',resolved_at=now(),resolved_by=v_actor,
  resolution_note='已登记按来源列解释口径（'||v_rule||'），后续批次按该口径读取，不再催办'
  WHERE i.item_id=p_item AND i.review_state='open'
   AND i.issue_kind IN('invalid_value','formula_error','invalid_carton_quantity','unit_unconfirmed')
   AND i.batch_id IN(SELECT b.id FROM catalog.product_source_batch b WHERE b.profile_id=v_profile_id)
   AND coalesce(i.detail->>'fieldKey',
    CASE WHEN jsonb_typeof(i.detail->'fieldKeys')='array'
      AND jsonb_array_length(i.detail->'fieldKeys')=1
     THEN i.detail->'fieldKeys'->>0 END)=v_field;
 GET DIAGNOSTICS v_closed=ROW_COUNT;
 SELECT b.id INTO v_batch_id FROM catalog.product_source_batch b
  WHERE b.profile_id=v_profile_id AND b.status IN('applied','partial')
  ORDER BY b.captured_at DESC,b.received_at DESC LIMIT 1;
 v_result:=jsonb_build_object('decisionId',v_decision.id,'itemId',p_item,'fieldKey',v_field,
  'rule',v_rule,'state','active','closedIssues',v_closed);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,'interpret_source_field',p_item,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile_id,'interpret_source_field',p_intent,v_batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_product_source_field_decision(p_request uuid,p_intent text,
 p_issue uuid,p_action text,p_value text,p_reason text,p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_issue catalog.product_source_issue; v_profile_id uuid;
 v_field text; v_code text; v_decision catalog.product_source_field_decision; v_closed integer:=0;
 v_result jsonb; v_reason text; v_note text;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,
  CASE WHEN p_action='defer' THEN 'defer_source_field' ELSE 'override_source_field' END);
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_issue IS NULL OR p_action IS NULL OR p_action NOT IN('defer','override') THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 v_reason:=nullif(btrim(coalesce(p_reason,'')),'');
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF v_reason IS NULL OR length(v_reason)>500 OR (v_note IS NOT NULL AND length(v_note)>1000) THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_issue FROM catalog.product_source_issue WHERE id=p_issue FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_issue.review_state<>'open' THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_OPEN' USING ERRCODE='22023'; END IF;
 IF v_issue.item_id IS NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_ITEM' USING ERRCODE='22023'; END IF;
 v_field:=nullif(v_issue.detail->>'fieldKey','');
 IF v_field IS NULL AND jsonb_typeof(v_issue.detail->'fieldKeys')='array'
  AND jsonb_array_length(v_issue.detail->'fieldKeys')=1 THEN
  v_field:=v_issue.detail->'fieldKeys'->>0;
 END IF;
 IF v_field IS NULL OR NOT(v_field=ANY(catalog.product_source_field_keys())) THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_FIELD_INVALID' USING ERRCODE='22023'; END IF;
 IF p_action='override' THEN
  IF p_value IS NULL OR length(btrim(p_value))=0 OR length(p_value)>200 THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_FIELD_VALUE_INVALID' USING ERRCODE='22023'; END IF;
 ELSE
  p_value:=NULL;
 END IF;
 SELECT b.profile_id INTO v_profile_id FROM catalog.product_source_batch b WHERE b.id=v_issue.batch_id;
 IF v_profile_id IS NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_PROFILE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 SELECT c.ice_code INTO v_code FROM catalog.catalog_item_code c WHERE c.item_id=v_issue.item_id;
 -- 一个商品+字段同时只有一个生效决定。
 SELECT * INTO v_decision FROM catalog.product_source_field_decision d
  WHERE d.profile_id=v_profile_id AND d.item_id=v_issue.item_id AND d.field_key=v_field
   AND d.state='active' FOR UPDATE;
 IF FOUND THEN
  UPDATE catalog.product_source_field_decision SET state='superseded',superseded_at=now()
   WHERE id=v_decision.id;
 END IF;
 INSERT INTO catalog.product_source_field_decision(profile_id,item_id,ice_code,field_key,action,
  value_raw,reason,note,state,source_issue_id,request_id,decided_by)
 VALUES(v_profile_id,v_issue.item_id,v_code,v_field,p_action,
  CASE WHEN p_action='override' THEN btrim(p_value) ELSE NULL END,
  v_reason,v_note,'active',v_issue.id,p_request,v_actor)
 RETURNING * INTO v_decision;
 UPDATE catalog.product_source_issue i SET
  review_state=CASE WHEN p_action='defer' THEN 'ignored' ELSE 'resolved' END,
  resolved_at=now(),resolved_by=v_actor,
  resolution_note=CASE WHEN p_action='defer'
   THEN '已登记暂不处理该字段，后续批次不再催办'
   ELSE '已登记人工口径并关闭本条事项' END
  WHERE i.item_id=v_issue.item_id AND i.review_state='open'
   AND i.issue_kind IN('invalid_value','formula_error','invalid_carton_quantity','unit_unconfirmed')
   AND i.batch_id IN(SELECT b.id FROM catalog.product_source_batch b WHERE b.profile_id=v_profile_id)
   AND coalesce(i.detail->>'fieldKey',
    CASE WHEN jsonb_typeof(i.detail->'fieldKeys')='array'
      AND jsonb_array_length(i.detail->'fieldKeys')=1
     THEN i.detail->'fieldKeys'->>0 END)=v_field;
 GET DIAGNOSTICS v_closed=ROW_COUNT;
 v_result:=jsonb_build_object('decisionId',v_decision.id,'action',v_decision.action,
  'itemId',v_decision.item_id,'fieldKey',v_decision.field_key,'valueRaw',v_decision.value_raw,
  'state','active','closedIssues',v_closed);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,
  CASE WHEN p_action='defer' THEN 'defer_source_field' ELSE 'override_source_field' END,
  v_issue.item_id,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile_id,
  CASE WHEN p_action='defer' THEN 'defer_source_field' ELSE 'override_source_field' END,
  p_intent,v_issue.batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.revoke_product_source_field_decision(p_request uuid,p_intent text,
 p_decision uuid,p_note text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_decision catalog.product_source_field_decision;
 v_profile_id uuid; v_batch_id uuid; v_result jsonb; v_note text;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'restore_source_field');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_decision IS NULL THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF v_note IS NOT NULL AND length(v_note)>1000 THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_decision FROM catalog.product_source_field_decision WHERE id=p_decision FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_DECISION_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_decision.state<>'active' THEN RAISE EXCEPTION 'CATALOG_SOURCE_DECISION_NOT_ACTIVE' USING ERRCODE='22023'; END IF;
 UPDATE catalog.product_source_field_decision SET state='revoked',revoked_at=now(),
  revoked_by=v_actor,revoked_note=v_note WHERE id=p_decision;
 v_profile_id:=v_decision.profile_id;
 SELECT b.id INTO v_batch_id FROM catalog.product_source_batch b
  WHERE b.profile_id=v_profile_id AND b.status IN('applied','partial')
  ORDER BY b.captured_at DESC,b.received_at DESC LIMIT 1;
 v_result:=jsonb_build_object('decisionId',v_decision.id,'action',v_decision.action,
  'itemId',v_decision.item_id,'fieldKey',v_decision.field_key,'state','revoked');
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,'restore_source_field',v_decision.item_id,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile_id,'restore_source_field',p_intent,v_batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.decide_product_source_duplicate_row(p_request uuid,p_intent text,
 p_issue uuid,p_chosen_row_number integer,p_chosen_row_sha256 text,p_basis_sha256 text,
 p_evidence_row_sha256 text,p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_issue catalog.product_source_issue;
 v_row catalog.product_source_row; v_profile_id uuid; v_code text; v_decision catalog.product_source_duplicate_decision;
 v_result jsonb; v_note text; v_exists boolean;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'decide_duplicate_source_row');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_issue IS NULL OR p_chosen_row_number IS NULL OR p_chosen_row_number<=0
  OR coalesce(p_chosen_row_sha256,'')!~'^[a-f0-9]{64}$'
  OR coalesce(p_basis_sha256,'')!~'^[a-f0-9]{64}$'
  OR (p_evidence_row_sha256 IS NOT NULL AND p_evidence_row_sha256!~'^[a-f0-9]{64}$') THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF v_note IS NOT NULL AND length(v_note)>1000 THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_issue FROM catalog.product_source_issue WHERE id=p_issue FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_issue.review_state<>'open' THEN RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_OPEN' USING ERRCODE='22023'; END IF;
 IF v_issue.issue_kind<>'duplicate_code_inconsistent' OR v_issue.source_key NOT LIKE 'code:%' THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_DUPLICATE' USING ERRCODE='22023'; END IF;
 v_code:=split_part(v_issue.source_key,':',2);
 IF v_code IS NULL OR length(btrim(v_code))=0 THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_ISSUE_NOT_DUPLICATE' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_row FROM catalog.product_source_row r
  WHERE r.batch_id=v_issue.batch_id AND r.row_number=p_chosen_row_number
   AND r.is_empty=false AND r.ice_code_raw=v_code;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_ROW_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF p_evidence_row_sha256 IS NOT NULL AND v_row.row_sha256 IS NOT NULL
  AND p_evidence_row_sha256<>v_row.row_sha256 THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_ROW_CHANGED' USING ERRCODE='40001'; END IF;
 SELECT b.profile_id INTO v_profile_id FROM catalog.product_source_batch b WHERE b.id=v_issue.batch_id;
 SELECT EXISTS(SELECT 1 FROM catalog.product_source_duplicate_decision d
  WHERE d.profile_id=v_profile_id AND d.ice_code=v_code AND d.state='active') INTO v_exists;
 IF v_exists THEN
  UPDATE catalog.product_source_duplicate_decision SET state='superseded',superseded_at=now()
   WHERE profile_id=v_profile_id AND ice_code=v_code AND state='active';
 END IF;
 INSERT INTO catalog.product_source_duplicate_decision(profile_id,ice_code,item_id,
  chosen_row_number,chosen_row_sha256,basis_sha256,evidence_row_sha256,chosen_fields,comparison,
  state,source_issue_id,request_id,decided_by,note)
 VALUES(v_profile_id,v_code,v_issue.item_id,p_chosen_row_number,p_chosen_row_sha256,p_basis_sha256,
  p_evidence_row_sha256,coalesce(v_row.fields,'{}'::jsonb),coalesce(v_issue.detail,'{}'::jsonb),
  'active',v_issue.id,p_request,v_actor,v_note)
 RETURNING * INTO v_decision;
 UPDATE catalog.product_source_issue SET review_state='resolved',resolved_at=now(),
  resolved_by=v_actor,resolution_note='已人工选择以来源第 '||p_chosen_row_number||' 行为准'
  WHERE id=v_issue.id;
 v_result:=jsonb_build_object('decisionId',v_decision.id,'iceCode',v_code,
  'itemId',v_issue.item_id,'chosenRowNumber',p_chosen_row_number,'state','active');
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,'decide_duplicate_source_row',v_issue.item_id,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile_id,'decide_duplicate_source_row',p_intent,v_issue.batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.revoke_product_source_duplicate_decision(p_request uuid,p_intent text,
 p_decision uuid,p_note text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_prior jsonb; v_decision catalog.product_source_duplicate_decision;
 v_batch_id uuid; v_result jsonb; v_note text;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'restore_duplicate_source_decision');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_decision IS NULL THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 v_note:=nullif(btrim(coalesce(p_note,'')),'');
 IF v_note IS NOT NULL AND length(v_note)>1000 THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_decision FROM catalog.product_source_duplicate_decision WHERE id=p_decision FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_DECISION_NOT_FOUND' USING ERRCODE='22023'; END IF;
 IF v_decision.state<>'active' THEN RAISE EXCEPTION 'CATALOG_SOURCE_DECISION_NOT_ACTIVE' USING ERRCODE='22023'; END IF;
 UPDATE catalog.product_source_duplicate_decision SET state='superseded',superseded_at=now(),
  note=coalesce(v_note,note) WHERE id=p_decision;
 SELECT b.id INTO v_batch_id FROM catalog.product_source_batch b
  WHERE b.profile_id=v_decision.profile_id AND b.status IN('applied','partial')
  ORDER BY b.captured_at DESC,b.received_at DESC LIMIT 1;
 v_result:=jsonb_build_object('decisionId',v_decision.id,'iceCode',v_decision.ice_code,
  'itemId',v_decision.item_id,'state','superseded');
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,item_id,result)
 VALUES(p_request,p_intent,v_actor,'restore_duplicate_source_decision',v_decision.item_id,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_decision.profile_id,'restore_duplicate_source_decision',p_intent,v_batch_id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_product_source_manual_decisions(p_profile_key text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile catalog.product_source_profile; v_result jsonb;
BEGIN
 PERFORM catalog.require_permission('catalog.edit');
 IF p_profile_key IS NULL OR length(btrim(p_profile_key))=0
  OR p_profile_key<>btrim(p_profile_key) OR length(p_profile_key)>200 THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_profile FROM catalog.product_source_profile WHERE profile_key=p_profile_key;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('fieldDecisions','[]'::jsonb,'duplicateDecisions','[]'::jsonb);
 END IF;
 SELECT jsonb_build_object(
  'fieldDecisions',coalesce((
   SELECT jsonb_agg(jsonb_build_object(
    'decisionId',d.id,'itemId',d.item_id,'iceCode',coalesce(d.ice_code,c.ice_code),
    'nameCn',v.name_cn,'fieldKey',d.field_key,'action',d.action,'valueRaw',d.value_raw,
    'rule',d.rule,
    'reason',d.reason,'note',d.note,'state',d.state,'decidedAt',d.decided_at,
    'sourceIssueId',d.source_issue_id) ORDER BY d.decided_at DESC)
   FROM catalog.product_source_field_decision d
   LEFT JOIN catalog.catalog_item_code c ON c.item_id=d.item_id
   LEFT JOIN catalog.item_current ic ON ic.item_id=d.item_id
   LEFT JOIN catalog.item_revision v ON v.item_id=ic.item_id AND v.revision=ic.revision
   WHERE d.profile_id=v_profile.id AND d.state='active'),'[]'::jsonb),
  'duplicateDecisions',coalesce((
   SELECT jsonb_agg(jsonb_build_object(
    'decisionId',d.id,'iceCode',d.ice_code,'itemId',d.item_id,
    'nameCn',v.name_cn,'chosenRowNumber',d.chosen_row_number,
    'chosenFields',d.chosen_fields,'comparison',d.comparison,
    'state',d.state,'decidedAt',d.decided_at,'note',d.note)
    ORDER BY d.decided_at DESC)
   FROM catalog.product_source_duplicate_decision d
   LEFT JOIN catalog.item_current ic ON ic.item_id=d.item_id
   LEFT JOIN catalog.item_revision v ON v.item_id=ic.item_id AND v.revision=ic.revision
   WHERE d.profile_id=v_profile.id AND d.state='active'),'[]'::jsonb)
 ) INTO v_result;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_product_source_overview(p_profile_key text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_profile catalog.product_source_profile; v_latest catalog.product_source_batch; v_result jsonb;
BEGIN
 PERFORM catalog.require_permission('catalog.edit');
 IF p_profile_key IS NULL OR length(btrim(p_profile_key))=0 OR p_profile_key<>btrim(p_profile_key) OR length(p_profile_key)>200 THEN
  RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_profile FROM catalog.product_source_profile WHERE profile_key=p_profile_key;
 IF NOT FOUND THEN
  RETURN jsonb_build_object(
   'source',jsonb_build_object('profileKey',p_profile_key,'displayName',NULL::text,'documentKey',NULL::text,
    'sheetName',NULL::text,'acquisitionMode','local_snapshot'),
   'latest',NULL::jsonb,'results','[]'::jsonb,'issues','[]'::jsonb,'batches','[]'::jsonb,'bindingCount',0);
 END IF;
 SELECT * INTO v_latest FROM catalog.product_source_batch b WHERE b.profile_id=v_profile.id
  ORDER BY b.captured_at DESC,b.received_at DESC LIMIT 1;
 SELECT jsonb_build_object(
  'source',jsonb_build_object('profileKey',v_profile.profile_key,'displayName',v_profile.display_name,
   'documentKey',v_profile.document_key,'sheetName',v_profile.sheet_name,'acquisitionMode',v_profile.acquisition_mode),
  'latest',CASE WHEN v_latest.id IS NULL THEN NULL ELSE jsonb_build_object(
    'batchId',v_latest.id,'snapshotKey',v_latest.snapshot_key,'origin',v_latest.origin,
    'capturedAt',v_latest.captured_at,'sourceModifiedLabel',v_latest.source_modified_label,
    'status',v_latest.status,
    'counts',jsonb_build_object(
     'created',coalesce((v_latest.counts->>'created')::integer,0),
     'updated',coalesce((v_latest.counts->>'updated')::integer,0),
     'unchanged',coalesce((v_latest.counts->>'unchanged')::integer,0),
     'needsReview',coalesce((v_latest.counts->>'needsReview')::integer,0),
     'failed',coalesce((v_latest.counts->>'failed')::integer,0),
     'missing',coalesce((v_latest.counts->>'missing')::integer,0)),
    'message',CASE v_latest.status
     WHEN 'rejected_stale' THEN '来源快照早于最近批次，未应用'
     WHEN 'failed' THEN '该来源批次未应用，保留上次成功数据'
     WHEN 'partial' THEN '部分项目需人工核对，其余已应用'
     WHEN 'applied' THEN '本批已应用'
     WHEN 'validated' THEN '已校验，尚未应用'
     ELSE '已采集，尚未应用' END,
    'collection',v_latest.collection) END,
  'results',CASE WHEN v_latest.id IS NULL THEN '[]'::jsonb ELSE catalog.product_source_result_payload(v_latest.id) END,
  'issues',coalesce((SELECT jsonb_agg(t.obj) FROM (
    SELECT jsonb_build_object('issueKey',i.id,'sourceKey',i.source_key,'iceCode',c.ice_code,'nameCn',v.name_cn,
     'kind',i.issue_kind,'detail',i.detail,'reviewState',i.review_state,'scope',i.scope,
     'itemId',i.item_id,'itemRevision',ic.revision,
     'rows',coalesce(i.detail->'rowNumbers','[]'::jsonb)) AS obj,
     i.review_state,i.opened_at
    FROM catalog.product_source_issue i
    JOIN catalog.product_source_batch b ON b.id=i.batch_id
    LEFT JOIN catalog.catalog_item_code c ON c.item_id=i.item_id
    LEFT JOIN catalog.item_current ic ON ic.item_id=i.item_id
    LEFT JOIN catalog.item_revision v ON v.item_id=ic.item_id AND v.revision=ic.revision
    WHERE b.profile_id=v_profile.id
    ORDER BY (i.review_state<>'open'),i.opened_at DESC LIMIT 80) t),'[]'::jsonb),
  'batches',coalesce((SELECT jsonb_agg(t.obj) FROM (
    SELECT jsonb_build_object('batchId',b.id,'snapshotKey',b.snapshot_key,'origin',b.origin,
     'capturedAt',b.captured_at,'status',b.status,
     'counts',jsonb_build_object(
      'created',coalesce((b.counts->>'created')::integer,0),
      'updated',coalesce((b.counts->>'updated')::integer,0),
      'unchanged',coalesce((b.counts->>'unchanged')::integer,0),
      'needsReview',coalesce((b.counts->>'needsReview')::integer,0),
      'failed',coalesce((b.counts->>'failed')::integer,0),
      'missing',coalesce((b.counts->>'missing')::integer,0)),
     'parentBatchId',b.parent_batch_id) AS obj, b.captured_at,b.received_at
    FROM catalog.product_source_batch b WHERE b.profile_id=v_profile.id
    ORDER BY b.captured_at DESC,b.received_at DESC LIMIT 10) t),'[]'::jsonb),
  'bindingCount',(SELECT count(*) FROM catalog.product_source_binding b WHERE b.profile_id=v_profile.id)
 ) INTO v_result;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_product_source_item_state(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_result jsonb; v_profile_id uuid; v_binding catalog.product_source_binding;
BEGIN
 PERFORM catalog.require_permission('catalog.edit');
 IF p_item IS NULL THEN RAISE EXCEPTION 'CATALOG_INVALID_INPUT' USING ERRCODE='22023'; END IF;
 SELECT b.* INTO v_binding FROM catalog.product_source_binding b
  WHERE b.item_id=p_item ORDER BY b.created_at DESC LIMIT 1;
 IF FOUND THEN v_profile_id:=v_binding.profile_id; END IF;
 SELECT jsonb_build_object(
  'itemId',p_item,
  'iceCode',(SELECT c.ice_code FROM catalog.catalog_item_code c WHERE c.item_id=p_item),
  'binding',CASE WHEN v_binding.id IS NULL THEN NULL::jsonb ELSE jsonb_build_object(
    'iceCode',v_binding.ice_code,'state',v_binding.state) END,
  'adoptions',coalesce((
    SELECT jsonb_object_agg(a.field_key,jsonb_build_object('raw',a.adopted_raw,'unitState',a.unit_state))
    FROM catalog.product_source_adoption a
    WHERE a.item_id=p_item AND (v_profile_id IS NULL OR a.profile_id=v_profile_id)),'{}'::jsonb),
  'latestResult',(SELECT jsonb_build_object(
    'classification',CASE r.classification WHEN 'updated' THEN 'update' WHEN 'created' THEN 'create' ELSE r.classification END,
    'reasonCode',coalesce(r.reason_code,''),'capturedAt',b.captured_at,'origin',b.origin)
   FROM catalog.product_source_result r JOIN catalog.product_source_batch b ON b.id=r.batch_id
   WHERE r.item_id=p_item AND (v_profile_id IS NULL OR b.profile_id=v_profile_id)
   ORDER BY b.captured_at DESC,b.received_at DESC LIMIT 1)
 ) INTO v_result;
 RETURN v_result;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_price_context(p_items uuid[]) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_items uuid[]; v_state catalog.item_price_source_state;
BEGIN
 PERFORM catalog.require_shipment_read();
 PERFORM catalog.require_permission('shipment.view_value');
 v_items:=ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_items,'{}'::uuid[])) x WHERE x IS NOT NULL AND (catalog.is_admin() OR EXISTS (
  SELECT 1 FROM catalog.shipment_item i JOIN catalog.shipment sh ON sh.id=i.shipment_id
  WHERE i.product_id=x AND sh.market=ANY(catalog.access_member_markets())
 )));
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


CREATE OR REPLACE FUNCTION catalog.require_catalog_image_read(p_item uuid) RETURNS void
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_permission('catalog.view');
BEGIN
 IF NOT catalog.is_admin() AND NOT EXISTS (
  SELECT 1 FROM catalog.catalog_item i JOIN catalog.item_current ic ON ic.item_id=i.id
  JOIN catalog.item_revision r ON r.item_id=i.id AND r.revision=ic.revision
  JOIN catalog.account_access a ON a.profile_id=actor
  JOIN catalog.access_role role ON role.id=a.access_role_id
  WHERE i.id=p_item AND i.first_release_id IS NOT NULL
   AND (role.role_type<>'factory' OR catalog.scm_product_factory(r.fields)=ANY(catalog.access_member_factories()))
 ) THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_image_ref(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_ref catalog.item_image_ref; v_cached boolean:=false;
BEGIN
 PERFORM catalog.require_catalog_image_read(p_item);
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
 PERFORM catalog.require_catalog_image_read(p_item);
 RETURN QUERY SELECT i.content_type,i.image_bytes,i.sha256 FROM catalog.item_image i WHERE i.item_id=p_item;
END $$;

CREATE OR REPLACE FUNCTION catalog.read_item_image_thumbnail(p_item uuid,p_version text)
RETURNS TABLE(image_bytes bytea,sha256 text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM catalog.require_catalog_image_read(p_item);
  RETURN QUERY
    SELECT t.image_bytes,t.sha256
    FROM catalog.item_image_thumbnail t
    JOIN catalog.item_image_ref r ON r.item_id=t.item_id AND r.file_token=t.file_token
    WHERE t.item_id=p_item AND r.status='available' AND (p_version IS NULL OR t.sha256=p_version);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_dispatch_order(p_shipment_id uuid) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_shipment_edit(p_shipment_id);
 RETURN (SELECT o.id FROM catalog.scm_dispatch_order o WHERE o.synced_shipment_id=p_shipment_id);
END $$;


CREATE OR REPLACE FUNCTION catalog.shipment_grouping_in_scope(p_evidence jsonb) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT catalog.is_admin() OR (
  SELECT coalesce(bool_and(coalesce(t->>'market'=ANY(catalog.access_member_markets()),false)),false)
  FROM jsonb_array_elements(coalesce(p_evidence->'previous'->'tickets','[]'::jsonb)
   || coalesce(p_evidence->'current'->'tickets','[]'::jsonb)) t
 )
$$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_grouping_review(p_review_id uuid)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_review catalog.shipment_grouping_review;
BEGIN
 PERFORM catalog.require_shipment_edit();
 IF p_review_id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO v_review FROM catalog.shipment_grouping_review r WHERE r.id=p_review_id;
 IF NOT FOUND OR NOT catalog.shipment_grouping_in_scope(v_review.evidence) THEN RETURN NULL; END IF;
 RETURN jsonb_build_object(
  'id',v_review.id,'kind',v_review.kind,'status',v_review.status,
  'decision',v_review.decision,'signature',v_review.signature,'evidence',v_review.evidence,
  'createdAt',v_review.created_at,'resolvedAt',v_review.resolved_at,
  'resolutionNote',v_review.resolution_note);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_grouping_reviews() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_source text;
BEGIN
 PERFORM catalog.require_shipment_edit();
 v_source:=catalog.shipment_current_source_key();
 IF v_source IS NULL THEN RETURN jsonb_build_object('pending','[]'::jsonb,'activeOverrides','[]'::jsonb); END IF;
 RETURN jsonb_build_object(
  'pending',(SELECT coalesce(jsonb_agg(jsonb_build_object(
     'id',r.id,'kind',r.kind,'status',r.status,'decision',r.decision,
     'signature',r.signature,'evidence',r.evidence,
     'createdAt',r.created_at,'resolvedAt',r.resolved_at,
     'resolutionNote',r.resolution_note)
    ORDER BY r.created_at DESC,r.id DESC),'[]'::jsonb)
   FROM catalog.shipment_grouping_review r
   WHERE r.source_key=v_source AND r.status='pending' AND catalog.shipment_grouping_in_scope(r.evidence)),
  'activeOverrides',(SELECT coalesce(jsonb_agg(jsonb_build_object(
     'id',o.id,'reviewId',o.review_id,'kind',o.kind,'signature',o.signature,
     'reviewKind',r.kind,'decision',r.decision,'createdAt',o.created_at,
     'market',coalesce(c.ticket->>'market',p.ticket->>'market'),
     'ticketNo',coalesce(
       nullif(c.ticket->>'ticketNo',''),
       nullif(c.ticket->>'purchaseOrder',''),
       nullif(c.ticket->>'ticketKey',''),
       nullif(p.ticket->>'ticketNo',''),
       nullif(p.ticket->>'purchaseOrder',''),
       nullif(p.ticket->>'ticketKey','')),
     'waybillsText',coalesce(nullif(c.ticket->>'waybillsText',''),
       nullif(p.ticket->>'waybillsText','')))
    ORDER BY o.created_at DESC,o.id DESC),'[]'::jsonb)
   FROM catalog.shipment_grouping_override o
   JOIN catalog.shipment_grouping_review r ON r.id=o.review_id
   CROSS JOIN LATERAL (SELECT r.evidence->'current'->'tickets'->0 AS ticket) c
   CROSS JOIN LATERAL (SELECT r.evidence->'previous'->'tickets'->0 AS ticket) p
   WHERE o.source_key=v_source AND o.active AND catalog.shipment_grouping_in_scope(r.evidence)));
END $$;

CREATE OR REPLACE FUNCTION catalog.resolve_shipment_grouping_review(p_review_id uuid,
 p_decision text,p_override jsonb,p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_review catalog.shipment_grouping_review; v_note text;
 v_override_kind text; v_spec jsonb; v_keys text[];
BEGIN
 v_actor:=catalog.require_shipment_edit();
 IF p_review_id IS NULL THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',NULL,
   'errorCode','SHIPMENT_INVALID_INPUT','errorMessage','复核参数不完整'); END IF;
 SELECT * INTO v_review FROM catalog.shipment_grouping_review r
 WHERE r.id=p_review_id FOR UPDATE;
 IF NOT catalog.is_admin() AND NOT catalog.shipment_grouping_in_scope(v_review.evidence) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',NULL,
   'errorCode','SHIPMENT_REVIEW_NOT_FOUND','errorMessage','复核记录不存在'); END IF;
 IF v_review.status<>'pending' THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',v_review.decision,
   'errorCode','SHIPMENT_REVIEW_RESOLVED','errorMessage','这条复核已经处理'); END IF;
 IF NOT (
   (v_review.kind='split' AND p_decision IN('split_confirmed','keep_one'))
   OR (v_review.kind='merge' AND p_decision IN('merge_confirmed','keep_separate'))
 ) THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',NULL,
   'errorCode','SHIPMENT_INVALID_INPUT','errorMessage','复核结论与拆票/合票类型不匹配'); END IF;
 v_note:=nullif(left(btrim(coalesce(p_note,'')),500),'');
 IF p_override IS NOT NULL AND jsonb_typeof(p_override)='object' THEN
  v_override_kind:=coalesce(p_override->>'kind','');
  v_spec:=p_override->'spec';
  IF v_override_kind NOT IN('split','merge') OR v_spec IS NULL
   OR jsonb_typeof(v_spec)<>'object' THEN
   RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',NULL,
    'errorCode','SHIPMENT_INVALID_INPUT','errorMessage','分组覆盖参数无效'); END IF;
  IF NOT catalog.is_admin() THEN
   SELECT ARRAY(SELECT t->>'ticketKey' FROM jsonb_array_elements(
    (v_review.evidence->'current'->'tickets') || (v_review.evidence->'previous'->'tickets')) AS t) INTO v_keys;
   IF (v_review.kind='split' AND v_override_kind<>'merge')
    OR (v_review.kind='merge' AND v_override_kind<>'split') OR (CASE
    WHEN v_override_kind='merge' THEN NOT (
      coalesce(v_spec->>'targetKey','')=ANY(v_keys)
      AND ARRAY(SELECT jsonb_array_elements_text(coalesce(v_spec->'absorbedKeys','[]'::jsonb))) <@ v_keys)
    ELSE NOT (coalesce(v_spec->>'sourceKey','')=ANY(v_keys)) OR EXISTS (
     SELECT 1 FROM jsonb_array_elements(coalesce(v_spec->'groups','[]'::jsonb)) g
     WHERE NOT coalesce(g->>'market'=ANY(catalog.access_member_markets()),false)
      OR NOT coalesce(g->>'ticketKey'=ANY(v_keys),false))
    END) THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
  END IF;
  INSERT INTO catalog.shipment_grouping_override(source_key,review_id,kind,signature,spec,
   active,created_by)
  VALUES(v_review.source_key,v_review.id,v_override_kind,v_review.signature,v_spec,true,v_actor)
  ON CONFLICT (source_key,review_id) WHERE active DO NOTHING;
 END IF;
 UPDATE catalog.shipment_grouping_review SET status='resolved',decision=p_decision,
  resolved_at=now(),resolved_by=v_actor,resolution_note=v_note
 WHERE id=v_review.id;
 RETURN jsonb_build_object('ok',true,'reviewId',v_review.id,'decision',p_decision,
  'kind',v_review.kind,'errorCode',NULL,'errorMessage',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.restore_shipment_grouping_judgement(p_review_id uuid,
 p_note text) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_review catalog.shipment_grouping_review; v_note text; v_count integer:=0;
BEGIN
 v_actor:=catalog.require_shipment_edit();
 IF p_review_id IS NULL THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',NULL,
   'errorCode','SHIPMENT_INVALID_INPUT','errorMessage','复核参数不完整'); END IF;
 SELECT * INTO v_review FROM catalog.shipment_grouping_review r
 WHERE r.id=p_review_id FOR UPDATE;
 IF NOT catalog.is_admin() AND NOT catalog.shipment_grouping_in_scope(v_review.evidence) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',NULL,
   'errorCode','SHIPMENT_REVIEW_NOT_FOUND','errorMessage','复核记录不存在'); END IF;
 v_note:=nullif(left(btrim(coalesce(p_note,'')),500),'');
 UPDATE catalog.shipment_grouping_override SET active=false,revoked_at=now(),revoked_by=v_actor
 WHERE review_id=v_review.id AND active;
 GET DIAGNOSTICS v_count=ROW_COUNT;
 IF v_count=0 THEN
  RETURN jsonb_build_object('ok',false,'reviewId',p_review_id,'decision',v_review.decision,
   'errorCode','SHIPMENT_OVERRIDE_NOT_ACTIVE','errorMessage','没有生效中的人工分组'); END IF;
 UPDATE catalog.shipment_grouping_review SET status='resolved',decision='restored',
  resolved_at=now(),resolved_by=v_actor,resolution_note=v_note
 WHERE id=v_review.id;
 RETURN jsonb_build_object('ok',true,'reviewId',v_review.id,'decision','restored',
  'errorCode',NULL,'errorMessage',NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.deactivate_shipment_grouping_overrides(p_review_id uuid,
 p_ticket_keys jsonb) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid; v_source text; v_review catalog.shipment_grouping_review;
 v_keys text[]:='{}'::text[]; v_count integer:=0;
BEGIN
 v_actor:=catalog.require_shipment_edit();
 IF p_review_id IS NULL THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:reviewId' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_review FROM catalog.shipment_grouping_review r WHERE r.id=p_review_id;
 IF NOT catalog.is_admin() AND NOT catalog.shipment_grouping_in_scope(v_review.evidence) THEN
  RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501';
 END IF;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:review' USING ERRCODE='22023'; END IF;
 v_source:=v_review.source_key;
 IF v_source IS NULL THEN RETURN jsonb_build_object('ok',true,'reviewId',p_review_id,'deactivated',0); END IF;
 -- evidence 两侧的票键 + 调用方传入的票键（去重、去空）。
 SELECT coalesce(array_agg(DISTINCT value),'{}'::text[]) INTO v_keys
 FROM (
  SELECT nullif(btrim(t->>'ticketKey'),'') AS value
  FROM jsonb_array_elements(coalesce(v_review.evidence->'previous'->'tickets','[]'::jsonb)) t
  UNION ALL
  SELECT nullif(btrim(t->>'ticketKey'),'') AS value
  FROM jsonb_array_elements(coalesce(v_review.evidence->'current'->'tickets','[]'::jsonb)) t
  UNION ALL
  SELECT nullif(btrim(t),'') AS value
  FROM jsonb_array_elements_text(
   CASE WHEN NOT catalog.is_admin() OR p_ticket_keys IS NULL OR jsonb_typeof(p_ticket_keys)<>'array'
     THEN '[]'::jsonb ELSE p_ticket_keys END) t
 ) k WHERE value IS NOT NULL;
 UPDATE catalog.shipment_grouping_override o SET active=false,revoked_at=now(),revoked_by=v_actor
 WHERE o.source_key=v_source AND o.active
  AND EXISTS (SELECT 1 FROM catalog.shipment_grouping_review r WHERE r.id=o.review_id
    AND catalog.shipment_grouping_in_scope(r.evidence))
  AND (
   o.review_id=p_review_id
   OR (o.spec->>'targetKey')=ANY(v_keys)
   OR (o.spec->>'sourceKey')=ANY(v_keys)
   OR EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(coalesce(o.spec->'absorbedKeys','[]'::jsonb)) a
    WHERE a=ANY(v_keys))
   OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(coalesce(o.spec->'groups','[]'::jsonb)) g
    WHERE (g->>'ticketKey')=ANY(v_keys))
  );
 GET DIAGNOSTICS v_count=ROW_COUNT;
 RETURN jsonb_build_object('ok',true,'reviewId',p_review_id,'deactivated',v_count,
  'ticketKeys',to_jsonb(v_keys));
END $$;

CREATE OR REPLACE FUNCTION catalog.apply_product_source_batch(p_request uuid,p_intent text,p_profile jsonb,p_batch jsonb,p_plan jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 v_actor uuid; v_prior jsonb; v_profile catalog.product_source_profile; v_batch catalog.product_source_batch;
 v_existing catalog.product_source_batch; v_rel catalog.baseline_release; v_snap_art uuid; v_art uuid;
 v_pkey text; v_snapshot text; v_rows_sha text; v_origin text; v_captured timestamptz; v_stale boolean;
 v_row_counts jsonb; v_created integer; v_updated integer; v_unchanged integer; v_review integer;
 v_failed integer; v_missing integer; v_issues integer; v_total_results integer; v_status text;
 v_result jsonb; v_results jsonb; v_counts jsonb;
 v_e jsonb; v_action text; v_class text; v_key text; v_reason text; v_reason_text text; v_code text;
 v_declared_item uuid; v_item uuid; v_cur catalog.item_current; v_prev catalog.item_revision; v_new_rev integer;
 v_next_fields jsonb; v_write_fields jsonb; v_name text; v_changes jsonb; v_detail jsonb; v_rows integer[];
 v_rows_json jsonb; v_expected integer; v_expected_before text; v_actual_before text; v_adopt jsonb;
 v_fe record; v_ch record; v_issue jsonb; v_issues_arr jsonb; v_evidence text; v_sqlstate text; v_msg text;
 v_reason_code text; v_seen_ids uuid[]; v_missing_flag boolean; v_failed_item uuid;
 v_retry_of uuid; v_retry_batch catalog.product_source_batch; v_headers jsonb;
 v_retry_keys text[]; v_bad_keys text[]; v_plan_result_count integer;
BEGIN
 v_actor:=catalog.require_permission('catalog.edit');
 v_prior:=catalog.existing_request(p_request,p_intent,'apply_product_source_batch');
 IF v_prior IS NOT NULL THEN RETURN v_prior; END IF;
 IF p_profile IS NULL OR jsonb_typeof(p_profile)<>'object' OR p_batch IS NULL OR jsonb_typeof(p_batch)<>'object'
  OR p_plan IS NULL OR jsonb_typeof(p_plan)<>'object' THEN
  RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_BATCH' USING ERRCODE='22023'; END IF;
 v_pkey:=nullif(p_profile->>'profileKey','');
 IF v_pkey IS NULL OR btrim(v_pkey)<>v_pkey OR length(v_pkey)>200
  OR coalesce(p_profile->>'acquisitionMode','local_snapshot') NOT IN('local_snapshot','feishu_api') THEN
  RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_PROFILE' USING ERRCODE='22023'; END IF;
 v_snapshot:=p_batch->>'snapshotKey'; v_rows_sha:=p_batch->>'rowsSha256'; v_origin:=p_batch->>'origin';
 IF v_snapshot IS NULL OR v_snapshot!~'^[a-f0-9]{64}$' OR v_rows_sha IS NULL OR v_rows_sha!~'^[a-f0-9]{64}$'
  OR v_origin IS NULL OR v_origin NOT IN('real_capture','local_simulation') THEN
  RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_BATCH' USING ERRCODE='22023'; END IF;
 BEGIN
  v_captured:=(p_batch->>'capturedAt')::timestamptz;
 EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_BATCH:capturedAt' USING ERRCODE='22023';
 END;
 IF v_captured IS NULL THEN RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_BATCH:capturedAt' USING ERRCODE='22023'; END IF;
 IF catalog.product_source_has_restricted_key(p_plan) THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_RESTRICTED_IN_PLAN' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_batch->'collection')<>'object' THEN
  RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_BATCH:collection' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_batch->'rows') NOT IN('array','null') THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_ROWS_INVALID' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_batch->'amounts') NOT IN('array','null') THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_AMOUNTS_INVALID' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_plan->'results') NOT IN('array','null') THEN
  RAISE EXCEPTION 'CATALOG_SOURCE_PLAN_INVALID' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_plan->'seenItemIds')='array' THEN
  BEGIN
   SELECT array_agg(t.value::uuid) INTO v_seen_ids FROM jsonb_array_elements_text(p_plan->'seenItemIds') t(value);
  EXCEPTION WHEN OTHERS THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_PLAN_INVALID:seenItemIds' USING ERRCODE='22023';
  END;
 END IF;

 PERFORM pg_advisory_xact_lock(hashtextextended(v_pkey||':'||v_snapshot,925));

 INSERT INTO catalog.product_source_profile(profile_key,system,document_key,spreadsheet_token,sheet_id,sheet_name,display_name,source_url,acquisition_mode)
 VALUES(v_pkey,'feishu',p_profile->>'documentKey',p_profile->>'spreadsheetToken',p_profile->>'sheetId',p_profile->>'sheetName',
  p_profile->>'displayName',p_profile->>'sourceUrl',coalesce(p_profile->>'acquisitionMode','local_snapshot'))
 ON CONFLICT(profile_key) DO UPDATE SET document_key=coalesce(EXCLUDED.document_key,catalog.product_source_profile.document_key),
  spreadsheet_token=coalesce(EXCLUDED.spreadsheet_token,catalog.product_source_profile.spreadsheet_token),
  sheet_id=coalesce(EXCLUDED.sheet_id,catalog.product_source_profile.sheet_id),
  sheet_name=coalesce(EXCLUDED.sheet_name,catalog.product_source_profile.sheet_name),
  display_name=coalesce(EXCLUDED.display_name,catalog.product_source_profile.display_name),
  source_url=coalesce(EXCLUDED.source_url,catalog.product_source_profile.source_url),
  acquisition_mode=EXCLUDED.acquisition_mode
 RETURNING * INTO v_profile;

 -- Optional explicit retry of one earlier partial/failed batch that shares this snapshot.
 v_headers:=coalesce(p_batch->'collection'->'headers','{}'::jsonb);
 IF nullif(btrim(coalesce(p_batch->>'retryOfBatchId','')),'') IS NOT NULL THEN
  BEGIN
   v_retry_of:=(p_batch->>'retryOfBatchId')::uuid;
  EXCEPTION WHEN OTHERS THEN
   RAISE EXCEPTION 'CATALOG_INVALID_SOURCE_BATCH:retryOfBatchId' USING ERRCODE='22023';
  END;
  SELECT * INTO v_retry_batch FROM catalog.product_source_batch b
   WHERE b.id=v_retry_of AND b.profile_id=v_profile.id FOR SHARE;
  IF NOT FOUND OR v_retry_batch.snapshot_key<>v_snapshot
   OR v_retry_batch.status NOT IN('partial','failed') OR v_retry_batch.release_id IS NULL THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_RETRY_NOT_ALLOWED' USING ERRCODE='22023'; END IF;
  SELECT coalesce(array_agg(r.source_key),ARRAY[]::text[]) INTO v_retry_keys
   FROM catalog.product_source_result r WHERE r.batch_id=v_retry_of AND r.classification='failed';
  IF cardinality(v_retry_keys)=0 THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_RETRY_NOT_ALLOWED' USING ERRCODE='22023'; END IF;
  SELECT count(*)::integer INTO v_plan_result_count FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_plan->'results')='array' THEN p_plan->'results' ELSE '[]'::jsonb END) t(value);
  IF v_plan_result_count=0 THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_RETRY_NOT_ALLOWED' USING ERRCODE='22023'; END IF;
  SELECT coalesce(array_agg(k.source_key),ARRAY[]::text[]) INTO v_bad_keys FROM (
   SELECT t.value->>'sourceKey' AS source_key FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(p_plan->'results')='array' THEN p_plan->'results' ELSE '[]'::jsonb END) t(value)
  ) k WHERE NOT(coalesce(k.source_key,'')=ANY(v_retry_keys));
  IF cardinality(v_bad_keys)>0 THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_RETRY_NOT_FAILED:%',left(array_to_string(v_bad_keys,','),160) USING ERRCODE='22023'; END IF;
 END IF;

 -- Same snapshot already handled: reuse the stored outcome, never write products twice.
 SELECT * INTO v_existing FROM catalog.product_source_batch
  WHERE profile_id=v_profile.id AND snapshot_key=v_snapshot AND retry_of_batch_id IS NULL FOR UPDATE;
 -- A retry of this same snapshot is allowed to create its own batch; only an original
 -- batch of this snapshot short-circuits as a duplicate receipt.
 IF FOUND AND v_retry_of IS NULL THEN
  IF v_existing.status NOT IN('applied','partial','failed','rejected_stale') THEN
   RAISE EXCEPTION 'CATALOG_SOURCE_SNAPSHOT_CONFLICT' USING ERRCODE='23505'; END IF;
  v_counts:=jsonb_build_object(
   'created',coalesce((v_existing.counts->>'created')::integer,0),
   'updated',coalesce((v_existing.counts->>'updated')::integer,0),
   'unchanged',coalesce((v_existing.counts->>'unchanged')::integer,0),
   'needsReview',coalesce((v_existing.counts->>'needsReview')::integer,0),
   'failed',coalesce((v_existing.counts->>'failed')::integer,0),
   'missing',coalesce((v_existing.counts->>'missing')::integer,0));
  v_result:=jsonb_build_object('status',CASE WHEN v_existing.status='rejected_stale' THEN 'rejected_stale' ELSE 'duplicate' END,
   'originalStatus',v_existing.status,'batchId',v_existing.id,'snapshotKey',v_existing.snapshot_key,
   'counts',v_counts,'results',catalog.product_source_result_payload(v_existing.id),
   'retryOfBatchId',NULL::uuid,
   'message',CASE WHEN v_existing.status='rejected_stale' THEN '来源快照早于最近批次，未应用' ELSE '该来源快照已应用，直接返回原结果' END);
  INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,release_id,result)
  VALUES(p_request,p_intent,v_actor,'apply_product_source_batch',v_existing.release_id,v_result);
  INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
  VALUES(p_request,v_profile.id,'apply_product_source_batch',p_intent,v_existing.id,v_result,v_actor)
  ON CONFLICT(request_id) DO NOTHING;
  RETURN v_result;
 END IF;

 -- An older captured_at than an already applied batch must never overwrite newer data.
 -- An explicit retry is deliberately exempt: it re-applies only the parent's failed
 -- source keys and every write is still guarded by the plan's expectedRevision.
 IF v_retry_of IS NULL THEN
  SELECT EXISTS(SELECT 1 FROM catalog.product_source_batch b
   WHERE b.profile_id=v_profile.id AND b.status IN('applied','partial') AND b.captured_at>v_captured) INTO v_stale;
 ELSE
  v_stale:=false;
 END IF;

 IF v_retry_of IS NOT NULL THEN
  -- Reuse the parent snapshot release/artifacts; never insert duplicate evidence rows.
  SELECT * INTO v_rel FROM catalog.baseline_release WHERE id=v_retry_batch.release_id;
  v_snap_art:=v_retry_batch.record_artifact_id;
  IF v_snap_art IS NULL THEN
   SELECT a.id INTO v_snap_art FROM catalog.artifact a WHERE a.release_id=v_rel.id
    ORDER BY (a.logical_name IN('source-snapshot.json','snapshot.json')) DESC,a.logical_name LIMIT 1;
  END IF;
 ELSIF NOT v_stale THEN
  SELECT * INTO v_rel FROM catalog.baseline_release
   WHERE release_key='product-source:'||v_pkey||':'||v_snapshot;
  IF FOUND THEN
   IF v_rel.bundle_sha256<>v_rows_sha OR v_rel.effective_csv_sha256<>v_snapshot
    OR v_rel.parser_version<>'feishu-product-source-v1' OR NOT v_rel.published THEN
    RAISE EXCEPTION 'CATALOG_SOURCE_RELEASE_CONFLICT' USING ERRCODE='23505'; END IF;
  ELSE
   INSERT INTO catalog.baseline_release(release_key,bundle_sha256,effective_csv_sha256,parser_version,adoption_sha256,manifest,published,published_at)
   VALUES('product-source:'||v_pkey||':'||v_snapshot,v_rows_sha,v_snapshot,'feishu-product-source-v1',
    coalesce(nullif(p_batch->>'adoptionSha256',''),v_snapshot),coalesce(p_batch->'manifest','{}'::jsonb),true,now())
   RETURNING * INTO v_rel;
  END IF;
  IF catalog.is_admin() AND jsonb_typeof(p_batch->'artifacts')='array' THEN
   FOR v_e IN SELECT a.value FROM jsonb_array_elements(p_batch->'artifacts') a(value) LOOP
    IF jsonb_typeof(v_e)<>'object' OR nullif(v_e->>'logicalName','') IS NULL OR coalesce(v_e->>'sha256','')!~'^[a-f0-9]{64}$'
     OR coalesce(v_e->>'storageHandle','')='' OR jsonb_typeof(v_e->'size')<>'number' THEN
     RAISE EXCEPTION 'CATALOG_SOURCE_ARTIFACT_INVALID' USING ERRCODE='22023'; END IF;
    INSERT INTO catalog.artifact(release_id,logical_name,sha256,size_bytes,format,sensitivity)
    VALUES(v_rel.id,v_e->>'logicalName',v_e->>'sha256',(v_e->>'size')::bigint,coalesce(nullif(v_e->>'format',''),'json'),'restricted')
    RETURNING id INTO v_art;
    INSERT INTO catalog_private.artifact_handle VALUES(v_art,v_e->>'storageHandle');
    IF v_snap_art IS NULL AND v_e->>'role'='snapshot' THEN v_snap_art:=v_art; END IF;
   END LOOP;
  END IF;
  IF v_snap_art IS NULL THEN
   SELECT a.id INTO v_snap_art FROM catalog.artifact a WHERE a.release_id=v_rel.id
    ORDER BY (a.logical_name IN('source-snapshot.json','snapshot.json')) DESC,a.logical_name LIMIT 1;
  END IF;
 END IF;

 IF v_stale THEN
  INSERT INTO catalog.product_source_batch(profile_id,snapshot_key,origin,source_modified_label,captured_at,collection,rows_sha256,
   status,counts,parent_batch_id,simulation_note,request_id)
  VALUES(v_profile.id,v_snapshot,v_origin,p_batch->>'sourceModifiedLabel',v_captured,p_batch->'collection',
   v_rows_sha,'rejected_stale','{}'::jsonb,
   (SELECT b2.id FROM catalog.product_source_batch b2 WHERE b2.profile_id=v_profile.id AND b2.id=nullif(p_batch->>'parentBatchId','')::uuid),
   p_batch->>'simulationNote',p_request)
  RETURNING * INTO v_batch;
  v_row_counts:=catalog.insert_product_source_rows(v_batch.id,
   CASE WHEN jsonb_typeof(p_batch->'rows')='array' THEN p_batch->'rows' ELSE '[]'::jsonb END,
   CASE WHEN catalog.is_admin() AND jsonb_typeof(p_batch->'amounts')='array' THEN p_batch->'amounts' END,
   v_headers);
  v_counts:=jsonb_build_object('created',0,'updated',0,'unchanged',0,'needsReview',0,'failed',0,'missing',0);
  UPDATE catalog.product_source_batch SET counts=(v_row_counts-'codes')||v_counts WHERE id=v_batch.id;
  v_result:=jsonb_build_object('status','rejected_stale','batchId',v_batch.id,'snapshotKey',v_snapshot,
   'counts',v_counts,'results','[]'::jsonb,'retryOfBatchId',NULL::uuid,'message','来源快照早于最近批次，未应用');
  INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,release_id,result)
  VALUES(p_request,p_intent,v_actor,'apply_product_source_batch',NULL,v_result);
  INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
  VALUES(p_request,v_profile.id,'apply_product_source_batch',p_intent,v_batch.id,v_result,v_actor)
  ON CONFLICT(request_id) DO NOTHING;
  RETURN v_result;
 END IF;

 INSERT INTO catalog.product_source_batch(profile_id,snapshot_key,origin,source_modified_label,captured_at,collection,rows_sha256,
  status,counts,parent_batch_id,simulation_note,request_id,release_id,record_artifact_id,retry_of_batch_id)
 VALUES(v_profile.id,v_snapshot,v_origin,p_batch->>'sourceModifiedLabel',v_captured,p_batch->'collection',
  v_rows_sha,'collected','{}'::jsonb,
  (SELECT b2.id FROM catalog.product_source_batch b2 WHERE b2.profile_id=v_profile.id AND b2.id=nullif(p_batch->>'parentBatchId','')::uuid),
  p_batch->>'simulationNote',p_request,v_rel.id,v_snap_art,v_retry_of)
 RETURNING * INTO v_batch;
 v_row_counts:=catalog.insert_product_source_rows(v_batch.id,
  CASE WHEN jsonb_typeof(p_batch->'rows')='array' THEN p_batch->'rows' ELSE '[]'::jsonb END,
  CASE WHEN catalog.is_admin() AND jsonb_typeof(p_batch->'amounts')='array' THEN p_batch->'amounts' END,
  v_headers);

 -- Per-item application. Every item runs in its own subtransaction: a failed item is
 -- recorded as failed while the rest of the batch still commits.
 FOR v_e IN SELECT r.value FROM jsonb_array_elements(
   CASE WHEN jsonb_typeof(p_plan->'results')='array' THEN p_plan->'results' ELSE '[]'::jsonb END) r(value) LOOP
  v_key:=null; v_action:=null; v_code:=null; v_declared_item:=null; v_item:=null; v_reason_code:=null;
  BEGIN
   IF jsonb_typeof(v_e)<>'object' THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID' USING ERRCODE='22023'; END IF;
   v_key:=nullif(v_e->>'sourceKey','');
   v_action:=v_e->>'action';
   IF v_key IS NULL OR btrim(v_key)<>v_key OR length(v_key)>200 THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:sourceKey' USING ERRCODE='22023'; END IF;
   IF v_action IS NULL OR v_action NOT IN('update','create','unchanged','needs_review','failed') THEN
    RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:action' USING ERRCODE='22023'; END IF;
   IF EXISTS(SELECT 1 FROM catalog.product_source_result r WHERE r.batch_id=v_batch.id AND r.source_key=v_key) THEN
    RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_DUPLICATE' USING ERRCODE='23505'; END IF;
   v_reason:=nullif(v_e->>'reasonCode','');
   IF v_reason IS NOT NULL AND length(v_reason)>100 THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:reasonCode' USING ERRCODE='22023'; END IF;
   v_reason_text:=nullif(btrim(coalesce(v_e->>'reasonText','')),'');
   IF v_reason_text IS NOT NULL AND length(v_reason_text)>500 THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:reasonText' USING ERRCODE='22023'; END IF;
   IF nullif(v_e->>'itemId','') IS NOT NULL THEN v_declared_item:=(v_e->>'itemId')::uuid; END IF;
   IF nullif(v_e->>'iceCode','') IS NOT NULL THEN v_code:=btrim(v_e->>'iceCode'); END IF;
   v_missing_flag:=jsonb_typeof(v_e->'missing')='boolean' AND (v_e->>'missing')::boolean;
   IF jsonb_typeof(v_e->'changes') NOT IN('array','null') THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:changes' USING ERRCODE='22023'; END IF;
   v_changes:=CASE WHEN jsonb_typeof(v_e->'changes')='array' THEN v_e->'changes' ELSE '[]'::jsonb END;
   IF catalog.product_source_has_restricted_key(v_changes) THEN
    RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:changes' USING ERRCODE='22023'; END IF;
   IF jsonb_typeof(v_e->'issues') NOT IN('array','null') THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:issues' USING ERRCODE='22023'; END IF;
   v_issues_arr:=CASE WHEN jsonb_typeof(v_e->'issues')='array' THEN v_e->'issues' ELSE '[]'::jsonb END;
   IF catalog.product_source_has_restricted_key(v_issues_arr) THEN
    RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:issues' USING ERRCODE='22023'; END IF;
   IF jsonb_typeof(v_e->'rowNumbers') NOT IN('array','null') THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:rowNumbers' USING ERRCODE='22023'; END IF;
   v_rows_json:=CASE WHEN jsonb_typeof(v_e->'rowNumbers')='array' THEN v_e->'rowNumbers' ELSE '[]'::jsonb END;
   v_detail:=jsonb_build_object('reasonText',v_reason_text,'rowNumbers',v_rows_json,
    'nameCn',nullif(btrim(coalesce(v_e->>'nameCn','')),''));
   v_rows:=coalesce(ARRAY(SELECT (t.value)::integer FROM jsonb_array_elements_text(v_rows_json) t(value)),ARRAY[]::integer[]);
   v_evidence:='product-source:'||v_snapshot||'#'||v_key||CASE WHEN cardinality(v_rows)>0 THEN ' rows='||array_to_string(v_rows,',') ELSE '' END;

   IF v_action='create' THEN
    v_class:='created';
    IF v_declared_item IS NOT NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:create' USING ERRCODE='22023'; END IF;
    v_code:=coalesce(nullif(btrim(coalesce(v_e->>'createCode','')),''),v_code);
    IF v_code IS NULL OR length(v_code)>50 THEN RAISE EXCEPTION 'CATALOG_SOURCE_CODE_INVALID' USING ERRCODE='22023'; END IF;
    v_write_fields:=catalog.product_source_normalize_fields(v_snapshot,v_key,v_e->'nextFields');
    IF v_write_fields='{}'::jsonb THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:nextFields' USING ERRCODE='22023'; END IF;
    v_name:=nullif(btrim(coalesce(v_e->>'nameCn','')),'');
    IF v_name IS NULL THEN v_name:=nullif(btrim(v_write_fields->'nameCn'->>'raw'),''); END IF;
    IF v_name IS NULL OR length(v_name)>500 THEN RAISE EXCEPTION 'CATALOG_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
    INSERT INTO catalog.catalog_item(first_release_id,new_product_confirmed) VALUES(v_rel.id,false) RETURNING id INTO v_item;
    INSERT INTO catalog.catalog_item_code(item_id,ice_code,evidence_ref,request_id) VALUES(v_item,v_code,v_evidence,p_request);
    INSERT INTO catalog.item_revision(item_id,revision,previous_revision,ice_code_snapshot,name_cn,fields,artifact_id,evidence_ref,reason,actor_id)
    VALUES(v_item,1,NULL,v_code,v_name,v_write_fields,v_snap_art,v_evidence,
     coalesce(v_reason_text,'来源首轮基线'),v_actor);
    INSERT INTO catalog.item_current(item_id,revision,financial_revision) VALUES(v_item,1,NULL);
    INSERT INTO catalog.product_source_binding(profile_id,item_id,ice_code,state,created_batch_id,last_seen_batch_id)
    VALUES(v_profile.id,v_item,v_code,'active',v_batch.id,v_batch.id)
    ON CONFLICT(profile_id,item_id) DO UPDATE SET ice_code=EXCLUDED.ice_code,state='active',last_seen_batch_id=EXCLUDED.last_seen_batch_id;
    v_adopt:=CASE WHEN jsonb_typeof(v_e->'adoptions')='array' THEN v_e->'adoptions' ELSE '[]'::jsonb END;
    IF v_adopt='[]'::jsonb THEN v_adopt:=catalog.product_source_observations_from_fields(v_write_fields); END IF;
    PERFORM catalog.upsert_product_source_adoptions(v_profile.id,v_item,v_batch.id,v_adopt);
    INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
    VALUES(v_batch.id,v_key,v_item,v_code,'created',v_reason,v_changes,1,v_detail);
   ELSIF v_action='update' OR (v_action='needs_review' AND jsonb_typeof(v_e->'nextFields')='object') THEN
    -- Both write a product revision. needs_review still reports needs_review (blocked
    -- fields stayed local) while the non-conflicting handled fields are adopted.
    v_class:=CASE WHEN v_action='update' THEN 'updated' ELSE 'needs_review' END;
    IF v_declared_item IS NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:itemId' USING ERRCODE='22023'; END IF;
    IF jsonb_typeof(v_e->'expectedRevision')<>'number' OR (v_e->>'expectedRevision')::integer<=0 THEN
     RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:expectedRevision' USING ERRCODE='22023'; END IF;
    v_expected:=(v_e->>'expectedRevision')::integer;
    v_next_fields:=catalog.product_source_normalize_fields(v_snapshot,v_key,v_e->'nextFields');
    IF v_next_fields='{}'::jsonb THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:nextFields' USING ERRCODE='22023'; END IF;
    SELECT * INTO v_cur FROM catalog.item_current WHERE item_id=v_declared_item FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_SOURCE_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
    IF v_cur.revision<>v_expected THEN RAISE EXCEPTION 'CATALOG_REVISION_CONFLICT' USING ERRCODE='40001'; END IF;
    SELECT * INTO v_prev FROM catalog.item_revision WHERE item_id=v_declared_item AND revision=v_cur.revision;
    -- Plan freshness: every declared beforeRaw must still be the current raw value.
    FOR v_ch IN SELECT k.key AS field_key,v2.value AS change
      FROM jsonb_array_elements(v_changes) WITH ORDINALITY AS v2(value,ord)
      CROSS JOIN LATERAL (SELECT v2.value->>'fieldKey' AS key) k LOOP
     IF v_ch.field_key IS NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_PLAN_INVALID:fieldKey' USING ERRCODE='22023'; END IF;
     IF v_ch.field_key='iceCode' THEN CONTINUE; END IF;
     IF NOT v_ch.field_key=ANY(catalog.product_source_field_keys()) THEN
      RAISE EXCEPTION 'CATALOG_SOURCE_PLAN_INVALID:fieldKey' USING ERRCODE='22023'; END IF;
     -- Explicit empty ('') and absent/null raw are the same observed state for freshness.
     v_expected_before:=nullif(CASE WHEN jsonb_typeof(v_ch.change->'beforeRaw')='string' THEN v_ch.change->>'beforeRaw' END,'');
     v_actual_before:=nullif(CASE WHEN (v_prev.fields?v_ch.field_key) AND jsonb_typeof(v_prev.fields->v_ch.field_key)='object'
       AND jsonb_typeof(v_prev.fields->v_ch.field_key->'raw')='string' THEN v_prev.fields->v_ch.field_key->>'raw' END,'');
     IF v_actual_before IS DISTINCT FROM v_expected_before THEN
      RAISE EXCEPTION 'CATALOG_PLAN_STALE' USING ERRCODE='40001'; END IF;
    END LOOP;
    v_item:=v_declared_item;
    v_write_fields:=coalesce(v_prev.fields,'{}'::jsonb)||v_next_fields;
    v_name:=nullif(btrim(coalesce(v_e->>'nameCn','')),'');
    IF v_name IS NULL THEN v_name:=nullif(btrim(v_write_fields->'nameCn'->>'raw'),''); END IF;
    IF v_name IS NULL THEN v_name:=v_prev.name_cn; END IF;
    IF v_name IS NULL OR length(v_name)=0 THEN RAISE EXCEPTION 'CATALOG_NAME_REQUIRED' USING ERRCODE='22023'; END IF;
    IF v_code IS NULL THEN v_code:=v_prev.ice_code_snapshot; END IF;
    IF v_code IS NULL THEN SELECT c.ice_code INTO v_code FROM catalog.catalog_item_code c WHERE c.item_id=v_item; END IF;
    v_new_rev:=v_cur.revision+1;
    INSERT INTO catalog.item_revision(item_id,revision,previous_revision,ice_code_snapshot,name_cn,fields,artifact_id,evidence_ref,reason,actor_id)
    VALUES(v_item,v_new_rev,v_cur.revision,v_code,v_name,v_write_fields,v_snap_art,v_evidence,
     coalesce(v_reason_text,CASE WHEN v_action='update' THEN '来源资料采用' ELSE '来源资料采用（部分字段待核对）' END),v_actor);
    UPDATE catalog.item_current SET revision=v_new_rev WHERE item_id=v_item;
    INSERT INTO catalog.product_source_binding(profile_id,item_id,ice_code,state,created_batch_id,last_seen_batch_id)
    VALUES(v_profile.id,v_item,v_code,'active',v_batch.id,v_batch.id)
    ON CONFLICT(profile_id,item_id) DO UPDATE SET ice_code=coalesce(EXCLUDED.ice_code,catalog.product_source_binding.ice_code),
     state='active',last_seen_batch_id=EXCLUDED.last_seen_batch_id;
    v_adopt:=CASE WHEN jsonb_typeof(v_e->'adoptions')='array' THEN v_e->'adoptions' ELSE '[]'::jsonb END;
    IF v_adopt='[]'::jsonb THEN v_adopt:=catalog.product_source_observations_from_fields(v_write_fields); END IF;
    PERFORM catalog.upsert_product_source_adoptions(v_profile.id,v_item,v_batch.id,v_adopt);
    INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
    VALUES(v_batch.id,v_key,v_item,v_code,v_class,v_reason,v_changes,v_new_rev,v_detail);
   ELSIF v_action='unchanged' AND v_missing_flag THEN
    v_class:='missing';
    IF v_declared_item IS NULL OR v_code IS NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:missing' USING ERRCODE='22023'; END IF;
    INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
    VALUES(v_batch.id,v_key,v_declared_item,v_code,'missing',coalesce(v_reason,'SOURCE_ROW_MISSING'),v_changes,NULL,v_detail);
    UPDATE catalog.product_source_binding SET state='missing'
     WHERE profile_id=v_profile.id AND item_id=v_declared_item AND state='active';
   ELSIF v_action='unchanged' THEN
    v_class:='unchanged';
    IF v_declared_item IS NULL THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:unchanged' USING ERRCODE='22023'; END IF;
    v_item:=v_declared_item;
    IF NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=v_item) THEN
     RAISE EXCEPTION 'CATALOG_SOURCE_ITEM_NOT_FOUND' USING ERRCODE='22023'; END IF;
    IF v_code IS NULL THEN SELECT c.ice_code INTO v_code FROM catalog.catalog_item_code c WHERE c.item_id=v_item; END IF;
    INSERT INTO catalog.product_source_binding(profile_id,item_id,ice_code,state,created_batch_id,last_seen_batch_id)
    VALUES(v_profile.id,v_item,v_code,'active',v_batch.id,v_batch.id)
    ON CONFLICT(profile_id,item_id) DO UPDATE SET ice_code=coalesce(EXCLUDED.ice_code,catalog.product_source_binding.ice_code),
     state='active',last_seen_batch_id=EXCLUDED.last_seen_batch_id;
    PERFORM catalog.upsert_product_source_adoptions(v_profile.id,v_item,v_batch.id,
     CASE WHEN jsonb_typeof(v_e->'adoptions')='array' THEN v_e->'adoptions' ELSE '[]'::jsonb END);
    INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
    VALUES(v_batch.id,v_key,v_item,v_code,'unchanged',coalesce(v_reason,'SOURCE_UNCHANGED'),v_changes,NULL,v_detail);
   ELSIF v_action='needs_review' THEN
    v_class:='needs_review';
    INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
    VALUES(v_batch.id,v_key,v_declared_item,v_code,'needs_review',coalesce(v_reason,'SOURCE_REVIEW'),v_changes,NULL,v_detail);
   ELSE
    v_class:='failed';
    INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
    VALUES(v_batch.id,v_key,v_declared_item,v_code,'failed',coalesce(v_reason,'SOURCE_APPLY_FAILED'),v_changes,NULL,v_detail);
   END IF;
   -- One review issue per declared plan issue (kind kept verbatim; bounded length).
   FOR v_fe IN SELECT i.value AS issue FROM jsonb_array_elements(v_issues_arr) i(value) LOOP
    IF jsonb_typeof(v_fe.issue)<>'object' OR nullif(v_fe.issue->>'kind','') IS NULL THEN
     RAISE EXCEPTION 'CATALOG_SOURCE_RESULT_INVALID:issues' USING ERRCODE='22023'; END IF;
    v_issue:=CASE WHEN jsonb_typeof(v_fe.issue->'detail')='object' THEN v_fe.issue->'detail' ELSE '{}'::jsonb END;
    IF catalog.product_source_has_restricted_key(v_issue) THEN RAISE EXCEPTION 'CATALOG_SOURCE_RESTRICTED_FIELD' USING ERRCODE='22023'; END IF;
    INSERT INTO catalog.product_source_issue(batch_id,source_key,issue_kind,detail,item_id)
    VALUES(v_batch.id,v_key,left(v_fe.issue->>'kind',100),
     v_issue||jsonb_build_object('rowNumbers',v_rows_json),coalesce(v_declared_item,v_item))
    ON CONFLICT(batch_id,source_key,issue_kind) DO NOTHING;
   END LOOP;
  EXCEPTION WHEN OTHERS THEN
   GET STACKED DIAGNOSTICS v_sqlstate=RETURNED_SQLSTATE,v_msg=MESSAGE_TEXT;
   v_reason_code:=CASE
    WHEN v_sqlstate='40001' AND v_msg LIKE 'CATALOG_REVISION_CONFLICT%' THEN 'CATALOG_REVISION_CONFLICT'
    WHEN v_sqlstate='40001' AND v_msg LIKE 'CATALOG_PLAN_STALE%' THEN 'CATALOG_PLAN_STALE'
    WHEN v_msg LIKE 'CATALOG_%' THEN left(split_part(v_msg,':',1),100)
    ELSE 'SOURCE_APPLY_FAILED' END;
   v_failed_item:=CASE WHEN v_e?'itemId' THEN nullif(v_e->>'itemId','')::uuid END;
   IF v_failed_item IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM catalog.catalog_item i WHERE i.id=v_failed_item) THEN v_failed_item:=NULL; END IF;
   INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
   VALUES(v_batch.id,coalesce(v_key,'unknown'),v_failed_item,
    v_code,'failed',v_reason_code,'[]'::jsonb,NULL,
    jsonb_build_object('sqlstate',v_sqlstate,'code',left(v_msg,160),
     'reasonText',v_reason_text,'rowNumbers',
     CASE WHEN jsonb_typeof(v_e->'rowNumbers')='array' THEN v_e->'rowNumbers' ELSE '[]'::jsonb END,
     'nameCn',nullif(btrim(coalesce(v_e->>'nameCn','')),'')))
   ON CONFLICT(batch_id,source_key) DO NOTHING;
   INSERT INTO catalog.product_source_issue(batch_id,source_key,issue_kind,detail,item_id)
   VALUES(v_batch.id,coalesce(v_key,'unknown'),v_reason_code,
    jsonb_build_object('sqlstate',v_sqlstate,'code',left(v_msg,160),'rowNumbers',
     CASE WHEN jsonb_typeof(v_e->'rowNumbers')='array' THEN v_e->'rowNumbers' ELSE '[]'::jsonb END),v_failed_item)
   ON CONFLICT(batch_id,source_key,issue_kind) DO NOTHING;
  END;
 END LOOP;

 -- Safety net: bound items neither reported nor listed as seen are only marked missing
 -- (never deleted, unbound or zeroed). A batch-level invalid/failed result (sourceKey
 -- 'batch') means the snapshot was not applied at all, so nothing may be marked missing.
 -- An explicit retry never marks anything missing either: it only re-applies the
 -- parent's failed source keys.
 IF v_retry_of IS NULL AND NOT EXISTS(SELECT 1 FROM catalog.product_source_result r WHERE r.batch_id=v_batch.id AND r.source_key='batch') THEN
 INSERT INTO catalog.product_source_result(batch_id,source_key,item_id,ice_code,classification,reason_code,changed_fields,item_revision,detail)
 SELECT v_batch.id,'code:'||b.ice_code,b.item_id,b.ice_code,'missing','SOURCE_ROW_MISSING','[]'::jsonb,NULL,
   jsonb_build_object('binding','active','reasonText','本次来源快照未见该已绑定商品，仅标记','rowNumbers','[]'::jsonb)
 FROM catalog.product_source_binding b
 WHERE b.profile_id=v_profile.id AND b.state='active' AND b.ice_code IS NOT NULL
  AND NOT(coalesce(v_seen_ids,ARRAY[]::uuid[]) @> ARRAY[b.item_id])
  AND NOT EXISTS(SELECT 1 FROM catalog.product_source_result r WHERE r.batch_id=v_batch.id AND r.item_id=b.item_id)
  AND NOT EXISTS(SELECT 1 FROM catalog.product_source_result r WHERE r.batch_id=v_batch.id AND r.source_key='code:'||b.ice_code)
 ON CONFLICT(batch_id,source_key) DO NOTHING;
 UPDATE catalog.product_source_binding b SET state='missing'
  WHERE b.profile_id=v_profile.id AND b.state='active' AND b.ice_code IS NOT NULL
   AND NOT(coalesce(v_seen_ids,ARRAY[]::uuid[]) @> ARRAY[b.item_id])
   AND NOT EXISTS(SELECT 1 FROM catalog.product_source_result r WHERE r.batch_id=v_batch.id AND r.item_id=b.item_id);
 INSERT INTO catalog.product_source_issue(batch_id,source_key,issue_kind,detail,item_id)
 SELECT r.batch_id,r.source_key,'missing_row',r.detail,r.item_id
 FROM catalog.product_source_result r
 WHERE r.batch_id=v_batch.id AND r.classification='missing'
  AND NOT EXISTS(SELECT 1 FROM catalog.product_source_issue i WHERE i.batch_id=v_batch.id AND i.source_key=r.source_key)
 ON CONFLICT(batch_id,source_key,issue_kind) DO NOTHING;
 END IF;

 SELECT count(*) FILTER(WHERE classification='created')::integer,count(*) FILTER(WHERE classification='updated')::integer,
   count(*) FILTER(WHERE classification='unchanged')::integer,count(*) FILTER(WHERE classification='needs_review')::integer,
   count(*) FILTER(WHERE classification='failed')::integer,count(*) FILTER(WHERE classification='missing')::integer,
   count(*)::integer
  INTO v_created,v_updated,v_unchanged,v_review,v_failed,v_missing,v_total_results
 FROM catalog.product_source_result WHERE batch_id=v_batch.id;
 SELECT count(*)::integer INTO v_issues FROM catalog.product_source_issue WHERE batch_id=v_batch.id;
 -- Batch status comes from the stored results, never from the caller's hint.
 v_status:=CASE
  WHEN v_failed>0 AND v_failed=v_total_results THEN 'failed'
  WHEN v_failed>0 OR v_review>0 THEN 'partial'
  ELSE 'applied' END;
 v_counts:=jsonb_build_object('created',v_created,'updated',v_updated,'unchanged',v_unchanged,
  'needsReview',v_review,'failed',v_failed,'missing',v_missing);
 UPDATE catalog.product_source_batch SET status=v_status,
  counts=(v_row_counts-'codes')||v_counts||jsonb_build_object('issues',v_issues) WHERE id=v_batch.id;

 v_results:=catalog.product_source_result_payload(v_batch.id);
 v_result:=jsonb_build_object('status',v_status,'batchId',v_batch.id,'snapshotKey',v_snapshot,
  'counts',v_counts,'results',v_results,'retryOfBatchId',v_retry_of,'message',NULL::text);
 INSERT INTO catalog.audit_event(request_id,intent_sha256,actor_id,action,release_id,result)
 VALUES(p_request,p_intent,v_actor,'apply_product_source_batch',v_rel.id,v_result);
 INSERT INTO catalog.product_source_request(request_id,profile_id,action,intent_sha256,batch_id,result,actor_id)
 VALUES(p_request,v_profile.id,'apply_product_source_batch',p_intent,v_batch.id,v_result,v_actor)
 ON CONFLICT(request_id) DO NOTHING;
 RETURN v_result;
END $$;


CREATE OR REPLACE FUNCTION catalog.read_catalog_edit_item(p_item uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('catalog.edit');
 RETURN (SELECT jsonb_build_object('revision',c.revision,
  'origin',CASE WHEN i.creation_decision_id IS NULL THEN 'baseline' ELSE 'new_item' END)
  FROM catalog.catalog_item i JOIN catalog.item_current c ON c.item_id=i.id WHERE i.id=p_item);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_product_source_plan_facts(p_profile_key text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('catalog.edit');
 RETURN jsonb_build_object(
  'bindings',ARRAY(SELECT jsonb_build_object('itemId',b.item_id,'iceCode',b.ice_code,'state',b.state)
   FROM catalog.product_source_binding b JOIN catalog.product_source_profile p ON p.id=b.profile_id
   WHERE p.profile_key=p_profile_key),
  'items',ARRAY(SELECT jsonb_build_object('itemId',i.id,'revision',c.revision,'iceCode',r.ice_code_snapshot,
    'nameCn',r.name_cn,'fields',r.fields)
   FROM catalog.catalog_item i JOIN catalog.item_current c ON c.item_id=i.id
   JOIN catalog.item_revision r ON r.item_id=i.id AND r.revision=c.revision),
  'adoptions',ARRAY(SELECT jsonb_build_object('itemId',a.item_id,'fieldKey',a.field_key,
   'adoptedRaw',a.adopted_raw,'adoptedState',a.adopted_state,'unitState',a.unit_state)
   FROM catalog.product_source_adoption a JOIN catalog.product_source_profile p ON p.id=a.profile_id
   WHERE p.profile_key=p_profile_key),
  'fieldDecisions',ARRAY(SELECT jsonb_build_object('itemId',d.item_id,'fieldKey',d.field_key,'action',d.action,'valueRaw',d.value_raw)
   FROM catalog.product_source_field_decision d JOIN catalog.product_source_profile p ON p.id=d.profile_id
   WHERE p.profile_key=p_profile_key AND d.state='active' AND d.action IN ('defer','override')),
  'fieldInterpretations',ARRAY(SELECT jsonb_build_object('itemId',d.item_id,'fieldKey',d.field_key,'rule',d.rule)
   FROM catalog.product_source_field_decision d JOIN catalog.product_source_profile p ON p.id=d.profile_id
   WHERE p.profile_key=p_profile_key AND d.state='active' AND d.action='interpret'),
  'duplicateDecisions',ARRAY(SELECT jsonb_build_object('iceCode',d.ice_code,'chosenRowSha256',d.chosen_row_sha256,'basisSha256',d.basis_sha256)
   FROM catalog.product_source_duplicate_decision d JOIN catalog.product_source_profile p ON p.id=d.profile_id
   WHERE p.profile_key=p_profile_key AND d.state='active'),
  'appliedSnapshots',ARRAY(SELECT jsonb_build_object('snapshotKey',b.snapshot_key,'capturedAt',b.captured_at,'status',b.status)
   FROM catalog.product_source_batch b JOIN catalog.product_source_profile p ON p.id=b.profile_id
   WHERE p.profile_key=p_profile_key AND b.status IN ('applied','partial') ORDER BY b.captured_at));
END $$;


CREATE OR REPLACE FUNCTION catalog.read_product_source_issue_context(p_issue uuid,p_profile_key text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_permission('catalog.edit');
 RETURN (SELECT jsonb_build_object('id',i.id,'batch_id',i.batch_id,'snapshot_key',b.snapshot_key,
  'collection',b.collection,'source_key',i.source_key,'issue_kind',i.issue_kind,'item_id',i.item_id,
  'detail',i.detail,'review_state',i.review_state,'rows',ARRAY(
    SELECT jsonb_build_object('rowNumber',r.row_number,'rowSha256',r.row_sha256,
     'cells',r.cells,'fields',r.fields) FROM catalog.product_source_row r
    WHERE r.batch_id=i.batch_id AND NOT r.is_empty AND i.source_key LIKE 'code:%'
      AND r.ice_code_raw=split_part(i.source_key,':',2) ORDER BY r.row_number))
  FROM catalog.product_source_issue i JOIN catalog.product_source_batch b ON b.id=i.batch_id
  JOIN catalog.product_source_profile p ON p.id=b.profile_id
  WHERE i.id=p_issue AND p.profile_key=p_profile_key);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_product_source_edit_receipt(p_request uuid,p_intent text,p_action text) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=catalog.require_permission('catalog.edit');
BEGIN
 RETURN (SELECT result FROM catalog.product_source_request
  WHERE request_id=p_request AND actor_id=actor
   AND (p_intent IS NULL OR intent_sha256=p_intent) AND (p_action IS NULL OR action=p_action));
END $$;

REVOKE ALL ON FUNCTION catalog.read_product_source_issue_context(uuid,text),catalog.read_product_source_edit_receipt(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_product_source_issue_context(uuid,text),catalog.read_product_source_edit_receipt(uuid,text,text) TO ice_p0_02_app_runner;

REVOKE ALL ON FUNCTION catalog.require_inventory_mapping_confirm(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.require_inventory_mapping_confirm(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.require_inventory_mapping_request(text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_inventory_mapping_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_mapping_account() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.confirm_inventory_mapping(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.confirm_inventory_mapping(uuid,text,jsonb) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.recheck_inventory_mapping(uuid,text,uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.recheck_inventory_mapping(uuid,text,uuid,text,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.disable_inventory_mapping(uuid,text,uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.disable_inventory_mapping(uuid,text,uuid,text,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.replace_inventory_mapping(uuid,text,uuid,integer,uuid,text,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.replace_inventory_mapping(uuid,text,uuid,integer,uuid,text,text,text,text,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.inventory_request_prior(uuid,text,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.begin_inventory_pending_action(uuid,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.begin_inventory_pending_action(uuid,text,text,jsonb) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.complete_inventory_pending_action(uuid,text,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.complete_inventory_pending_action(uuid,text,jsonb,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.settle_inventory_pending_action(uuid,text,text,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.settle_inventory_pending_action(uuid,text,text,jsonb,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_inventory_pending_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_pending_actions() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.reconcile_inventory_request(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.reconcile_inventory_request(uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_inventory_mapping_queue(text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_mapping_queue(text,integer,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_item_binding_rows(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_binding_rows(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.search_inventory_source_items(uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.search_inventory_source_items(uuid,text,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_inventory_source_binding(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_source_binding(uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.search_inventory_items_v2(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.search_inventory_items_v2(text,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_inventory_pending_suggestions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_inventory_pending_suggestions() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.decide_inventory_mapping_suggestion(uuid,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.decide_inventory_mapping_suggestion(uuid,text,uuid,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.require_shipment_edit(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.require_shipment_edit(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.shipment_mapping_apply_core(text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.save_domestic_shipment_details(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_domestic_shipment_details(uuid,jsonb) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.update_shipment_item_association(uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.update_shipment_item_association(uuid,uuid,integer,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.save_shipment_item_association_with_mapping(uuid,uuid,integer,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_shipment_item_association_with_mapping(uuid,uuid,integer,text,boolean) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_shipment_association_rule_preview_for_product(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_association_rule_preview_for_product(uuid,uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_shipment_association_rule_preview(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_association_rule_preview(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.apply_shipment_item_manual_correction(uuid,text,integer,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.apply_shipment_item_manual_correction(uuid,text,integer,integer,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.restore_shipment_item_source_judgement(uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.restore_shipment_item_source_judgement(uuid,integer,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.search_products_for_shipment(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.search_products_for_shipment(text,integer) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_shipment_manual_history(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_manual_history(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_shipment_duplicate_reviews() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_duplicate_reviews() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_shipment_duplicate_decision(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_shipment_duplicate_decision(uuid,boolean) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.existing_request(uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.assign_initial_code(uuid,text,uuid,integer,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.assign_initial_code(uuid,text,uuid,integer,text,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.append_nonprice_revision(uuid,text,uuid,integer,jsonb,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.append_nonprice_revision(uuid,text,uuid,integer,jsonb,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_item_amounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_amounts(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_item_price_history(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_price_history(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.resolve_product_source_issue(uuid,text,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.resolve_product_source_issue(uuid,text,uuid,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.assign_product_source_code(uuid,text,uuid,integer,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.assign_product_source_code(uuid,text,uuid,integer,text,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_product_source_field_interpretation(uuid,text,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_product_source_field_interpretation(uuid,text,uuid,text,text,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.set_product_source_field_decision(uuid,text,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.set_product_source_field_decision(uuid,text,uuid,text,text,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.revoke_product_source_field_decision(uuid,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.revoke_product_source_field_decision(uuid,text,uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.decide_product_source_duplicate_row(uuid,text,uuid,integer,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.decide_product_source_duplicate_row(uuid,text,uuid,integer,text,text,text,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.revoke_product_source_duplicate_decision(uuid,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.revoke_product_source_duplicate_decision(uuid,text,uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_product_source_manual_decisions(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_product_source_manual_decisions(text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_product_source_overview(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_product_source_overview(text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_product_source_item_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_product_source_item_state(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_item_price_context(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_price_context(uuid[]) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.require_catalog_image_read(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_item_image_ref(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_image_ref(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_item_image(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_image(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_item_image_thumbnail(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_item_image_thumbnail(uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_shipment_dispatch_order(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_dispatch_order(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.shipment_grouping_in_scope(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_shipment_grouping_review(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_grouping_review(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_shipment_grouping_reviews() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_grouping_reviews() TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.resolve_shipment_grouping_review(uuid,text,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.resolve_shipment_grouping_review(uuid,text,jsonb,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.restore_shipment_grouping_judgement(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.restore_shipment_grouping_judgement(uuid,text) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.deactivate_shipment_grouping_overrides(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.deactivate_shipment_grouping_overrides(uuid,jsonb) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.apply_product_source_batch(uuid,text,jsonb,jsonb,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.read_catalog_edit_item(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_catalog_edit_item(uuid) TO ice_p0_02_app_runner;
REVOKE ALL ON FUNCTION catalog.read_product_source_plan_facts(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_product_source_plan_facts(text) TO ice_p0_02_app_runner;

RESET ROLE;
