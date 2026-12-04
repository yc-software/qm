CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS sessions_standing_bot_root ON sessions (tenant_id, scope_id, persona_id) WHERE bot_root_id = id;
