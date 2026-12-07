-- 管理员确认飞书物流表里的同号票段后，手动、定时读取共用该决定。
-- 此表只对应固定来源 feishu_logistics_sheet。被撤销的决定保留原证据和操作者。
SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS catalog.shipment_duplicate_review (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 signature text NOT NULL CHECK (signature ~ '^[a-f0-9]{64}$'),
 ticket_key text NOT NULL,
 ticket_no text NOT NULL,
 market text NOT NULL,
 tickets jsonb NOT NULL CHECK (jsonb_typeof(tickets) = 'array' AND jsonb_array_length(tickets) >= 2),
 created_at timestamptz NOT NULL DEFAULT now(),
 approved_at timestamptz,
 approved_by uuid REFERENCES public.profiles ON DELETE RESTRICT,
 revoked_at timestamptz,
 revoked_by uuid REFERENCES public.profiles ON DELETE RESTRICT,
 CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
 CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
 CHECK (revoked_at IS NULL OR approved_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS shipment_duplicate_review_current
 ON catalog.shipment_duplicate_review(signature) WHERE revoked_at IS NULL;

ALTER TABLE catalog.shipment_duplicate_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.shipment_duplicate_review FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS shipment_definer_owner ON catalog.shipment_duplicate_review;
CREATE POLICY shipment_definer_owner ON catalog.shipment_duplicate_review
 FOR ALL TO ice_p0_02_owner USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE catalog.shipment_duplicate_review
 FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner;

CREATE OR REPLACE FUNCTION catalog.read_shipment_duplicate_signatures() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT catalog.shipment_worker_role_allowed() THEN PERFORM catalog.require_admin(); END IF;
 RETURN (SELECT coalesce(jsonb_agg(signature ORDER BY signature), '[]'::jsonb)
   FROM catalog.shipment_duplicate_review WHERE approved_at IS NOT NULL AND revoked_at IS NULL);
END $$;

CREATE OR REPLACE FUNCTION catalog.read_shipment_duplicate_reviews() RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN (SELECT jsonb_build_object(
     'pending', coalesce(jsonb_agg(entry ORDER BY created_at, id)
       FILTER (WHERE approved_at IS NULL), '[]'::jsonb),
     'active', coalesce(jsonb_agg(entry ORDER BY approved_at DESC, id)
       FILTER (WHERE approved_at IS NOT NULL), '[]'::jsonb))
   FROM (SELECT id, created_at, approved_at, jsonb_build_object(
       'id', id, 'ticketNo', ticket_no, 'market', market, 'tickets', tickets) AS entry
     FROM catalog.shipment_duplicate_review WHERE revoked_at IS NULL) r);
END $$;

CREATE OR REPLACE FUNCTION catalog.replace_shipment_duplicate_pending(p_groups jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT catalog.shipment_worker_role_allowed() THEN PERFORM catalog.require_admin(); END IF;
 IF p_groups IS NULL OR jsonb_typeof(p_groups) <> 'array' THEN
   RAISE EXCEPTION 'SHIPMENT_INVALID_INPUT:duplicateGroups' USING ERRCODE='22023';
 END IF;
 -- 只清理过期的待确认项，保留生效和已撤销决定。原表移动行后更新待确认项的展示数据。
 DELETE FROM catalog.shipment_duplicate_review r
   WHERE r.approved_at IS NULL AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(p_groups) g WHERE g->>'signature' = r.signature);
 INSERT INTO catalog.shipment_duplicate_review AS r(signature, ticket_key, ticket_no, market, tickets)
   SELECT g->>'signature', g->>'ticketKey', g->>'ticketNo', g->>'market', g->'tickets'
   FROM jsonb_array_elements(p_groups) g
   ON CONFLICT (signature) WHERE revoked_at IS NULL DO UPDATE SET tickets = EXCLUDED.tickets
     WHERE r.approved_at IS NULL AND r.tickets IS DISTINCT FROM EXCLUDED.tickets;
END $$;

CREATE OR REPLACE FUNCTION catalog.set_shipment_duplicate_decision(p_id uuid, p_approve boolean)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_actor uuid := catalog.require_admin();
BEGIN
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

REVOKE ALL ON FUNCTION catalog.read_shipment_duplicate_signatures(),
 catalog.read_shipment_duplicate_reviews(), catalog.replace_shipment_duplicate_pending(jsonb),
 catalog.set_shipment_duplicate_decision(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_duplicate_signatures(),
 catalog.replace_shipment_duplicate_pending(jsonb) TO ice_p0_02_sync_runner, ice_p0_02_app_runner;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_duplicate_reviews(),
 catalog.set_shipment_duplicate_decision(uuid,boolean) TO ice_p0_02_app_runner;

-- 承接 030 的汇总口径。合票中已到待上架和运输在途都可能是已收 0；
-- 各明细有明确原表依据时各自判断，再汇总成整票的有效状态。
CREATE OR REPLACE FUNCTION catalog.shipment_effective_status_class(p_shipment_id uuid)
 RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE v_shipment catalog.shipment; v_total integer;
 v_all_arrived boolean; v_all_awaiting boolean; v_all_in_transit boolean;
 v_all_partial boolean; v_all_unknown boolean; v_manual_unknown boolean;
BEGIN
 SELECT * INTO v_shipment FROM catalog.shipment s WHERE s.id=p_shipment_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT count(*),
  coalesce(bool_and(x.state='arrived'),false),
  coalesce(bool_and(x.state='arrived_pending_shelving'),false),
  coalesce(bool_and(x.state='in_transit'),false),
  coalesce(bool_and(x.state='partial'),false),
  coalesce(bool_and(x.state='unknown'),false),
  coalesce(bool_or(x.state='unknown' AND x.manual_status='unknown'),false)
 INTO v_total,v_all_arrived,v_all_awaiting,v_all_in_transit,v_all_partial,v_all_unknown,
  v_manual_unknown
 FROM (
  SELECT i.manual_status,
   CASE
    WHEN i.manual_status='fully_shelved' THEN 'arrived'
    WHEN i.manual_status='partial_shelved' THEN 'partial'
    WHEN i.manual_status='arrived_pending_shelving' THEN 'arrived_pending_shelving'
    WHEN i.manual_status='in_transit' THEN 'in_transit'
    WHEN i.manual_status='unknown' THEN 'unknown'
    WHEN i.received_quantity IS NULL
      OR i.received_quantity>i.shipped_quantity THEN 'unknown'
    WHEN i.received_quantity>=i.shipped_quantity THEN 'arrived'
    WHEN i.received_quantity=0 THEN CASE
     WHEN i.source_receipt_basis='status_awaiting_shelving_zero' THEN 'arrived_pending_shelving'
     WHEN i.source_receipt_basis='status_in_transit_zero' THEN 'in_transit'
     WHEN v_shipment.status_class='arrived_pending_shelving' THEN 'arrived_pending_shelving'
     ELSE 'in_transit' END
    ELSE 'partial'
   END AS state
  FROM catalog.shipment_item i
  WHERE i.shipment_id=p_shipment_id
    AND i.last_seen_snapshot_id=v_shipment.last_seen_snapshot_id
 ) x;
 IF v_total=0 THEN RETURN v_shipment.status_class; END IF;
 IF v_all_arrived THEN RETURN 'arrived'; END IF;
 IF v_all_awaiting THEN RETURN 'arrived_pending_shelving'; END IF;
 IF v_all_in_transit THEN RETURN 'in_transit'; END IF;
 IF v_all_partial THEN RETURN 'partial'; END IF;
 IF v_all_unknown THEN
  IF v_manual_unknown THEN RETURN 'unknown'; END IF;
  RETURN v_shipment.status_class;
 END IF;
 RETURN 'partial';
END $$;

RESET ROLE;
