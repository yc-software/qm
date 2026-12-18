SET LOCAL lock_timeout = '5s';

CREATE TABLE audit_resources (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  action text NOT NULL,
  resource text NOT NULL
);

ALTER TABLE audit_resources ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_resources USING (tenant_id = qm_bound_tenant()) WITH CHECK (tenant_id = qm_bound_tenant());
CREATE UNIQUE INDEX audit_resources_compact ON audit_resources (tenant_id, action, resource) WHERE octet_length(action) + octet_length(resource) <= 2000;
CREATE INDEX audit_resources_by_action ON audit_resources (tenant_id, action);
CREATE INDEX audit_resources_long ON audit_resources (tenant_id, action, md5(resource)) WHERE octet_length(action) + octet_length(resource) > 2000;

CREATE FUNCTION remember_audit_resource() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit_resources (tenant_id, action, resource)
  SELECT DISTINCT tenant_id, action, resource FROM incoming i
  WHERE octet_length(action) + octet_length(resource) <= 2000 OR NOT EXISTS (
    SELECT FROM audit_resources r
    WHERE r.tenant_id = i.tenant_id AND r.action = i.action AND md5(r.resource) = md5(i.resource) AND r.resource = i.resource
      AND octet_length(r.action) + octet_length(r.resource) > 2000
  )
  ORDER BY 1, 2, 3
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

CREATE TRIGGER audit_resources_insert AFTER INSERT ON audit_log REFERENCING NEW TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION remember_audit_resource();
