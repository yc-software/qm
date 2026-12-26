import {
  isValidMcpServerId,
  type McpApprovalPolicy,
  type McpServer,
  type McpServerApp,
  type McpServerAuthMode,
} from "../../../mcp/mcp-server-store.ts";
import { isAccountType, oauthCallbackUrl, PROVIDERS } from "../../../connectors/oauth.ts";
import {
  discoverOAuth,
  httpsUrl,
  parseScopes,
  registerPublicClient,
  type DiscoveredOAuth,
} from "../../../mcp/oauth-discovery.ts";
import { errMessage } from "../../../util/errors.ts";
import { sendJson } from "../../http.ts";
import type { ApiCtx } from "../route.ts";
import { audit, requireOrgAdmin, isObj, orgScope } from "../shared.ts";
import { isToolkitId } from "../../../mcp/connector-apps.ts";

const AUTH_MODES: McpServerAuthMode[] = ["none", "bearer", "client-credentials", "oauth-user"];
const APPROVAL_POLICIES: McpApprovalPolicy[] = ["annotations", "all", "none"];

function parseApps(value: unknown): McpServerApp[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const apps = value.map((app): McpServerApp | null => {
    if (!isObj(app)) return null;
    const connectUrl = httpsUrl(app.connectUrl);
    const name = typeof app.name === "string" ? app.name.trim() : "";
    if (!isToolkitId(app.toolkit) || !name || !connectUrl) return null;
    return { toolkit: app.toolkit, name, connectUrl };
  });
  return apps.every((app) => app !== null) ? apps : null;
}

function redact(server: McpServer): Omit<McpServer, "bearerToken" | "clientSecret"> & {
  hasBearerToken: boolean;
  hasClientSecret: boolean;
} {
  const { bearerToken, clientSecret, ...rest } = server;
  return { ...rest, hasBearerToken: !!bearerToken, hasClientSecret: !!clientSecret };
}

export async function getMcpServers(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  audit(ctx, {
    principalId: authorized.id,
    action: "mcp-servers.read",
    resource: "mcp-servers",
    scopeLabel: orgScope(ctx.deps),
  });
  const servers = await ctx.deps.mcpServers.list();
  return sendJson(ctx.res, 200, {
    servers: servers.map(redact),
    tools: (await ctx.deps.mcpToolService.toolDefs())?.map(
      ({ name, serverId, description, readOnly, needsApproval }) => ({
        name,
        serverId,
        description,
        readOnly,
        needsApproval,
      }),
    ),
  });
}

export async function putMcpServer(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  const id = ctx.params.id ?? "";
  if (!isValidMcpServerId(id)) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "id must be 2-40 chars: lowercase letters, digits, hyphens, starting with a letter",
    });
  }
  const body = ctx.body as Partial<McpServer> & { validate?: boolean };
  const existing = await ctx.deps.mcpServers.get(id);
  const b: typeof body = {
    ...existing,
    ...Object.fromEntries(Object.entries(body).filter(([, v]) => v != null && v !== "")),
  };
  const url = typeof b.url === "string" ? b.url.trim() : "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "url must be a valid URL" });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "url must be http(s)" });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "url must not carry credentials, query, or fragment",
    });
  }
  let discovered: DiscoveredOAuth | undefined;
  const discover = async () => (discovered ??= await discoverOAuth(parsed));
  const probe = !b.auth && !existing && b.validate !== false && parsed.protocol === "https:";
  const auth = (b.auth ?? (probe && (await discover()).authorize ? "oauth-user" : "none")) as McpServerAuthMode;
  if (!AUTH_MODES.includes(auth)) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: `auth must be one of ${AUTH_MODES.join(", ")}` });
  }
  const approval = b.approval ?? "annotations";
  if (!APPROVAL_POLICIES.includes(approval)) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: `approval must be one of ${APPROVAL_POLICIES.join(", ")}`,
    });
  }
  const oauthUser = auth === "oauth-user";
  const catalog = b.catalog === true;
  const attestActor = b.attestActor === true;
  if ((catalog || attestActor) && oauthUser) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "catalog and attestActor are not available with oauth-user auth",
    });
  }
  if (oauthUser && PROVIDERS[id]) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: `id ${id} is reserved by a built-in connector` });
  }
  const credentialScope = oauthUser ? "per-user" : (b.credentialScope ?? "shared");
  if (credentialScope !== "shared" && credentialScope !== "per-user") {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "credentialScope must be shared or per-user" });
  }
  if (
    attestActor &&
    (!catalog || credentialScope !== "shared" || (auth !== "bearer" && auth !== "client-credentials"))
  ) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message:
        "attestActor requires catalog, shared credentials, and bearer or client-credentials auth, so only QM can assert the person",
    });
  }
  const attestAudience = body.attestAudience ?? (attestActor ? existing?.attestAudience : undefined) ?? "personal";
  if (attestAudience !== "personal" && attestAudience !== "any") {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "attestAudience must be personal or any" });
  }
  if (attestAudience === "any" && !attestActor) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "attestAudience any requires attestActor" });
  }
  const apps = parseApps(b.apps);
  if (!apps) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "apps must be a list of { toolkit, name, connectUrl (HTTPS) }",
    });
  }
  const credentialHost = b.credentialHost ?? (oauthUser ? parsed.hostname : undefined);
  if (
    oauthUser &&
    typeof credentialHost === "string" &&
    Object.values(PROVIDERS).some((p) =>
      p.hosts.some((h) => credentialHost === h || credentialHost.endsWith(`.${h}`) || h.endsWith(`.${credentialHost}`)),
    )
  ) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "credentialHost is already used by another connector",
    });
  }
  for (const field of ["oauthAuthorizeUrl", "oauthTokenUrl"] as const) {
    if (oauthUser && b[field] !== undefined && !httpsUrl(b[field])) {
      return sendJson(ctx.res, 400, { error: "bad_request", message: `${field} must be an HTTPS URL` });
    }
  }
  let oauthAuthorizeUrl = httpsUrl(b.oauthAuthorizeUrl);
  let oauthTokenUrl = httpsUrl(b.oauthTokenUrl);
  const accountSlot = (registration: Partial<McpServer>) => registration.credentialAccountType ?? "default";
  const credentialAccountType = accountSlot(b);
  if (!isAccountType(credentialAccountType)) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "credentialAccountType must be default, personal, or company",
    });
  }
  if (
    credentialScope === "per-user" &&
    (typeof credentialHost !== "string" ||
      !credentialHost ||
      credentialHost !== credentialHost.trim() ||
      credentialHost.length > 253 ||
      /[\s/\\?#@]/.test(credentialHost))
  ) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "per-user credentials require a credentialHost" });
  }
  if (credentialScope === "per-user" && parsed.protocol !== "https:") {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "per-user credentials require HTTPS" });
  }
  if (oauthUser && (!oauthAuthorizeUrl || !oauthTokenUrl)) {
    const found = await discover();
    oauthAuthorizeUrl ??= found.authorize;
    oauthTokenUrl ??= found.token;
  }
  const moved = existing && url !== existing.url;
  const credentials = moved ? body : b;
  const server: McpServer = {
    id,
    name: typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : id,
    url,
    auth,
    credentialScope,
    ...(credentialScope === "per-user" ? { credentialHost, credentialAccountType } : {}),
    ...(auth === "bearer" ? { bearerToken: credentials.bearerToken } : {}),
    ...(oauthUser
      ? {
          clientId: typeof b.clientId === "string" ? b.clientId.trim() : undefined,
          oauthAuthorizeUrl,
          oauthTokenUrl,
          oauthScopes: parseScopes(b.oauthScopes) ?? discovered?.scopes ?? [],
        }
      : {}),
    ...(auth === "client-credentials"
      ? {
          clientId: b.clientId,
          clientSecret: credentials.clientSecret,
        }
      : {}),
    ...(!moved && existing?.tools ? { tools: existing.tools } : {}),
    ...(!moved && existing?.about ? { about: existing.about } : {}),
    ...(!moved && existing?.instructions ? { instructions: existing.instructions } : {}),
    ...(approval === "annotations" ? {} : { approval }),
    ...(catalog ? { catalog } : {}),
    ...(attestActor ? { attestActor } : {}),
    ...(attestAudience === "any" ? { attestAudience } : {}),
    ...(apps.length ? { apps } : {}),
    readOnly: b.readOnly === true,
    enabled: b.enabled !== false,
    updatedAt: Date.now(),
    updatedBy: authorized.id,
  };
  if (
    (moved && server.credentialScope === "per-user") ||
    (existing?.credentialScope === "per-user" &&
      (server.credentialScope !== existing.credentialScope ||
        server.credentialHost !== existing.credentialHost ||
        accountSlot(server) !== accountSlot(existing) ||
        server.oauthAuthorizeUrl !== existing.oauthAuthorizeUrl ||
        server.oauthTokenUrl !== existing.oauthTokenUrl))
  ) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message:
        "Per-user MCP scope and destinations are fixed. Register a new server with a separate connector instead.",
    });
  }
  if (auth === "bearer" && !server.bearerToken) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "bearer auth requires bearerToken" });
  }
  if (auth === "client-credentials" && (!server.clientId || !server.clientSecret)) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "client-credentials auth requires clientId and clientSecret",
    });
  }
  const callbacks = [...new Set([ctx.deps.publicUrl, ctx.deps.portalUrl].filter((u): u is string => !!u))].map((base) =>
    oauthCallbackUrl(base, id),
  );
  if (oauthUser && !server.clientId && callbacks.length) {
    const found = await discover();
    if (found.registrable)
      server.clientId = await registerPublicClient(found.registrable, callbacks).catch(
        (e) => void found.errors.push(`dynamic registration: ${errMessage(e)}`),
      );
  }
  if (oauthUser && (!server.clientId || !server.oauthAuthorizeUrl || !server.oauthTokenUrl)) {
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message:
        "oauth-user auth needs a clientId when the server offers no dynamic client registration, plus HTTPS oauthAuthorizeUrl and oauthTokenUrl, or OAuth metadata to discover them" +
        (discovered?.errors.length ? ` (discovery: ${discovered.errors.join("; ")})` : ""),
    });
  }
  let toolNames: string[] | undefined;
  if (b.validate !== false && !oauthUser && ctx.deps.mcpToolService) {
    try {
      const listing = await ctx.deps.mcpToolService.probe(server, authorized.id);
      toolNames = listing.tools.map((t) => t.name);
      server.about = listing.about;
      server.instructions = listing.instructions;
    } catch (e) {
      return sendJson(ctx.res, 400, {
        error: "unreachable",
        message: `tools/list against ${parsed.host} failed: ${errMessage(e)}`,
      });
    }
  }
  await ctx.deps.mcpServers.put(server);
  audit(ctx, {
    principalId: authorized.id,
    action: "mcp-servers.update",
    resource: id,
    scopeLabel: orgScope(ctx.deps),
  });
  return sendJson(ctx.res, 200, { ok: true, server: redact(server), ...(toolNames ? { tools: toolNames } : {}) });
}

export async function deleteMcpServer(ctx: ApiCtx): Promise<void> {
  const authorized = await requireOrgAdmin(ctx);
  if (!authorized) return;
  const id = ctx.params.id ?? "";
  if (!(await ctx.deps.mcpServers.get(id))) return sendJson(ctx.res, 404, { error: "not_found" });
  await ctx.deps.mcpServers.delete(id);
  audit(ctx, {
    principalId: authorized.id,
    action: "mcp-servers.delete",
    resource: id,
    scopeLabel: orgScope(ctx.deps),
  });
  return sendJson(ctx.res, 200, { ok: true });
}
