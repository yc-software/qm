-- Built-in skills are served from the deployment's shared catalog. Unedited per-tenant copies written by
-- older cores shadow it, so tenants kept reading stale built-in instructions; drop them again.
DELETE FROM skills WHERE json ->> 'createdBy' IN ('system:skills-seed', 'system:plugin-skills', 'system:deployment-layer')
  AND (json ->> 'status' = 'published' OR json ->> 'createdBy' = 'system:deployment-layer')
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(json -> 'approvals', '[]')) AS a(v) WHERE a.v NOT LIKE 'system:%');
