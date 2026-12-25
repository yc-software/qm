import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  type SecretKey,
} from "../connectors/connector-client-store.ts";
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

function mapSecrets<T extends Partial<McpServer>>(server: T, each: (secret: string) => string): T {
  const out = { ...server };
  for (const field of SECRET_FIELDS) {
    const value = out[field];
    if (typeof value === "string") out[field] = each(value);
  }
  return out;
}

export async function sealPlaintextMcpSecrets(backing: DurableMap<McpServer>, key: SecretKey): Promise<void> {
  const sealPlain = (server: McpServer) =>
    mapSecrets(server, (s) => (isEncryptedSecret(s) ? s : encryptSecret(s, key)));
  await claimThenBind(backing.claimTenants, async () => {
    for (const [id, stored] of await backing.entries())
      if (SECRET_FIELDS.some((field) => stored[field] !== undefined && !isEncryptedSecret(stored[field])))
        await backing.update(id, sealPlain);
  });
}

export function createMcpServerStore(backing: DurableMap<McpServer>, key: SecretKey): McpServerStore {
  const listeners = tenantListeners<[]>("mcp server change");
  const seal = <T extends Partial<McpServer>>(server: T): T => mapSecrets(server, (s) => encryptSecret(s, key));
  const open = (server: McpServer): McpServer =>
    mapSecrets(server, (s) => (isEncryptedSecret(s) ? decryptSecret(s, key) : s));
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
      await backing.put(server.id, seal(server));
      listeners.emit();
    },
    merge: async (id, patch) => {
      await backing.merge(id, seal(patch));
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
