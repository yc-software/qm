CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_web_by_id ON sessions (id) WHERE surface = 'web';
