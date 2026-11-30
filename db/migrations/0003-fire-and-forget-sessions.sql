SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN fire_and_forget boolean DEFAULT false NOT NULL;
