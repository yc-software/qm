UPDATE public.idempotency
SET json = jsonb_set(json, '{host}', '"github.com"')
WHERE id LIKE 'chat-pr-%'
  AND json ? 'owner'
  AND json ? 'repo'
  AND NOT (json ? 'host');
