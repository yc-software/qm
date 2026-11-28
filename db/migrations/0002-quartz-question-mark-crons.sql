WITH fixed AS (
  UPDATE crons
     SET json = jsonb_set(json - 'nextFireAt', '{schedule,cron}', to_jsonb(replace(json #>> '{schedule,cron}', '?', '*')))
   WHERE strpos(json #>> '{schedule,cron}', '?') > 0
  RETURNING tenant_id
)
UPDATE durable_map_versions SET v = v + 1
 WHERE tbl = 'crons' AND tenant_id IN (SELECT tenant_id FROM fixed);
