SET LOCAL lock_timeout = '5s';
ALTER TABLE public.directory_groups ADD COLUMN IF NOT EXISTS observed_at bigint;
