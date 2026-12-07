SET ROLE ice_p0_02_owner;

CREATE TABLE IF NOT EXISTS catalog.integration_call (
  id uuid PRIMARY KEY,
  called_at timestamptz NOT NULL DEFAULT now(),
  protocol text NOT NULL CHECK (protocol IN ('rest', 'mcp')),
  source text NOT NULL CHECK (source IN ('management', 'external')),
  ice_code text CHECK (char_length(ice_code) BETWEEN 1 AND 50),
  page integer CHECK (page > 0),
  http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  error_code text CHECK (error_code ~ '^[a-zA-Z0-9_]{1,64}$'),
  matched integer CHECK (matched >= 0),
  returned integer CHECK (returned >= 0),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0)
);

CREATE INDEX IF NOT EXISTS integration_call_latest_idx
  ON catalog.integration_call (called_at DESC, id DESC);

ALTER TABLE catalog.integration_call ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.integration_call FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE catalog.integration_call
  FROM PUBLIC, ice_p0_02_app_runner, ice_p0_02_sync_runner, ice_p0_02_auth_runner;
GRANT SELECT, INSERT ON TABLE catalog.integration_call TO ice_p0_02_app_runner;

DROP POLICY IF EXISTS integration_call_admin_read ON catalog.integration_call;
CREATE POLICY integration_call_admin_read ON catalog.integration_call
  FOR SELECT TO ice_p0_02_app_runner USING (catalog.is_admin());

DROP POLICY IF EXISTS integration_call_server_insert ON catalog.integration_call;
CREATE POLICY integration_call_server_insert ON catalog.integration_call
  FOR INSERT TO ice_p0_02_app_runner
  WITH CHECK (
    (source = 'external' AND auth.uid() IS NOT NULL)
    OR (source = 'management' AND catalog.is_admin())
  );

RESET ROLE;
