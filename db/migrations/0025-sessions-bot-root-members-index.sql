CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_by_bot_root ON sessions (tenant_id, bot_root_id) WHERE bot_root_id IS NOT NULL;
