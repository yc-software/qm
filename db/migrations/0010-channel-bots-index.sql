CREATE INDEX CONCURRENTLY IF NOT EXISTS channel_messages_bots_by_container ON channel_messages (org_id, container, surface, account, (COALESCE(bot_id, author_id)), ts) WHERE bot AND NOT self;
