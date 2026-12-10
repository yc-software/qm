SET LOCAL lock_timeout = '5s';

ALTER TABLE public.directory_channels
  ADD COLUMN IF NOT EXISTS has_confirmed_external boolean DEFAULT false NOT NULL;

ALTER TABLE public.directory_groups
  ADD COLUMN IF NOT EXISTS has_confirmed_external boolean DEFAULT false NOT NULL;
