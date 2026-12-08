SET LOCAL lock_timeout = '5s';
ALTER TABLE items ADD COLUMN target_seq bigint;
ALTER TABLE items ADD CONSTRAINT items_target_seq_kind CHECK (target_seq IS NULL OR kind = 'Retraction') NOT VALID;
