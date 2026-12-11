CREATE INDEX CONCURRENTLY IF NOT EXISTS approval_grants_session
  ON public.approval_grants (tenant_id, (json ->> 'sessionId'));
