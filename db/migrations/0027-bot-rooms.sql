SET LOCAL lock_timeout = '5s';
ALTER TABLE public.sessions ADD COLUMN bot_root_id text;
ALTER TABLE public.sessions ADD CONSTRAINT sessions_bot_root_shape CHECK (((bot_root_id IS DISTINCT FROM id) OR ((persona_id IS NOT NULL) AND (parent_session_id IS NULL)))) NOT VALID;
ALTER TABLE public.sessions ADD CONSTRAINT sessions_bot_root_id_fkey FOREIGN KEY (tenant_id, bot_root_id) REFERENCES public.sessions(tenant_id, id) ON DELETE CASCADE NOT VALID;
