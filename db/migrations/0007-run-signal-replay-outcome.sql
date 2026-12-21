SET LOCAL lock_timeout = '5s';
ALTER TABLE run_signals ADD COLUMN IF NOT EXISTS replay_outcome jsonb;
