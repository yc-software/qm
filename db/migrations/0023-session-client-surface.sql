SET LOCAL lock_timeout = '5s';
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS client_surface text;
