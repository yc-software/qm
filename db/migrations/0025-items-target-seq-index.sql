CREATE INDEX CONCURRENTLY IF NOT EXISTS items_by_target_seq ON items (tenant_id, session_id, target_seq) WHERE target_seq IS NOT NULL;
