SET LOCAL lock_timeout = '5s';
ALTER TABLE public.sessions VALIDATE CONSTRAINT sessions_bot_root_shape;
ALTER TABLE public.sessions VALIDATE CONSTRAINT sessions_bot_root_id_fkey;
