SET ROLE ice_p0_02_owner;

-- 源行保留货号作为身份依据，补号时仅把资料字段写入采用基线。
CREATE OR REPLACE FUNCTION catalog.product_source_observations_from_fields(p_fields jsonb) RETURNS jsonb
 LANGUAGE sql IMMUTABLE SET search_path='' AS $$
 SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('fieldKey',e.key,'raw',e.value->>'raw','state',
   CASE WHEN e.value->>'meaning'='explicit_empty' THEN 'explicit_empty' ELSE 'observed' END,
   'unitState',catalog.product_source_unit_state(e.key)))
  FROM jsonb_each(CASE WHEN jsonb_typeof(p_fields)='object' THEN p_fields ELSE '{}'::jsonb END) e
  WHERE e.key<>'iceCode' AND e.value->>'state'='observed'),'[]'::jsonb)
$$;

RESET ROLE;
