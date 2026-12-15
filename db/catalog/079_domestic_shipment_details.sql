SET ROLE ice_p0_02_owner;

CREATE FUNCTION catalog.save_domestic_shipment_details(p_shipment_id uuid,p_data jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 UPDATE catalog.scm_dispatch_order SET
  purchase_inbound_no=p_data->>'purchaseOrder',logistics_no=p_data->>'waybills',updated_at=now()
 WHERE stage='archived' AND synced_shipment_id=p_shipment_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
 UPDATE catalog.shipment SET purchase_order=nullif(p_data->>'purchaseOrder',''),
  waybills_text=nullif(p_data->>'waybills',''),vessel=nullif(p_data->>'vessel',''),
  transport_text=nullif(p_data->>'transport',''),arrival_text=nullif(p_data->>'arrival','')
 WHERE id=p_shipment_id AND source_key='domestic_dispatch';
 IF NOT FOUND THEN RAISE EXCEPTION 'CATALOG_FORBIDDEN' USING ERRCODE='42501'; END IF;
END $$;

REVOKE ALL ON FUNCTION catalog.save_domestic_shipment_details(uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.save_domestic_shipment_details(uuid,jsonb) TO ice_p0_02_app_runner;

RESET ROLE;
