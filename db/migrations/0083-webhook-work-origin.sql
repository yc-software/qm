SET LOCAL lock_timeout = '5s';

WITH updated AS (
  UPDATE public.swarms AS swarm
     SET json = jsonb_set(swarm.json, '{webhookOrigin}', 'true'::jsonb)
    FROM public.sessions AS root
   WHERE swarm.tenant_id = root.tenant_id
     AND swarm.id = root.id
     AND root.origin = 'webhook'
     AND swarm.json -> 'webhookOrigin' IS DISTINCT FROM 'true'::jsonb
  RETURNING swarm.tenant_id
)
INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'swarms', 1 FROM updated
ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;

ALTER TABLE public.cron_fires ADD COLUMN webhook_origin boolean NOT NULL DEFAULT false;
