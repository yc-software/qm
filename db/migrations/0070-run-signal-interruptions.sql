CREATE INDEX CONCURRENTLY IF NOT EXISTS run_signals_interruptions
  ON public.run_signals (tenant_id, created_at, run_id)
  WHERE kind <> 'client_result';
