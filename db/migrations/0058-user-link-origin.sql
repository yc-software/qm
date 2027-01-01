ALTER TABLE public.user_links ADD COLUMN origin text CHECK (origin IN ('discord-settings'));
