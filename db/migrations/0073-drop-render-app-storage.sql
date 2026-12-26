SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  legacy_apps text;
BEGIN
  SELECT string_agg(tenant_id::text || '/' || id, ', ' ORDER BY tenant_id, id) INTO legacy_apps
    FROM render_deploy_bodies
   WHERE json ?| ARRAY['serviceId', 'environmentId'];
  IF legacy_apps IS NOT NULL THEN
    RAISE EXCEPTION 'Stop core and run scripts/render-migrate-apps.ts --apply before upgrading; Render Web Service apps remain (tenant/app): %', legacy_apps;
  END IF;
END $$;

WITH migrated AS (
  UPDATE render_deploy_bodies
     SET json = (json - ARRAY['appRegion', 'pending'])
                - CASE WHEN json ? 'sandboxId' THEN ARRAY[]::text[] ELSE ARRAY['host', 'liveVersion'] END
   WHERE json ?| ARRAY['appRegion', 'pending']
      OR (NOT (json ? 'sandboxId') AND json ?| ARRAY['host', 'liveVersion'])
  RETURNING tenant_id
)
UPDATE durable_map_versions SET v = v + 1
 WHERE tbl = 'render_deploy_bodies' AND tenant_id IN (SELECT tenant_id FROM migrated);

DELETE FROM durable_map_versions WHERE tbl = 'render_app_storage';
DROP FUNCTION IF EXISTS claim_render_app_storage();
DROP FUNCTION IF EXISTS claim_render_app_storage_tenants();
DROP TABLE IF EXISTS render_app_storage;
