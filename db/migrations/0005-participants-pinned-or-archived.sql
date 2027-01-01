CREATE INDEX CONCURRENTLY IF NOT EXISTS participants_pinned_or_archived_by_principal ON participants (principal_id, session_id) WHERE pinned OR archived;
