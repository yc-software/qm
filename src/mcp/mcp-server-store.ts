import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { MigrationPreparations } from "../persistence/pg-pool.ts";
import { jsonbStringify } from "../util/text.ts";
import { tenantListeners } from "../tenants/cache.ts";
import type { AttestAudience } from "../directory/person.ts";
import type { McpRemoteTool } from "./mcp-client.ts";

export type McpServerAuthMode = "none" | "bearer" | "client-credentials" | "oauth-user" | "organization";

export type McpApprovalPolicy = "annotations" | "all" | "none";

export interface McpServerApp {
  toolkit: string;
  name: string;
  connectUrl: string;
}

export interface McpServer {
  id: string;
  name: string;
  url: string;
  auth: McpServerAuthMode;
  credentialScope?: "shared" | "per-user";
  credentialHost?: string;
  credentialAccountType?: "default" | "personal" | "company";
  bearerToken?: string;
  clientId?: string;
  clientSecret?: string;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthScopes?: string[];
  tools?: McpRemoteTool[];
  about?: string;
  instructions?: string;
  approval?: McpApprovalPolicy;
  catalog?: boolean;
  attestActor?: boolean;
  attestAudience?: AttestAudience;
  apps?: McpServerApp[];
  readOnly: boolean;
  enabled: boolean;
  updatedAt: number;
  updatedBy: string;
}

const ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;

export function isValidMcpServerId(id: string): boolean {
  return ID_PATTERN.test(id);
}

export interface McpServerStore {
  list(): Promise<McpServer[]>;
  get(id: string): Promise<McpServer | null>;
  put(server: McpServer): Promise<void>;
  merge(id: string, patch: Partial<McpServer>): Promise<void>;
  delete(id: string): Promise<void>;
  onChange(listener: () => void): () => void;
  version(): Promise<string>;
}

const SECRET_FIELDS = ["bearerToken", "clientSecret"] as const;

type McpSecrets = Pick<McpServer, (typeof SECRET_FIELDS)[number]>;
type Sealed<T> = Omit<T, keyof McpSecrets> & { [F in keyof McpSecrets as `${F}Enc`]: string };

export type StoredMcpServer = Sealed<McpServer>;

function seal<T extends McpSecrets>(server: T, key: SecretKey): Sealed<T> {
  const { bearerToken, clientSecret, ...rest } = server;
  const encrypt = (secret?: string) => (secret === undefined ? undefined : encryptSecret(secret, key));
  return {
    ...rest,
    ...(Object.hasOwn(server, "bearerToken") ? { bearerTokenEnc: encrypt(bearerToken) } : {}),
    ...(Object.hasOwn(server, "clientSecret") ? { clientSecretEnc: encrypt(clientSecret) } : {}),
  };
}

export function mcpCredentialMigration(key: SecretKey): MigrationPreparations {
  return {
    "migrations/0082-seal-mcp-credentials": async (client) => {
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("LOCK TABLE mcp_servers IN ACCESS EXCLUSIVE MODE");
      const { rows } = await client.query<{ tenant_id: string; id: string; secrets: McpSecrets }>(
        `SELECT tenant_id, id, (SELECT jsonb_object_agg(key, value) FROM jsonb_each_text(json)
            WHERE key = ANY($1::text[]) AND value IS NOT NULL) AS secrets
           FROM mcp_servers WHERE json ?| $1::text[]`,
        [SECRET_FIELDS],
      );
      await client.query(
        `UPDATE mcp_servers m SET json = (m.json - $1::text[]) || sealed.secrets
           FROM jsonb_to_recordset($2::jsonb) AS sealed(tenant_id uuid, id text, secrets jsonb)
          WHERE m.tenant_id = sealed.tenant_id AND m.id = sealed.id`,
        [SECRET_FIELDS, jsonbStringify(rows.map((row) => ({ ...row, secrets: seal(row.secrets ?? {}, key) })))],
      );
    },
  };
}

export function createMcpServerStore(backing: DurableMap<StoredMcpServer>, key: SecretKey): McpServerStore {
  const listeners = tenantListeners<[]>("mcp server change");
  const decrypt = (secret: string) => {
    if (!secret.startsWith("v2:")) throw new Error("unsupported MCP credential format");
    return decryptSecret(secret, key);
  };
  const open = ({ bearerTokenEnc, clientSecretEnc, ...server }: StoredMcpServer): McpServer => ({
    ...server,
    ...(bearerTokenEnc === undefined ? {} : { bearerToken: decrypt(bearerTokenEnc) }),
    ...(clientSecretEnc === undefined ? {} : { clientSecret: decrypt(clientSecretEnc) }),
  });
  return {
    async list() {
      const entries = await backing.entries();
      return entries.map(([, v]) => open(v)).sort((a, b) => a.id.localeCompare(b.id));
    },
    get: async (id) => {
      const server = await backing.get(id);
      return server && open(server);
    },
    put: async (server) => {
      await backing.put(server.id, seal(server, key));
      listeners.emit();
    },
    merge: async (id, patch) => {
      await backing.merge(id, seal(patch, key));
      listeners.emit();
    },
    delete: async (id) => {
      await backing.delete(id);
      listeners.emit();
    },
    onChange: (listener) => listeners.add(listener),
    version: () => backing.version(),
  };
}
