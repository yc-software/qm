SET LOCAL lock_timeout = '5s';

CREATE TABLE session_counts (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  sessions bigint NOT NULL
);

ALTER TABLE session_counts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON session_counts USING (tenant_id = qm_bound_tenant()) WITH CHECK (tenant_id = qm_bound_tenant());

CREATE FUNCTION adjust_session_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  total session_counts%ROWTYPE;
BEGIN
  FOR total IN
    INSERT INTO session_counts (tenant_id, sessions)
    SELECT tenant_id, CASE WHEN TG_OP = 'INSERT' THEN COUNT(*) ELSE -COUNT(*) END
      FROM changed GROUP BY tenant_id ORDER BY tenant_id
    ON CONFLICT (tenant_id) DO UPDATE SET sessions = session_counts.sessions + EXCLUDED.sessions
    RETURNING *
  LOOP
    IF total.sessions = 0 THEN
      DELETE FROM session_counts WHERE tenant_id = total.tenant_id;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER sessions_count AFTER INSERT ON sessions REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION adjust_session_count();
CREATE TRIGGER sessions_remove_count AFTER DELETE ON sessions REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION adjust_session_count();
