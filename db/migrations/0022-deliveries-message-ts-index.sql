CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliveries_message_ts ON deliveries (tenant_id, message_ts) WHERE message_ts IS NOT NULL;
