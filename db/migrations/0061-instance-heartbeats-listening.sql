ALTER TABLE instance_heartbeats ADD COLUMN IF NOT EXISTS listening boolean DEFAULT false NOT NULL;
