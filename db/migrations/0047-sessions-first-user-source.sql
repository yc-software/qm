SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN first_user_source jsonb;
ALTER TABLE sessions ADD CONSTRAINT sessions_first_user_source_client CHECK (first_user_source->'client' IS NULL OR first_user_source->>'surface' = 'web') NOT VALID;
