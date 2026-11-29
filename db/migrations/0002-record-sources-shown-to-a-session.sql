SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN shown_sources text[] DEFAULT '{}'::text[] NOT NULL;
