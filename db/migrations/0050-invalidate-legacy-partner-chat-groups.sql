SET LOCAL lock_timeout = '5s';

WITH invalidated AS (
  UPDATE public.directory_groups
  SET roster_known = FALSE,
      observed_at = 0
  WHERE surface = 'partner-chat'
    AND observed_at IS NULL
  RETURNING tenant_id, org_id, group_id
)
DELETE FROM public.directory_group_members m
USING invalidated i
WHERE m.tenant_id = i.tenant_id
  AND m.org_id = i.org_id
  AND m.group_id = i.group_id;
