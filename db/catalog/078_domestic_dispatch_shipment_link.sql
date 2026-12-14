SET ROLE ice_p0_02_owner;

CREATE FUNCTION catalog.read_shipment_dispatch_order(p_shipment_id uuid) RETURNS uuid
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM catalog.require_admin();
 RETURN (SELECT o.id FROM catalog.scm_dispatch_order o WHERE o.synced_shipment_id=p_shipment_id);
END $$;

REVOKE ALL ON FUNCTION catalog.read_shipment_dispatch_order(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.read_shipment_dispatch_order(uuid) TO ice_p0_02_app_runner;

RESET ROLE;
