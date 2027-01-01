SET LOCAL lock_timeout = '5s';
ALTER TABLE public.meetings ADD COLUMN IF NOT EXISTS check_in_slot integer DEFAULT 0 NOT NULL;
