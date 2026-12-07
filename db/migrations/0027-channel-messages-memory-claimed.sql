SET LOCAL lock_timeout = '5s';

ALTER TABLE public.channel_messages
  ADD COLUMN IF NOT EXISTS memory_claimed boolean DEFAULT true NOT NULL;

CREATE OR REPLACE FUNCTION public.claim_passive_memory_tenants(p_org_id text)
RETURNS TABLE(tenant_id uuid, id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT DISTINCT cm.tenant_id, 'channel_messages'::text AS id
  FROM public.channel_messages cm
  WHERE cm.org_id = p_org_id
    AND cm.memory_claimed = FALSE
    AND cm.deleted = FALSE
    AND cm.handled = FALSE
    AND cm.self = FALSE
    AND cm.bot = FALSE
    AND cm.bot_id IS NULL
    AND cm.mentions_self = FALSE
    AND COALESCE(cm.subtype, '') IN ('', 'file_share', 'thread_broadcast')
    AND length(btrim(cm.text)) > 0
    AND cm.tenant_id IN (SELECT qm_serving_tenants());
$$;
