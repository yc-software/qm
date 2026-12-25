CREATE INDEX CONCURRENTLY IF NOT EXISTS items_call_lookup ON public.items (tenant_id, session_id, md5(call_id)) WHERE call_id IS NOT NULL;
