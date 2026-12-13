CREATE INDEX CONCURRENTLY IF NOT EXISTS participants_filed_by_principal ON participants (principal_id, session_id) WHERE folder IS NOT NULL;
