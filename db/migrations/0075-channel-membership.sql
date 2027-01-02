SET LOCAL lock_timeout = '5s';

ALTER TABLE channel_state
  ADD COLUMN internal_members jsonb,
  ADD COLUMN members_observed_at bigint;
