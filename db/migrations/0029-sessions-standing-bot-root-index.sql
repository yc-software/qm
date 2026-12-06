CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS sessions_standing_bot_root ON sessions (tenant_id, persona_id, scope_id) WHERE bot_root_id = id;
