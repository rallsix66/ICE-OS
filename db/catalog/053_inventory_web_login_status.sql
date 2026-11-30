-- Record a browser-verified web login independently of the inventory worker.
SET ROLE ice_p0_02_owner;

CREATE OR REPLACE FUNCTION catalog.confirm_inventory_web_login(p_account_label text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid;
  v_account uuid;
BEGIN
  v_actor := catalog.require_admin();

  UPDATE catalog.inventory_source_account AS a
  SET status = 'active', last_login_ok_at = now(), last_login_check_at = now(), updated_at = now()
  WHERE a.id = catalog.inventory_bound_account_id()
    AND a.source_system = 'bigseller'
    AND a.status IN ('needs_login', 'active')
    AND btrim(a.account_label) = p_account_label
  RETURNING a.id INTO v_account;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVENTORY_WEB_LOGIN_ACCOUNT_CHANGED' USING ERRCODE = '42501';
  END IF;

  PERFORM catalog.inventory_audit_write(
    v_actor, 'confirm_inventory_web_login', v_account::text,
    jsonb_build_object('status', 'active')
  );
END $$;

REVOKE ALL ON FUNCTION catalog.confirm_inventory_web_login(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalog.confirm_inventory_web_login(text) TO ice_p0_02_app_runner;

RESET ROLE;
