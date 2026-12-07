CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_messages_unclaimed_memory_latest
  ON public.channel_messages (tenant_id, org_id, surface, account, container, GREATEST(COALESCE(edited_at, 0), created_at) DESC)
  WHERE memory_claimed = FALSE
    AND deleted = FALSE
    AND handled = FALSE
    AND self = FALSE
    AND bot = FALSE
    AND bot_id IS NULL
    AND mentions_self = FALSE
    AND COALESCE(subtype, '') IN ('', 'file_share', 'thread_broadcast')
    AND length(btrim(text)) > 0;
