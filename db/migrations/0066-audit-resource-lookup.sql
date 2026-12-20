CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_by_resource ON audit_log (tenant_id, action, resource, at DESC, id DESC) WHERE octet_length(action) + octet_length(resource) <= 2000;
