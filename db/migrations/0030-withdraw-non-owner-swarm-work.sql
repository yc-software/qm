-- Workers in a swarm a person started run as that person, and now only that person may direct them.
-- Withdraw what other participants sent into such swarms before then: fail its unstarted runs with the reason,
-- keeping their requests, fail its undelivered notifications, and withhold its text from the workers that read
-- the swarm.
UPDATE runs SET status = 'failed', finished_at = (extract(epoch FROM now()) * 1000)::bigint,
  result = jsonb_build_object('status', 'failed', 'sessionId', runs.session_id,
    'reason', 'withdrawn: another participant sent this before only the person who started the swarm could direct it')::text
FROM swarms, jsonb_array_elements(swarms.json -> 'messages') AS message, jsonb_object_keys(message -> 'notifications') AS recipient
WHERE runs.tenant_id = swarms.tenant_id
  AND runs.status = 'pending'
  AND runs.idempotency_key = 'swarm:' || (message ->> 'id') || ':' || recipient
  AND swarms.json -> 'template' ->> 'botActor' IS DISTINCT FROM 'true'
  AND message ->> 'actorId' IS DISTINCT FROM swarms.json ->> 'ownerId';

WITH withdrawn AS (
  SELECT swarms.tenant_id, swarms.id, jsonb_agg(
    CASE WHEN message ->> 'actorId' IS DISTINCT FROM swarms.json ->> 'ownerId' THEN
      (message - 'goal') || jsonb_build_object(
        'textJson', to_jsonb('Withheld: another participant sent this before only the person who started the swarm could direct it.'::text)::text,
        'notifications', COALESCE((
          SELECT jsonb_object_agg(recipient, CASE WHEN notification ->> 'state' IN ('pending', 'mailbox', 'queued')
            THEN notification || '{"state": "failed"}' ELSE notification END)
          FROM jsonb_each(message -> 'notifications') AS n(recipient, notification)
        ), '{}'::jsonb))
    ELSE message END ORDER BY position) AS messages
  FROM swarms, jsonb_array_elements(swarms.json -> 'messages') WITH ORDINALITY AS m(message, position)
  WHERE swarms.json -> 'template' ->> 'botActor' IS DISTINCT FROM 'true'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(swarms.json -> 'messages') AS other
      WHERE other ->> 'actorId' IS DISTINCT FROM swarms.json ->> 'ownerId'
    )
  GROUP BY swarms.tenant_id, swarms.id
)
UPDATE swarms SET json = swarms.json || jsonb_build_object(
  'messages', withdrawn.messages,
  'pending', (swarms.json ->> 'pending')::boolean AND (
    EXISTS (
      SELECT 1 FROM jsonb_array_elements(swarms.json -> 'members') AS member
      WHERE member ->> 'state' = 'reserved' OR (member ->> 'cleanupPending')::boolean
    ) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(withdrawn.messages) AS message, jsonb_each(message -> 'notifications') AS n(recipient, notification)
      WHERE notification ->> 'state' = 'pending'
    )
  )
)
FROM withdrawn
WHERE swarms.tenant_id = withdrawn.tenant_id AND swarms.id = withdrawn.id;
