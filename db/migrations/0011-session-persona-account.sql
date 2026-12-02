SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN persona_account text;
