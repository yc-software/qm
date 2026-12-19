SET LOCAL lock_timeout = '5s';

CREATE TABLE session_counts (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  sessions bigint NOT NULL
);

ALTER TABLE session_counts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON session_counts USING (tenant_id = qm_bound_tenant()) WITH CHECK (tenant_id = qm_bound_tenant());

CREATE FUNCTION adjust_session_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tenant uuid;
  remaining bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN tenant := NEW.tenant_id; ELSE tenant := OLD.tenant_id; END IF;
  INSERT INTO session_counts (tenant_id, sessions)
  VALUES (tenant, CASE WHEN TG_OP = 'INSERT' THEN 1 ELSE -1 END)
  ON CONFLICT (tenant_id) DO UPDATE SET sessions = session_counts.sessions + EXCLUDED.sessions
  RETURNING sessions INTO remaining;
  IF remaining = 0 THEN
    DELETE FROM session_counts WHERE tenant_id = tenant;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER sessions_count AFTER INSERT OR DELETE ON sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION adjust_session_count();
