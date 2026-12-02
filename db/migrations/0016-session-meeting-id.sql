SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN meeting_id uuid;
