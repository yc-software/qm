CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliveries_delivered_target
  ON public.deliveries (tenant_id, (destination ->> 'target'))
  WHERE delivered_at IS NOT NULL AND provenance IS NOT NULL;
