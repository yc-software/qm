SET LOCAL lock_timeout = '5s';

ALTER TABLE public.approval_grants
  ADD COLUMN session_id text GENERATED ALWAYS AS (json ->> 'sessionId') STORED,
  ADD COLUMN actor_id text GENERATED ALWAYS AS (
    CASE WHEN (json ->> 'actorId') ~ '[^\x01-\x7f]' THEN NULL ELSE lower(json ->> 'actorId') END
  ) STORED;
