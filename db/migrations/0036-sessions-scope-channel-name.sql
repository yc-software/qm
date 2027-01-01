CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_scope_channel_name ON sessions (tenant_id, scope_id, channel_name);
