CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_by_resource ON public.audit_log USING btree (tenant_id, resource text_pattern_ops) WHERE octet_length(resource) <= 2000;
