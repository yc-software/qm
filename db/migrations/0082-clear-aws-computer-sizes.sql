WITH cleared AS (
  UPDATE public.sandbox_resources
  SET json = (json - 'memoryGb') #- '{spec,cpus}' #- '{spec,memoryMb}' #- '{spec,diskGb}'
  WHERE json->>'backend' = 'aws'
    AND (json->'spec' ?| ARRAY['cpus', 'memoryMb', 'diskGb'] OR json ? 'memoryGb')
  RETURNING tenant_id
)
INSERT INTO public.durable_map_versions (tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'sandbox_resources', 1 FROM cleared
ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;
