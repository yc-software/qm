CREATE INDEX CONCURRENTLY IF NOT EXISTS participants_by_tenant_principal ON participants (tenant_id, principal_id);
