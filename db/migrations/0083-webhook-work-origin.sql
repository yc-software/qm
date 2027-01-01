SET LOCAL lock_timeout = '5s';

INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'swarms', 1 FROM public.swarms
ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;

WITH RECURSIVE lineage AS (
  SELECT root.tenant_id, root.id AS swarm_id, root.origin, root.parent_session_id
    FROM public.swarms AS swarm
    JOIN public.sessions AS root ON root.tenant_id = swarm.tenant_id AND root.id = swarm.id
   UNION
  SELECT parent.tenant_id, child.swarm_id, parent.origin, parent.parent_session_id
    FROM lineage AS child
    JOIN public.sessions AS parent ON parent.tenant_id = child.tenant_id AND parent.id = child.parent_session_id
   WHERE child.origin = 'conversation'
)
UPDATE public.swarms AS swarm
   SET json = swarm.json || '{"webhookOrigin": true}'
  FROM lineage
 WHERE swarm.tenant_id = lineage.tenant_id
   AND swarm.id = lineage.swarm_id
   AND lineage.origin = 'webhook';

ALTER TABLE public.cron_fires ADD COLUMN webhook_origin boolean NOT NULL DEFAULT false;
