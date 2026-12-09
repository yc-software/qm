SET LOCAL lock_timeout = '5s';
SET LOCAL qm.migration_0038 = 'on';

CREATE OR REPLACE FUNCTION public.forbid_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF TG_TABLE_NAME = 'items' AND TG_OP = 'UPDATE' AND current_setting('qm.migration_0038', true) = 'on' THEN
       RETURN NEW;
     END IF;
     RAISE EXCEPTION '% on % is forbidden', TG_OP, TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
   END $$;

WITH latest_compactions AS (
  SELECT DISTINCT ON (c.tenant_id, c.session_id) c.tenant_id, c.session_id, c.seq, c.through_seq
  FROM public.items c
  WHERE c.kind = 'ContextCompaction'
    AND c.through_seq IS NOT NULL
    AND c.text IS NOT NULL
  ORDER BY c.tenant_id, c.session_id, c.seq DESC
),
cleared AS (
  UPDATE public.items i
  SET body = i.body - 'environment' - 'memoryRecall'
  FROM (
    SELECT i2.tenant_id, i2.session_id, i2.seq
    FROM public.items i2
    LEFT JOIN latest_compactions lc
      ON lc.tenant_id = i2.tenant_id AND lc.session_id = i2.session_id
    WHERE i2.kind IN ('UserMessage', 'SteeringMessage')
      AND i2.body ? 'environment'
      AND NOT (i2.body ? 'environmentLabels')
      AND i2.seq >= COALESCE(lc.through_seq + 1, 0)
      AND (
        position('Added to "Credentials' in i2.body ->> 'environment') > 0
        OR position('Added to "Who''s in this conversation"' in i2.body ->> 'environment') > 0
        OR position('Access request to ' in i2.body ->> 'environment') > 0
      )
  ) target
  WHERE i.tenant_id = target.tenant_id
    AND i.session_id = target.session_id
    AND i.seq = target.seq
  RETURNING i.tenant_id, i.session_id
)
DELETE FROM public.prompt_snapshots ps
USING (SELECT DISTINCT tenant_id, session_id FROM cleared) c
WHERE ps.tenant_id = c.tenant_id AND ps.id = c.session_id;

WITH latest_compactions AS (
  SELECT DISTINCT ON (c.tenant_id, c.session_id) c.tenant_id, c.session_id, c.seq, c.through_seq
  FROM public.items c
  WHERE c.kind = 'ContextCompaction'
    AND c.through_seq IS NOT NULL
    AND c.text IS NOT NULL
    AND (NOT (c.body ? 'environmentLabels') OR NOT (c.body ? 'lastUserAt'))
  ORDER BY c.tenant_id, c.session_id, c.seq DESC
),
carried AS (
  SELECT
    lc.tenant_id,
    lc.session_id,
    lc.seq,
    (
      SELECT jsonb_agg(jsonb_build_object('id', s.speaker_id, 'name', s.name) ORDER BY s.speaker_id, s.name)
      FROM (
        SELECT DISTINCT
          NULLIF(BTRIM(COALESCE(NULLIF(u.body ->> 'speakerId', ''), CASE WHEN u.hidden IS DISTINCT FROM true OR NULLIF(BTRIM(u.body ->> 'name'), '') IS NOT NULL THEN u.author END)), '') AS speaker_id,
          NULLIF(BTRIM(u.body ->> 'name'), '') AS name
        FROM public.items u
        WHERE u.tenant_id = lc.tenant_id
          AND u.session_id = lc.session_id
          AND u.seq <= lc.through_seq
          AND u.kind IN ('UserMessage', 'SteeringMessage')
          AND NOT (u.body @> '{"overheard":true}')
          AND NOT (u.body @> '{"slackReplyReceipt":true}')
      ) s
      WHERE s.speaker_id IS NOT NULL AND s.name IS NOT NULL
    ) AS speakers,
    (
      SELECT u.body -> 'screenedLabels'
      FROM public.items u
      WHERE u.tenant_id = lc.tenant_id
        AND u.session_id = lc.session_id
        AND u.seq <= lc.through_seq
        AND u.kind IN ('UserMessage', 'SteeringMessage')
        AND NOT (u.body @> '{"overheard":true}')
        AND u.body ? 'screenedLabels'
      ORDER BY u.seq DESC
      LIMIT 1
    ) AS screened,
    (
      SELECT MAX((EXTRACT(EPOCH FROM u.created_at) * 1000)::double precision)
      FROM public.items u
      WHERE u.tenant_id = lc.tenant_id
        AND u.session_id = lc.session_id
        AND u.seq <= lc.through_seq
        AND u.kind IN ('UserMessage', 'SteeringMessage')
        AND NOT (u.body @> '{"overheard":true}')
        AND NOT (u.body @> '{"slackReplyReceipt":true}')
    ) AS last_user_at
  FROM latest_compactions lc
)
UPDATE public.items i
SET body = i.body
  || CASE WHEN c.speakers IS NOT NULL AND NOT (i.body ? 'environmentLabels') THEN jsonb_build_object('environmentLabels', jsonb_build_object('speakers', c.speakers)) ELSE '{}'::jsonb END
  || CASE WHEN c.screened IS NOT NULL AND NOT (i.body ? 'screenedLabels') THEN jsonb_build_object('screenedLabels', c.screened) ELSE '{}'::jsonb END
  || CASE WHEN c.last_user_at IS NOT NULL AND NOT (i.body ? 'lastUserAt') THEN jsonb_build_object('lastUserAt', c.last_user_at) ELSE '{}'::jsonb END
FROM carried c
WHERE i.tenant_id = c.tenant_id
  AND i.session_id = c.session_id
  AND i.seq = c.seq
  AND (
    (c.speakers IS NOT NULL AND NOT (i.body ? 'environmentLabels'))
    OR (c.screened IS NOT NULL AND NOT (i.body ? 'screenedLabels'))
    OR (c.last_user_at IS NOT NULL AND NOT (i.body ? 'lastUserAt'))
  );

CREATE OR REPLACE FUNCTION public.forbid_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     RAISE EXCEPTION '% on % is forbidden', TG_OP, TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
   END $$;
