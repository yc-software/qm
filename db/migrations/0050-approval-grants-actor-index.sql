CREATE INDEX CONCURRENTLY IF NOT EXISTS approval_grants_actor
  ON public.approval_grants (tenant_id, actor_id);
