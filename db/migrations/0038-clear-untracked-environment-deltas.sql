SET LOCAL lock_timeout = '5s';

ALTER TABLE public.items DISABLE TRIGGER items_append_only;

WITH cleared AS (
  UPDATE public.items i
  SET body = i.body - 'environment' - 'memoryRecall'
  WHERE i.kind IN ('UserMessage', 'SteeringMessage')
    AND i.body ? 'environment'
    AND NOT (i.body ? 'environmentLabels')
    AND i.seq >= COALESCE((
      SELECT c.through_seq + 1
      FROM public.items c
      WHERE c.tenant_id = i.tenant_id
        AND c.session_id = i.session_id
        AND c.kind = 'ContextCompaction'
        AND c.through_seq IS NOT NULL
        AND c.text IS NOT NULL
      ORDER BY c.seq DESC
      LIMIT 1
    ), 0)
    AND (
      position('Added to "Credentials' in i.body ->> 'environment') > 0
      OR position('Added to "Who''s in this conversation"' in i.body ->> 'environment') > 0
      OR position('Access request to ' in i.body ->> 'environment') > 0
    )
  RETURNING i.tenant_id, i.session_id
)
DELETE FROM public.prompt_snapshots ps
USING (SELECT DISTINCT tenant_id, session_id FROM cleared) c
WHERE ps.tenant_id = c.tenant_id AND ps.id = c.session_id;

ALTER TABLE public.items ENABLE TRIGGER items_append_only;
