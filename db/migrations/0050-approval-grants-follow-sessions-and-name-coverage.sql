DELETE FROM approval_grants g
WHERE g.json ->> 'scope' = 'session'
  AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.tenant_id = g.tenant_id AND s.id = g.json ->> 'sessionId');

UPDATE approval_grants
SET json = jsonb_set(
  json,
  '{command}',
  to_jsonb(
    CASE
      WHEN json ->> 'approvalKey' LIKE 'security-screen:%'
        THEN 'Messages the security screen flags on ' || substr(json ->> 'approvalKey', 17)
      WHEN json ->> 'approvalKey' LIKE 'tool:%'
        THEN 'Every ' || replace(substr(json ->> 'approvalKey', 6), ':', ' ') || ' call'
      ELSE 'Commands matching ' || (json ->> 'approvalKey')
    END
  )
)
WHERE json ->> 'approvalKey' IS NOT NULL
  AND json ->> 'approvalKey' NOT LIKE 'tool-grant:%';

UPDATE approval_grants
SET json = json || jsonb_build_object('approvalKey', json ->> 'command')
WHERE NOT json ? 'approvalKey';

UPDATE approvals
SET json = json || '{"grantModes": {"session": false, "always": false}}'::jsonb
WHERE NOT json ? 'grant';
