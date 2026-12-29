import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { tenantListeners } from "../tenants/cache.ts";
import { claimThenBind } from "../tenants/claim.ts";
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

export type StoredMcpServer = McpServer & Partial<Record<`${(typeof SECRET_FIELDS)[number]}Enc`, string>>;

function seal<T extends Partial<McpServer>>(server: T, key: SecretKey): T {
  const out: T & Partial<StoredMcpServer> = { ...server };
  for (const field of SECRET_FIELDS) {
    if (!Object.hasOwn(server, field)) continue;
    const value = server[field];
    out[`${field}Enc`] = value === undefined ? undefined : encryptSecret(value, key);
    out[field] = undefined;
  }
  return out;
}

export async function sealPlaintextMcpSecrets(backing: DurableMap<StoredMcpServer>, key: SecretKey): Promise<void> {
  await claimThenBind(backing.claimTenants, async () => {
    for (const [id, stored] of await backing.entries())
      if (SECRET_FIELDS.some((field) => stored[field] !== undefined))
        await backing.update(id, (current) => seal(current, key));
  });
}

export function createMcpServerStore(backing: DurableMap<StoredMcpServer>, key: SecretKey): McpServerStore {
  const listeners = tenantListeners<[]>("mcp server change");
  const open = (stored: StoredMcpServer): McpServer => {
    const server = { ...stored };
    for (const field of SECRET_FIELDS) {
      const encrypted = stored[`${field}Enc`];
      if (encrypted !== undefined) server[field] = decryptSecret(encrypted, key);
      delete server[`${field}Enc`];
    }
    return server;
  };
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
