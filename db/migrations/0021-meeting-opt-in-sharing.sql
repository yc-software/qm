SET LOCAL lock_timeout = '5s';
ALTER TABLE public.meetings ADD COLUMN IF NOT EXISTS shared_at bigint;
