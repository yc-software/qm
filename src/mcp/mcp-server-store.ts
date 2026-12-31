import { decryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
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

export type StoredMcpServer = McpServer & Partial<Record<`${(typeof SECRET_FIELDS)[number]}Enc`, string>>;

function writable(server: StoredMcpServer): McpServer {
  if (SECRET_FIELDS.some((field) => server[`${field}Enc`] !== undefined))
    throw new Error("Cannot replace sealed MCP credentials on this release");
  return server;
}

export function createMcpServerStore(backing: DurableMap<StoredMcpServer>, key: SecretKey): McpServerStore {
  const listeners = tenantListeners<[]>("mcp server change");
  const open = (stored: StoredMcpServer): McpServer => {
    const server = { ...stored };
    for (const field of SECRET_FIELDS) {
      const encrypted = stored[`${field}Enc`];
      if (encrypted === undefined) continue;
      if (stored[field] !== undefined) throw new Error("conflicting MCP credential fields");
      if (!encrypted.startsWith("v2:")) throw new Error("unsupported MCP credential format");
      server[field] = decryptSecret(encrypted, key);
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
      await backing.mutateMany([
        {
          id: server.id,
          apply: (current) => {
            if (current) writable(current);
            return server;
          },
        },
      ]);
      listeners.emit();
    },
    merge: async (id, patch) => {
      if (SECRET_FIELDS.some((field) => Object.hasOwn(patch, field)))
        await backing.update(id, (current) => ({ ...writable(current), ...patch }));
      else await backing.merge(id, patch);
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
