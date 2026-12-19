INSERT INTO audit_resources (tenant_id, action, resource)
SELECT DISTINCT tenant_id, action, resource FROM audit_log ORDER BY 1, 2, 3
ON CONFLICT DO NOTHING;

ANALYZE audit_resources;
