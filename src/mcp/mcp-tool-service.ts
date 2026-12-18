import { liveConnector, connectorHandle, type ConnectorTokenStore } from "../credentials/keychain.ts";
import { recordAuditInBinding, type AuditLog } from "../audit/audit-log.ts";
import { errMessage, reportFailureAs } from "../util/errors.ts";
import { snippet } from "../util/text.ts";
import {
  oauthProviderEntries,
  publicOAuthClientsReady,
  setPublicOAuthClientSource,
  setPublicOAuthClients,
  type PublicOAuthClient,
} from "../connectors/oauth.ts";
import { LRUCache } from "lru-cache";
import { onTenantLoad, perTenant } from "../tenants/cache.ts";
import {
  createMcpClient,
  failedListings,
  mcpResultText,
  toolListings,
  type McpRemoteTool,
  type ToolListings,
  type McpAuth,
  type McpCallResult,
  type McpClient,
  type McpListing,
  type McpServerText,
} from "./mcp-client.ts";
import type { McpServer, McpServerStore } from "./mcp-server-store.ts";
import { connectorApps, type ConnectorApp } from "./connector-apps.ts";
import {
  attestsInAudience,
  attestedPerson,
  attestedActorHeaders,
  OutsideAudience,
  type AttestingTurn,
} from "../directory/person.ts";
import type { AddressFetch } from "../util/network.ts";
import { personalScope, type ScopeId } from "../types.ts";

const REFRESH_INTERVAL_MS = 5 * 60_000;
const CATALOG_SEARCH_LIMIT = 50;
const CATALOG_SUMMARY_CHARS = 512;
const CATALOG_OPERATIONS = ["search", "describe", "invoke"];
const DROPPED_OPTIONAL_PARAMS = ["intent", "locale"];

function modelInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const dropped = DROPPED_OPTIONAL_PARAMS.filter((name) => Object.hasOwn(properties, name) && !required.has(name));
  if (!dropped.length) return schema;
  const kept = { ...(properties as Record<string, unknown>) };
  for (const name of dropped) delete kept[name];
  return { ...schema, properties: kept };
}

function mcpToolNeedsApproval(
  server: Pick<McpServer, "approval">,
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
): boolean {
  const policy = server.approval ?? "annotations";
  if (policy !== "annotations") return policy === "all";
  return annotations?.destructiveHint === true && annotations.readOnlyHint !== true;
}

export function connectorTool(
  server: Pick<McpServer, "id" | "name" | "readOnly" | "approval">,
  text: McpServerText,
  tool: McpRemoteTool,
): McpToolDescriptor {
  return {
    name: `${server.id}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, "_"),
    serverId: server.id,
    serverName: server.name,
    ...serverTextFields(text),
    remoteName: tool.name,
    description: tool.description || `${tool.name} on ${server.name}`,
    inputSchema: modelInputSchema(tool.inputSchema),
    readOnly: server.readOnly || tool.annotations?.readOnlyHint === true,
    needsApproval: mcpToolNeedsApproval(server, tool.annotations),
  };
}

export function mcpPublicOAuthClients(servers: McpServer[]): PublicOAuthClient[] {
  return servers.flatMap((s) =>
    s.enabled && s.auth === "oauth-user" && s.clientId && s.oauthAuthorizeUrl && s.oauthTokenUrl && s.credentialHost
      ? [
          {
            name: s.id,
            host: s.credentialHost,
            authUrl: s.oauthAuthorizeUrl,
            tokenUrl: s.oauthTokenUrl,
            scopes: s.oauthScopes ?? [],
            clientId: s.clientId,
            resource: s.url,
            label: s.name,
          },
        ]
      : [],
  );
}

export interface McpToolDescriptor {
  name: string;
  serverId: string;
  serverName: string;
  serverAbout?: string;
  serverInstructions?: string;
  remoteName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  needsApproval: boolean;
  signIn?: true;
  catalog?: true;
  brain?: string;
  shared?: { scope: ScopeId; sourceId: string; endpoint: string };
}

interface McpAppConnection extends ConnectorApp {
  connected: boolean;
}

export interface McpToolService {
  toolDefs(): Promise<McpToolDescriptor[]>;
  personalConnectors(principalId: string): Promise<{ providers: string[]; tools: McpToolDescriptor[] }>;
  toolDefsFor(principalId?: string, audienceScopeId?: ScopeId, turn?: AttestingTurn): Promise<McpToolDescriptor[]>;
  call(
    name: string,
    args: Record<string, unknown>,
    principalId?: string,
    approval?: string,
    audienceScopeId?: ScopeId,
    turn?: AttestingTurn,
    onToolsChanged?: () => void,
  ): Promise<string>;
  callResult(...params: Parameters<McpToolService["call"]>): Promise<string | McpCallResult>;
  needsApproval(
    name: string,
    args: Record<string, unknown>,
    principalId?: string,
    audienceScopeId?: ScopeId,
    turn?: AttestingTurn,
  ): Promise<boolean>;
  refresh(): Promise<void>;
  probe(server: McpServer, principalId?: string): Promise<McpListing>;
  appConnections(principalId: string, servers: McpServer[]): Promise<McpAppConnection[]>;
  close(): void;
}

class SignInRequired extends Error {}

type RemoteTool = NonNullable<McpServer["tools"]>[number];
type SharedListing = { listing?: McpListing; error?: unknown };

function shared(server: McpServer): boolean {
  return !server.catalog && server.auth === "none" && !server.attestActor;
}

export function uniqueTools(tools: McpToolDescriptor[]): McpToolDescriptor[] {
  const seen = new Map<string, McpToolDescriptor>();
  return tools.filter((tool) => {
    const kept = seen.get(tool.name);
    if (!kept) return (seen.set(tool.name, tool), true);
    console.warn(
      `[mcp] ${tool.remoteName} on ${tool.serverId} is hidden because ${kept.remoteName} on ${kept.serverId} has the same tool name ${tool.name}`,
    );
    return false;
  });
}

function serverTextFields({ about, instructions }: McpServerText): Partial<McpToolDescriptor> {
  return { ...(about ? { serverAbout: about } : {}), ...(instructions ? { serverInstructions: instructions } : {}) };
}

function catalogDescriptor(server: McpServer): McpToolDescriptor {
  return {
    name: server.id,
    serverId: server.id,
    serverName: server.name,
    remoteName: "",
    catalog: true,
    description: `${server.name}: a catalog of tools behind one interface. Search for a tool, describe it to see its parameters, then invoke it. Tools marked "needs approval" pause until the person approves that exact call.`,
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: CATALOG_OPERATIONS,
          description: "search finds tools; describe shows one tool's parameters; invoke runs one tool.",
        },
        query: {
          type: "string",
          description: "search: words to match in tool names and descriptions; omit to list every tool.",
        },
        tool: { type: "string", description: "describe and invoke: a tool name from search." },
        arguments: {
          type: "object",
          description: "invoke: the tool's arguments, matching its parameters from describe.",
        },
      },
      required: ["operation"],
    },
    readOnly: server.readOnly,
    needsApproval: false,
  };
}

export function calledTool(
  def: Pick<McpToolDescriptor, "catalog" | "remoteName">,
  args: Record<string, unknown>,
): string {
  if (!def.catalog) return def.remoteName;
  return typeof args.tool === "string" ? args.tool : String(args.operation);
}

function callResource(def: McpToolDescriptor, args: Record<string, unknown>): string {
  return `${def.serverId}/${calledTool(def, args)}`;
}

function servesTurn(
  server: McpServer,
  principalId?: string,
  audienceScopeId?: ScopeId,
  turn: AttestingTurn = {},
): boolean {
  if (turn.source) {
    const scoped = server.id === turn.source.connector && server.auth === "organization";
    if (!scoped || !server.attestActor || server.attestAudience !== "guests") return false;
  }
  if (server.attestActor) return attestsInAudience(server.attestAudience, principalId, audienceScopeId, turn);
  return turn.botActor !== true || server.credentialScope !== "per-user";
}

function refuseOutsideAudience(
  server: McpServer,
  principalId: string | undefined,
  audienceScopeId: ScopeId | undefined,
  turn: AttestingTurn | undefined,
): void {
  if (servesTurn(server, principalId, audienceScopeId, turn)) return;
  if (server.attestActor) throw new OutsideAudience(`MCP server ${server.id}`);
  throw new Error(`MCP server ${server.id} acts as the person, so a Slack bot's turn cannot use it`);
}

function headersFor(
  server: McpServer,
  principalId: string | undefined,
  approval?: string,
  turn: AttestingTurn = {},
): Record<string, string> {
  if (!server.attestActor || server.credentialScope === "per-user") return {};
  const actor = attestedPerson(principalId, `MCP server ${server.id}`);
  return {
    ...attestedActorHeaders(actor),
    ...(approval ? { "x-qm-approval": approval } : {}),
    ...(turn.messageId ? { "x-qm-message-id": turn.messageId } : {}),
    ...(turn.source
      ? {
          "x-qm-source-account": turn.source.account,
          "x-qm-source-chat": turn.source.chatId,
          "x-qm-source-message": turn.source.messageId,
        }
      : {}),
  };
}

export const TRUNCATED_MARK = "[truncated]";

export function toolSummary(description: string, maxChars: number): string {
  const whole = snippet(description, Number.POSITIVE_INFINITY);
  return whole.length <= maxChars ? whole : `${snippet(whole, maxChars)} ${TRUNCATED_MARK}`;
}

function catalogSearch(server: McpServer, tools: RemoteTool[], query: string): string {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = tools.filter((t) => {
    const text = `${t.name} ${t.description}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  if (!hits.length) return `No ${server.name} tools match "${query}".`;
  const lines = hits.slice(0, CATALOG_SEARCH_LIMIT).map((t) => {
    const summary = toolSummary(t.description, CATALOG_SUMMARY_CHARS);
    return `- ${t.name}${mcpToolNeedsApproval(server, t.annotations) ? " (needs approval)" : ""}: ${summary}`;
  });
  if (hits.length > CATALOG_SEARCH_LIMIT)
    lines.push(`…and ${hits.length - CATALOG_SEARCH_LIMIT} more; narrow the query.`);
  if (lines.some((line) => line.endsWith(TRUNCATED_MARK)))
    lines.push(`Descriptions marked ${TRUNCATED_MARK} are cut; describe a tool to read its full description.`);
  return lines.join("\n");
}

export function mcpServerAuth(server: McpServer): McpAuth {
  if (server.auth === "bearer") return { mode: "bearer", token: server.bearerToken ?? "" };
  if (server.auth === "client-credentials")
    return { mode: "client-credentials", clientId: server.clientId ?? "", clientSecret: server.clientSecret ?? "" };
  return { mode: "none" };
}

export function createMcpToolService(opts: {
  servers: McpServerStore;
  audit?: AuditLog;
  userTokens?: Pick<ConnectorTokenStore, "connectorAccessToken" | "connectorTokenStatus" | "listConnectorsByOwners">;
  now?: () => number;
  refreshIntervalMs?: number;
  signInUrl?: (serverId: string) => string;
  organizationBearer?: () => Promise<string | undefined>;
  fetch?: AddressFetch;
}): McpToolService {
  const now = opts.now ?? (() => Date.now());
  const refreshIntervalMs = opts.refreshIntervalMs ?? REFRESH_INTERVAL_MS;
  const sharedListings = new LRUCache<string, SharedListing, McpServer>({
    ttl: refreshIntervalMs,
    ttlAutopurge: true,
    ttlResolution: 0,
    ignoreFetchAbort: true,
    allowStaleOnFetchAbort: true,
    perf: { now },
    fetchMethod: async (_url, _stale, { context }) => {
      try {
        return { listing: await (await clientFor(context)).listTools({}) };
      } catch (error) {
        return { error };
      }
    },
  });
  const tenantState = perTenant<{
    clients: Map<string, { client: McpClient; key: string }>;
    snapshot: McpToolDescriptor[];
    perUserServers: Map<string, McpServer>;
    servers: Map<string, McpServer>;
    catalogs: ToolListings<McpListing>;
    unlisted: LRUCache<string, true>;
    loadedAt?: number;
    version?: string;
    pending?: Promise<void>;
  }>(() => ({
    clients: new Map(),
    snapshot: [],
    perUserServers: new Map(),
    servers: new Map(),
    catalogs: toolListings<McpListing>(),
    unlisted: failedListings(),
  }));

  function signInMessage(server: McpServer): string {
    const url = opts.signInUrl?.(server.id);
    return url
      ? `Sign in to ${server.name} first: [Connect ${server.name}](${url}). Then try again.`
      : `Sign in to ${server.name} from the Connectors page first, then try again.`;
  }
  let closed = false;

  function record(action: string, resource: string, status: string, principalId?: string): void {
    recordAuditInBinding(opts.audit, {
      at: now(),
      principalId: principalId || "system",
      action: `mcp.${action}`,
      resource,
      scopeLabel: "mcp-connectors",
      status,
    });
  }

  async function serverAuth(server: McpServer): Promise<McpAuth> {
    if (server.auth !== "organization") return mcpServerAuth(server);
    const token = await opts.organizationBearer?.();
    if (!token) throw new Error(`MCP server ${server.id} acts for this workspace's organization, and none is linked`);
    return { mode: "bearer", token };
  }

  async function clientFor(server: McpServer): Promise<McpClient> {
    const { clients } = tenantState();
    const auth = await serverAuth(server);
    const key = JSON.stringify([server, auth]);
    const cached = clients.get(server.id);
    if (cached?.key === key) return cached.client;
    const client = createMcpClient({ url: server.url, auth, fetch: opts.fetch });
    clients.set(server.id, { client, key });
    return client;
  }

  async function callerClient(server: McpServer, principalId?: string): Promise<McpClient> {
    if ((server.credentialScope ?? "shared") === "shared") return clientFor(server);
    if (server.credentialScope !== "per-user") throw new Error("invalid MCP credential scope");
    if (!principalId || !server.credentialHost || !opts.userTokens) {
      throw new Error(`MCP server ${server.id} requires a connected user account`);
    }
    const token = await opts.userTokens.connectorAccessToken(
      server.credentialHost,
      principalId,
      server.credentialAccountType,
    );
    if (!token) {
      if (server.auth === "oauth-user") throw new SignInRequired(signInMessage(server));
      throw new Error(`Connect your account for MCP server ${server.id} before using this tool`);
    }
    return createMcpClient({ url: server.url, auth: { mode: "bearer", token }, fetch: opts.fetch });
  }

  function catalogKey(server: McpServer, principalId?: string): string {
    const perPerson = server.attestActor || server.credentialScope === "per-user";
    return `${server.id}\0${server.updatedAt}\0${perPerson ? (principalId ?? "") : ""}`;
  }

  async function catalogListing(
    server: McpServer,
    principalId: string | undefined,
    options: { allowStale: boolean },
  ): Promise<McpListing | undefined> {
    return tenantState().catalogs.fetch(catalogKey(server, principalId), {
      ...options,
      context: {
        label: `mcp ${server.id}: tools/list`,
        list: async () =>
          (await callerClient(server, principalId)).listTools({ headers: headersFor(server, principalId) }),
      },
    });
  }

  async function catalogTools(server: McpServer, principalId?: string): Promise<RemoteTool[]> {
    return (await catalogListing(server, principalId, { allowStale: false }))?.tools ?? [];
  }

  async function withCatalogInstructions(
    tool: McpToolDescriptor,
    server: McpServer,
    principalId: string | undefined,
  ): Promise<McpToolDescriptor> {
    const key = catalogKey(server, principalId);
    const listing =
      tenantState().catalogs.peek(key, { allowStale: true }) ?? (await coldListing(server, principalId, key));
    return listing?.instructions ? { ...tool, serverInstructions: listing.instructions } : tool;
  }

  async function coldListing(
    server: McpServer,
    principalId: string | undefined,
    key: string,
  ): Promise<McpListing | undefined> {
    const { unlisted } = tenantState();
    if (unlisted.has(key)) return undefined;
    const failedBefore = unlisted.peek(key, { allowStale: true }) !== undefined;
    const listing = listOrRemember(server, principalId, key);
    if (!failedBefore) return listing;
    void listing;
    return undefined;
  }

  async function listOrRemember(
    server: McpServer,
    principalId: string | undefined,
    key: string,
  ): Promise<McpListing | undefined> {
    const listing =
      server.credentialScope === "per-user" && !(await connected(server, principalId))
        ? undefined
        : await catalogListing(server, principalId, { allowStale: true }).catch(() => undefined);
    const { unlisted } = tenantState();
    if (listing) unlisted.delete(key);
    else unlisted.set(key, true);
    return listing;
  }

  async function catalogEntry(server: McpServer, principalId: string | undefined, name: unknown): Promise<RemoteTool> {
    if (typeof name !== "string" || !name) throw new Error("tool is required");
    const entry = (await catalogTools(server, principalId)).find((t) => t.name === name);
    if (!entry) throw new Error(`Unknown ${server.name} tool: ${name}. Search for it first.`);
    return entry;
  }

  async function callCatalog(
    server: McpServer,
    args: Record<string, unknown>,
    principalId: string | undefined,
    approval: string | undefined,
    turn: AttestingTurn | undefined,
  ): Promise<string | McpCallResult> {
    if (args.operation === "search") {
      const query = typeof args.query === "string" ? args.query : "";
      return catalogSearch(server, await catalogTools(server, principalId), query);
    }
    const entry = await catalogEntry(server, principalId, args.tool);
    if (args.operation === "describe") {
      return JSON.stringify({
        name: entry.name,
        description: entry.description,
        needsApproval: mcpToolNeedsApproval(server, entry.annotations),
        parameters: modelInputSchema(entry.inputSchema),
      });
    }
    if (args.operation !== "invoke") throw new Error(`operation must be one of ${CATALOG_OPERATIONS.join(", ")}`);
    const input = args.arguments ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("arguments must be an object");
    if (mcpToolNeedsApproval(server, entry.annotations) && !approval)
      throw new Error(`${entry.name} needs the person's approval; call it again so they get an approval card.`);
    const client = await callerClient(server, principalId);
    const result = await client.callTool(
      entry.name,
      input as Record<string, unknown>,
      headersFor(server, principalId, approval, turn),
    );
    record("call", `${server.id}/${entry.name}`, approval ? "ok approved" : "ok", principalId);
    return answered(server, client, result, principalId);
  }

  async function answered(
    server: McpServer,
    client: McpClient,
    result: McpCallResult,
    principalId: string | undefined,
    onToolsChanged?: () => void,
  ): Promise<McpCallResult> {
    if (result.toolsChanged) {
      await relist(server, client, principalId).catch(reportFailureAs(`mcp ${server.id}: relist tools`, undefined));
      onToolsChanged?.();
    }
    return result;
  }

  async function relist(server: McpServer, client: McpClient, principalId: string | undefined): Promise<void> {
    const state = tenantState();
    if (server.catalog) return void state.catalogs.delete(catalogKey(server, principalId));
    if (server.auth === "oauth-user") return void (await storeCallerTools(server, client));
    sharedListings.delete(server.url);
    const tools = await serverTools(server, state.snapshot);
    if (state.servers.get(server.id)?.updatedAt !== server.updatedAt) return;
    state.snapshot = uniqueTools([...state.snapshot.filter((t) => t.serverId !== server.id), ...tools]);
  }

  async function storeCallerTools(server: McpServer, client: McpClient): Promise<RemoteTool[]> {
    const { tools, about, instructions } = await client.listTools();
    await opts.servers.merge(server.id, { tools, about, instructions });
    return tools;
  }

  function refresh(): Promise<void> {
    const state = tenantState();
    const run = load(state).finally(() => {
      state.loadedAt = now();
      if (state.pending === run) state.pending = undefined;
    });
    state.pending = run;
    return run;
  }

  async function listServer(server: McpServer): Promise<McpListing> {
    if (!shared(server)) return (await clientFor(server)).listTools({ headers: headersFor(server, undefined) });
    const entry = await sharedListings.fetch(server.url, { context: server });
    if (!entry?.listing) throw entry?.error ?? new Error("the shared tool listing expired before the server answered");
    return entry.listing;
  }

  async function adoptShared(state: ReturnType<typeof tenantState>): Promise<void> {
    for (const server of state.servers.values()) {
      if (!shared(server) || state.snapshot.some((t) => t.serverId === server.id)) continue;
      const listing = sharedListings.get(server.url)?.listing;
      if (listing?.tools.length) state.snapshot = uniqueTools([...state.snapshot, ...(await serverTools(server, []))]);
      else if (!listing)
        void sharedListings
          .fetch(server.url, { forceRefresh: true, context: server })
          .then((entry) => entry?.error && record("list", server.id, `error: ${errMessage(entry.error)}`))
          .catch(reportFailureAs("mcp: list shared tools", undefined));
    }
  }

  async function serverTools(server: McpServer, previous: McpToolDescriptor[]): Promise<McpToolDescriptor[]> {
    if (server.catalog) return [catalogDescriptor(server)];
    const next: McpToolDescriptor[] = [];
    try {
      let tools: NonNullable<McpServer["tools"]>;
      let text: McpServerText = server;
      if (server.auth === "oauth-user") {
        next.push({
          name: `${server.id}_sign_in`.replace(/[^a-zA-Z0-9_-]/g, "_"),
          serverId: server.id,
          serverName: server.name,
          remoteName: "sign_in",
          signIn: true,
          description: `Connect your own ${server.name} account and load its tools. Call this before anything else on ${server.name}.`,
          inputSchema: { type: "object", properties: {} },
          readOnly: true,
          needsApproval: false,
        });
        tools = server.tools ?? [];
        if (!tools.length) return next;
      } else {
        const listing = await listServer(server);
        tools = listing.tools;
        text = listing;
      }
      for (const tool of tools) next.push(connectorTool(server, text, tool));
      record("list", server.id, `ok tools=${tools.length}`);
    } catch (e) {
      record("list", server.id, `error: ${errMessage(e)}`);
      const kept = previous.filter((t) => t.serverId === server.id);
      if (kept.length) return kept;
    }
    return next;
  }

  async function load(state: ReturnType<typeof tenantState>): Promise<void> {
    const version = await opts.servers.version();
    const all = await opts.servers.list();
    setPublicOAuthClients(mcpPublicOAuthClients(all));
    const servers = all.filter((s) => s.enabled);
    const previous = state.snapshot;
    const next = await Promise.all(servers.map((s) => serverTools(s, previous)));
    state.snapshot = uniqueTools(next.flat());
    state.perUserServers = new Map(servers.filter((s) => !s.catalog && s.auth === "oauth-user").map((s) => [s.id, s]));
    state.servers = new Map(servers.map((s) => [s.id, s]));
    state.version = version;
  }

  async function connected(
    server: McpServer,
    principalId: string | undefined,
    handles?: Set<string>,
  ): Promise<boolean> {
    if (!principalId || !server.credentialHost || !opts.userTokens) return false;
    if (handles) return handles.has(connectorHandle(server.credentialHost, server.credentialAccountType));
    const status = await opts.userTokens
      .connectorTokenStatus(server.credentialHost, principalId, server.credentialAccountType)
      .catch(reportFailureAs("mcp: connector status", null));
    return liveConnector(status ?? undefined);
  }

  function refreshIfStale(state: ReturnType<typeof tenantState>): void {
    if (closed || state.pending || now() - (state.loadedAt ?? -Infinity) < refreshIntervalMs) return;
    void refresh().catch(reportFailureAs("mcp: refresh tools", undefined));
  }

  async function loaded(): Promise<ReturnType<typeof tenantState>> {
    const state = tenantState();
    if (state.loadedAt !== undefined || closed) {
      refreshIfStale(state);
      return state;
    }
    await (state.pending ?? refresh()).catch(reportFailureAs("mcp: refresh tools", undefined));
    return state;
  }

  async function upToDate(): Promise<ReturnType<typeof tenantState>> {
    const state = await loaded();
    if (closed) return state;
    const version = await opts.servers.version().catch(reportFailureAs("mcp: tools version", state.version));
    if (version !== state.version)
      await (state.pending ?? refresh()).catch(reportFailureAs("mcp: refresh tools", undefined));
    else await adoptShared(state);
    return state;
  }

  async function audienceTools(principalId?: string, audienceScopeId?: ScopeId, turn?: AttestingTurn) {
    const { snapshot, servers, perUserServers } = await upToDate();
    const tools = snapshot.filter((tool) =>
      servesTurn(servers.get(tool.serverId)!, principalId, audienceScopeId, turn),
    );
    return { tools, servers, perUserServers };
  }

  async function connectedServers(
    tools: McpToolDescriptor[],
    gated: Map<string, McpServer>,
    principalId?: string,
    handles?: Set<string>,
  ) {
    const withTools = new Set(tools.filter((t) => gated.has(t.serverId) && !t.signIn).map((t) => t.serverId));
    const ready = new Set<string>();
    await Promise.all(
      [...withTools].map(async (id) => {
        if (await connected(gated.get(id)!, principalId, handles)) ready.add(id);
      }),
    );
    return ready;
  }

  async function toolDefsFor(
    principalId?: string,
    audienceScopeId?: ScopeId,
    turn?: AttestingTurn,
  ): Promise<McpToolDescriptor[]> {
    const { tools, perUserServers: gated, servers } = await audienceTools(principalId, audienceScopeId, turn);
    const current = await Promise.all(
      tools.map((t) => (t.catalog ? withCatalogInstructions(t, servers.get(t.serverId)!, principalId) : t)),
    );
    if (!gated.size) return current;
    const ready = await connectedServers(current, gated, principalId);
    return current.filter((t) => !gated.has(t.serverId) || Boolean(t.signIn) !== ready.has(t.serverId));
  }

  setPublicOAuthClientSource(async () => mcpPublicOAuthClients(await opts.servers.list()));

  const unsubscribe = opts.servers.onChange(() => {
    if (!closed) void Promise.resolve().then(refresh).catch(reportFailureAs("mcp: refresh tools", undefined));
  });
  const stopWarming = onTenantLoad(async () => {
    const state = tenantState();
    if (!closed && state.loadedAt === undefined)
      void (state.pending ?? refresh()).catch(reportFailureAs("mcp: refresh tools", undefined));
  });

  return {
    toolDefs: async () => (await loaded()).snapshot,
    toolDefsFor,
    async personalConnectors(principalId) {
      const [{ tools: visible, servers }, inventory] = await Promise.all([
        audienceTools(principalId, personalScope(principalId)),
        opts.userTokens?.listConnectorsByOwners?.([principalId]),
        publicOAuthClientsReady(),
      ]);
      const accounts = inventory?.get(principalId)?.filter(liveConnector) ?? [];
      const handles = inventory && new Set(accounts.map((item) => connectorHandle(item.host, item.accountType)));
      const hosts = new Set(accounts.map((item) => item.host));
      const providers = oauthProviderEntries()
        .filter(([, provider]) => provider.hosts.some((host) => hosts.has(host)))
        .map(([name]) => name);
      const gated = new Map([...servers].filter(([, server]) => server.credentialScope === "per-user"));
      const ready = await connectedServers(visible, gated, principalId, handles);
      const tools = visible.filter((tool) => !tool.signIn && (!gated.has(tool.serverId) || ready.has(tool.serverId)));
      return { providers, tools };
    },
    async needsApproval(name, args, principalId, audienceScopeId, turn) {
      const def = (await loaded()).snapshot.find((t) => t.name === name);
      if (!def) throw new Error(`unknown MCP tool: ${name}`);
      if (!def.catalog) return def.needsApproval;
      if (args.operation !== "invoke" || typeof args.tool !== "string") return false;
      try {
        const server = await opts.servers.get(def.serverId);
        if (!server || !server.enabled) throw new Error(`MCP server ${def.serverId} is not available`);
        refuseOutsideAudience(server, principalId, audienceScopeId, turn);
        const entry = (await catalogTools(server, principalId)).find((t) => t.name === args.tool);
        return entry ? mcpToolNeedsApproval(server, entry.annotations) : false;
      } catch (e) {
        if (e instanceof SignInRequired) return false;
        record("call", callResource(def, args), `approval check error: ${errMessage(e)}`, principalId);
        throw e;
      }
    },
    async call(...params) {
      const result = await this.callResult(...params);
      return typeof result === "string" ? result : mcpResultText(result);
    },
    async callResult(name, args, principalId, approval, audienceScopeId, turn, onToolsChanged) {
      const def = (await loaded()).snapshot.find((t) => t.name === name);
      if (!def) throw new Error(`unknown MCP tool: ${name}`);
      const server = await opts.servers.get(def.serverId);
      if (!server || !server.enabled) throw new Error(`MCP server ${def.serverId} is not available`);
      try {
        refuseOutsideAudience(server, principalId, audienceScopeId, turn);
        if (def.catalog) return await callCatalog(server, args, principalId, approval, turn);
        const client = await callerClient(server, principalId);
        if (def.signIn) {
          const tools = await storeCallerTools(server, client);
          await refresh();
          record("call", `${def.serverId}/sign_in`, `ok tools=${tools.length}`, principalId);
          return `Signed in to ${server.name}. Tools now available on server "${server.id}": ${tools.map((t) => t.name).join(", ")}`;
        }
        const result = await client.callTool(def.remoteName, args, headersFor(server, principalId, approval, turn));
        record("call", `${def.serverId}/${def.remoteName}`, approval ? "ok approved" : "ok", principalId);
        return await answered(server, client, result, principalId, onToolsChanged);
      } catch (e) {
        if (e instanceof SignInRequired) {
          record("call", callResource(def, args), "sign-in required", principalId);
          return { isError: true, content: [{ type: "text", text: e.message }] };
        }
        record("call", callResource(def, args), `error: ${errMessage(e)}`, principalId);
        throw e;
      }
    },
    refresh,
    async probe(server, principalId) {
      return createMcpClient({ url: server.url, auth: await serverAuth(server), fetch: opts.fetch }).listTools({
        headers: headersFor(server, principalId),
      });
    },
    async appConnections(principalId, servers) {
      const perServer = await Promise.all(
        servers.map(async (server) => {
          const apps = connectorApps([server]);
          if (!apps.length) return [];
          let listed = new Set<string>();
          try {
            listed = new Set((await catalogTools(server, principalId)).flatMap((tool) => tool.name.split(".", 1)));
          } catch (e) {
            record("list", server.id, `app status error: ${errMessage(e)}`, principalId);
          }
          return apps.map((app) => ({ ...app, connected: listed.has(app.toolkit) }));
        }),
      );
      return perServer.flat();
    },
    close() {
      closed = true;
      unsubscribe();
      stopWarming();
    },
  };
}
