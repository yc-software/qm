CREATE INDEX CONCURRENTLY IF NOT EXISTS items_mentions ON public.items USING btree (tenant_id, session_id, created_at) WHERE (body ? 'mentions');
