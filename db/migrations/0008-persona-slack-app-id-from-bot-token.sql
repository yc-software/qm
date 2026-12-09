WITH cleared AS (
  UPDATE slack_installation SET json = json - 'appId'
   WHERE json ? 'personaId' AND json ? 'appId' AND NOT json ? 'clientId'
  RETURNING tenant_id
)
UPDATE durable_map_versions SET v = v + 1
 WHERE tbl = 'slack_installation' AND tenant_id IN (SELECT tenant_id FROM cleared);
