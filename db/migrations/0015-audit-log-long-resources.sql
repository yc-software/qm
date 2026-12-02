CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_long_resources ON public.audit_log USING btree (tenant_id, at DESC) WHERE octet_length(resource) > 2000;
