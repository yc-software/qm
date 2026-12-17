SET LOCAL lock_timeout = '5s';
SET LOCAL qm.migration_0040 = 'on';

DO $$
BEGIN
  IF current_setting('qm.migration_0040', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'migration 0040 must run inside a transaction';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.forbid_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF TG_TABLE_NAME = 'items' AND TG_OP = 'UPDATE' AND current_setting('qm.migration_0040', true) = 'on' THEN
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
  SET body = i.body - 'environment' - 'memoryRecall' - 'conversationHeader' - 'appSource'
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
        OR position('Removed all of "Credentials' in i2.body ->> 'environment') > 0
        OR position('Removed entries from "Credentials' in i2.body ->> 'environment') > 0
        OR position('Added to "Who''s in this conversation"' in i2.body ->> 'environment') > 0
        OR position('Access request to ' in i2.body ->> 'environment') > 0
        OR position('Joined: ' in i2.body ->> 'environment') > 0
        OR position('Left: ' in i2.body ->> 'environment') > 0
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
  SELECT DISTINCT ON (c.tenant_id, c.session_id) c.tenant_id, c.session_id, c.seq, c.through_seq, c.body
  FROM public.items c
  WHERE c.kind = 'ContextCompaction'
    AND c.through_seq IS NOT NULL
    AND c.text IS NOT NULL
  ORDER BY c.tenant_id, c.session_id, c.seq DESC
),
pending_compactions AS (
  SELECT tenant_id, session_id, seq, through_seq
  FROM latest_compactions
  WHERE NOT (body ? 'environmentLabels') OR NOT (body ? 'lastUserAt')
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
          NULLIF(BTRIM(COALESCE(NULLIF(BTRIM(u.body ->> 'speakerId'), ''), CASE WHEN u.hidden IS DISTINCT FROM true OR NULLIF(BTRIM(u.body ->> 'name'), '') IS NOT NULL THEN u.author END)), '') AS speaker_id,
          NULLIF(BTRIM(u.body ->> 'name'), '') AS name
        FROM public.items u
        WHERE u.tenant_id = lc.tenant_id
          AND u.session_id = lc.session_id
          AND u.seq <= lc.through_seq
          AND u.kind IN ('UserMessage', 'SteeringMessage')
          AND NOT (u.body @> '{"overheard":true}')
          AND NOT (u.body @> '{"slackReplyReceipt":true}')
        UNION
        SELECT DISTINCT
          NULLIF(BTRIM(el ->> 'id'), '') AS speaker_id,
          NULLIF(BTRIM(el ->> 'name'), '') AS name
        FROM public.items u
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(u.body -> 'environmentLabels' -> 'speakers') = 'array'
            THEN u.body -> 'environmentLabels' -> 'speakers'
            ELSE '[]'::jsonb END
        ) el
        WHERE u.tenant_id = lc.tenant_id
          AND u.session_id = lc.session_id
          AND (
            (u.kind IN ('UserMessage', 'SteeringMessage') AND u.seq <= lc.through_seq AND NOT (u.body @> '{"overheard":true}') AND NOT (u.body @> '{"slackReplyReceipt":true}'))
            OR (u.kind = 'ContextCompaction' AND u.seq < lc.seq)
          )
      ) s
      WHERE s.speaker_id IS NOT NULL AND s.name IS NOT NULL
    ) AS speakers,
    (
      SELECT jsonb_agg(jsonb_build_object('id', c.cred_id, 'ownerId', c.owner_id, 'label', c.label) ORDER BY c.cred_id, c.label)
      FROM (
        SELECT DISTINCT
          NULLIF(BTRIM(el ->> 'id'), '') AS cred_id,
          NULLIF(BTRIM(el ->> 'ownerId'), '') AS owner_id,
          NULLIF(BTRIM(el ->> 'label'), '') AS label
        FROM public.items u
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(u.body -> 'environmentLabels' -> 'credentials') = 'array'
            THEN u.body -> 'environmentLabels' -> 'credentials'
            ELSE '[]'::jsonb END
        ) el
        WHERE u.tenant_id = lc.tenant_id
          AND u.session_id = lc.session_id
          AND (
            (u.kind IN ('UserMessage', 'SteeringMessage') AND u.seq <= lc.through_seq AND NOT (u.body @> '{"overheard":true}') AND NOT (u.body @> '{"slackReplyReceipt":true}'))
            OR (u.kind = 'ContextCompaction' AND u.seq < lc.seq)
          )
      ) c
      WHERE c.cred_id IS NOT NULL AND c.owner_id IS NOT NULL AND c.label IS NOT NULL
    ) AS credentials,
    (
      SELECT MAX(ts)
      FROM (
        SELECT (EXTRACT(EPOCH FROM u.created_at) * 1000)::double precision AS ts
        FROM public.items u
        WHERE u.tenant_id = lc.tenant_id
          AND u.session_id = lc.session_id
          AND u.seq <= lc.through_seq
          AND u.kind IN ('UserMessage', 'SteeringMessage')
          AND NOT (u.body @> '{"overheard":true}')
          AND NOT (u.body @> '{"slackReplyReceipt":true}')
        UNION ALL
        SELECT (u.body ->> 'lastUserAt')::double precision AS ts
        FROM public.items u
        WHERE u.tenant_id = lc.tenant_id
          AND u.session_id = lc.session_id
          AND u.kind = 'ContextCompaction'
          AND u.seq < lc.seq
          AND jsonb_typeof(u.body -> 'lastUserAt') = 'number'
      ) t
    ) AS last_user_at
  FROM pending_compactions lc
),
shaped AS (
  SELECT
    tenant_id,
    session_id,
    seq,
    NULLIF(jsonb_strip_nulls(jsonb_build_object('speakers', speakers, 'credentials', credentials)), '{}'::jsonb) AS env_labels,
    last_user_at
  FROM carried
)
UPDATE public.items i
SET body = i.body
  || CASE WHEN c.env_labels IS NOT NULL AND NOT (i.body ? 'environmentLabels') THEN jsonb_build_object('environmentLabels', c.env_labels) ELSE '{}'::jsonb END
  || CASE WHEN c.last_user_at IS NOT NULL AND NOT (i.body ? 'lastUserAt') THEN jsonb_build_object('lastUserAt', c.last_user_at) ELSE '{}'::jsonb END
FROM shaped c
WHERE i.tenant_id = c.tenant_id
  AND i.session_id = c.session_id
  AND i.seq = c.seq
  AND (
    (c.env_labels IS NOT NULL AND NOT (i.body ? 'environmentLabels'))
    OR (c.last_user_at IS NOT NULL AND NOT (i.body ? 'lastUserAt'))
  );

CREATE OR REPLACE FUNCTION public.forbid_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     RAISE EXCEPTION '% on % is forbidden', TG_OP, TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
   END $$;
