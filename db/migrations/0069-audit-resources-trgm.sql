CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_resources_trgm ON audit_resources USING gin (resource gin_trgm_ops);
