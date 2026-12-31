ALTER TABLE mcp_servers ADD CONSTRAINT mcp_servers_sealed_credentials
  CHECK (NOT json ?| ARRAY['bearerToken', 'clientSecret']);
