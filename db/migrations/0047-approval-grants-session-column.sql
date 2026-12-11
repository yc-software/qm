SET LOCAL lock_timeout = '5s';

ALTER TABLE public.approval_grants
  ADD COLUMN session_id text GENERATED ALWAYS AS (json ->> 'sessionId') STORED;
