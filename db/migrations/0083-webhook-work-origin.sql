SET LOCAL lock_timeout = '5s';

ALTER TABLE public.cron_fires ADD COLUMN webhook_origin boolean NOT NULL DEFAULT false;
