SET LOCAL lock_timeout = '5s';
ALTER TABLE public.decision_rules ADD COLUMN IF NOT EXISTS scopes text[];
