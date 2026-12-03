WITH changed AS (
  UPDATE crons SET json = json || '{"sharedOrigin":{},"enabled":false}'::jsonb
  WHERE json ? 'sharedFrom' OR json ? 'forkedAt'
  RETURNING tenant_id
)
UPDATE durable_map_versions SET v = v + 1
WHERE tbl = 'crons' AND tenant_id IN (SELECT tenant_id FROM changed);
