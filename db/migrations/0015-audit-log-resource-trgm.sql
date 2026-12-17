CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_resource_trgm ON public.audit_log USING gin (tenant_id, resource public.gin_trgm_ops);
