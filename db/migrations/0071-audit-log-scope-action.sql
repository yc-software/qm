CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_by_scope_action ON audit_log (tenant_id, scope_label, action, at DESC, id DESC);
