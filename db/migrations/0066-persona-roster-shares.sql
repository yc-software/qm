SET LOCAL lock_timeout = '5s';

ALTER TABLE public.persona_access ADD COLUMN roster_bound boolean DEFAULT false NOT NULL;
