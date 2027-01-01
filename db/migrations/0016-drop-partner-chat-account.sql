-- The company link (tenant_external_orgs) is a workspace's only company id; partnerChatAccount was a second copy.
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS tenants_external_org_account ON tenants;
DROP TRIGGER IF EXISTS tenant_external_orgs_account ON tenant_external_orgs;
DROP FUNCTION IF EXISTS qm_external_org_account_check();
DROP FUNCTION IF EXISTS qm_external_org_account_differs(uuid);
DROP FUNCTION IF EXISTS qm_tenant_for_partner_chat(text);
DROP INDEX IF EXISTS tenants_partner_chat_account;
UPDATE tenants SET settings = settings - 'partnerChatAccount' WHERE settings ? 'partnerChatAccount';
