CREATE INDEX CONCURRENTLY IF NOT EXISTS watch_receipts_watch_run
  ON public.watch_receipts (tenant_id, watch_id, run_key)
  WHERE run_key IS NOT NULL;
