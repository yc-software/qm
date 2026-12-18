CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_by_long_resource ON audit_log (tenant_id, action, md5(resource), at DESC, id DESC) WHERE octet_length(action) + octet_length(resource) > 2000;
