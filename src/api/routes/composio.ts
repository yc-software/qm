import { LRUCache } from "lru-cache";
import { hasSlackAccount } from "./slack-composio.ts";
import { actionApproved } from "../action-approval.ts";
import { slackReply } from "./slack-reply.ts";
import { nativeSlackConfigured, nativeSlackConnection } from "./slack-native.ts";
import { workspaceSlackBotToken, workspaceSlackConfigured } from "../../slack/web-client.ts";
import { COMPOSIO_ENV_KEY, isBackendCredential, isUsableComposioKey } from "../../credentials/keychain.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { verifySignedPayload } from "../../auth/signed-token.ts";
import { canonicalPerson, personIds, samePerson } from "../../directory/person.ts";
import { PrincipalLinkError } from "../../identity/principal-links.ts";
import { createHash } from "node:crypto";
import { scopeId } from "../../types.ts";
import { parseRef } from "../../acl/resource-ref.ts";
import { orgId } from "../../config.ts";
import { externalOrgId } from "../../tenants/external-org.ts";
import { entitledOrgWide, entitledScopes } from "../../resolution/context-filter.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import { redactSecrets } from "../../../plugins/chassis/src/redact-secrets.ts";
import { createExactSecretValueMasker } from "../../security/secret-masking.ts";
import { errMessage, httpFailure, reportFailure, reportFailureAs, swallow } from "../../util/errors.ts";
import { activePrincipal, audit, requirePersonAuthority } from "./shared.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import {
  connectorApps,
  isToolkitId,
  withConnectorApps,
  type CatalogApp,
  type ConnectorApp,
} from "../../mcp/connector-apps.ts";

export const ACCOUNT_ID = /^ca_[a-zA-Z0-9_-]+$/;
const NO_COMPOSIO: Record<string, unknown> = { items: [] };

export function composioUserId(org: string, principal: string): string {
  return `qm_${createHash("sha256")
    .update(JSON.stringify([org, principal]))
    .digest("hex")}`;
}

export function composioUserIds(principal: string): string[] {
  return [...new Set(personIds(principal).map((id) => composioUserId(externalOrgId(), id)))];
}

export function composioUnavailable(ctx: ApiCtx, status: number): void {
  sendJson(ctx.res, status, {
    error: "composio_unavailable",
    message: "App connections aren’t available for your account yet. Ask your administrator to enable them.",
  });
}

async function capabilityRefused(ctx: ApiCtx, principal: string): Promise<boolean> {
  const cap = ctx.capability;
  if (!cap) return false;
  const personal = scopeId("personal", principal);
  if (
    cap.ownerConnections === true &&
    !cap.deployment &&
    !cap.botActor &&
    (cap.scopeId === personal ||
      !carriesPersonAuthority(cap) ||
      (await ctx.deps.config.resolveSharingPostureDurable(personal, cap.scopeId)) === "open")
  )
    return false;
  sendJson(ctx.res, 403, {
    error: "private_connections",
    message: "Use your connected apps in your own conversation, or explicitly open sharing to this conversation.",
  });
  return true;
}

export async function credential(ctx: ApiCtx): Promise<{ key: string; principal: string } | null>;
export async function credential(
  ctx: ApiCtx,
  optional: true,
): Promise<{ key: string | null; principal: string } | null>;
export async function credential(
  ctx: ApiCtx,
  optional = false,
): Promise<{ key: string | null; principal: string } | null> {
  const principal = ctx.capability?.actorId ?? ctx.actor?.p;
  if (!principal) {
    sendJson(ctx.res, 401, { error: "unauthorized" });
    return null;
  }
  if (!(await activePrincipal(ctx.deps, principal))) {
    sendJson(ctx.res, 403, { error: "forbidden" });
    return null;
  }
  if (await capabilityRefused(ctx, principal)) return null;
  const personal = scopeId("personal", principal);
  const own = (await ctx.deps.keychain?.listByOwner(principal)) ?? [];
  const candidates = own.filter(
    (c) => c.kind === "env" && isBackendCredential(c) && (!c.expiresAt || c.expiresAt > Date.now()),
  );
  if (candidates.length > 1) {
    sendJson(ctx.res, 409, {
      error: "ambiguous_credential",
      message: "Choose a single Composio credential in your keychain.",
    });
    return null;
  }
  if (candidates.length === 1) {
    const key = await ctx.deps.keychain!.composioKey(principal, candidates[0]!.id);
    if (key) return { key, principal };
    sendJson(ctx.res, 503, { error: "credential_unavailable" });
    return null;
  }
  const org = scopeId("org", orgId());
  const identity = ctx.deps.identity.classify(principal);
  const audience = ctx.capability && ctx.capability.scopeId !== personal ? ctx.capability.keychainMembers : [identity];
  if (!audience?.length || audience.some((member) => member.type !== "internal")) {
    sendJson(ctx.res, 403, { error: "unknown_audience" });
    return null;
  }
  const grants = await ctx.deps.acl.grantsOfKind(
    tenantOf(ctx),
    "service-cred",
    audience,
    ctx.capability?.scopeId ?? personal,
    org,
    entitledScopes(false),
  );
  const allowed = new Set(grants.map((g) => parseRef(g.ref).id));
  const orgWide = entitledOrgWide(audience, ctx.capability?.scopeId ?? personal, org);
  const records = (await ctx.deps.serviceCreds.listServiceCredentials(org)).filter(
    (c) => isUsableComposioKey(c) && (allowed.has(c.slug) || (orgWide && c.source === "deployment")),
  );

  if (!records.length && optional) return { key: null, principal };
  if (records.length !== 1) {
    composioUnavailable(ctx, records.length ? 409 : 403);
    return null;
  }
  const record = await ctx.deps.serviceCreds.getServiceCredentialSecret(org, records[0]!.slug);
  if (!record?.enabled || record.delivery !== "env" || record.envKey !== COMPOSIO_ENV_KEY || !record.secret) {
    sendJson(ctx.res, 403, { error: "composio_unavailable" });
    return null;
  }
  return { key: record.secret, principal };
}

export class ComposioHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ComposioAccountRecord {
  id?: unknown;
  user_id?: unknown;
  status?: unknown;
  is_disabled?: unknown;
  toolkit?: { slug?: unknown };
  state?: { val?: { displayName?: unknown } };
}

export function accountLabel(item: ComposioAccountRecord): { displayName?: string } {
  const name = item.state?.val?.displayName;
  return typeof name === "string" && name ? { displayName: name } : {};
}

export function usableAccount<T extends ComposioAccountRecord>(
  item: T | null | undefined,
  userIds: readonly string[],
): item is T & { id: string; toolkit: { slug: string } } {
  return (
    !!item &&
    typeof item.id === "string" &&
    ACCOUNT_ID.test(item.id) &&
    userIds.includes(String(item.user_id)) &&
    item.status === "ACTIVE" &&
    item.is_disabled !== true &&
    typeof item.toolkit?.slug === "string" &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(item.toolkit.slug)
  );
}

export function sendExecutionFailure(ctx: ApiCtx, error: unknown, mask: (text: string) => string, code: string): void {
  const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  const provider = error instanceof ComposioHttpError ? error : undefined;
  sendJson(ctx.res, 502, {
    error: code,
    cause: (timedOut && "timeout") || (provider && "provider_error") || "unavailable",
    ...(provider ? { providerStatus: provider.status, providerDetail: mask(redactSecrets(provider.message)) } : {}),
    message:
      timedOut || provider?.status === 413
        ? "The request was too large or slow to complete. For reads, request less per call (smaller pages, metadata before bodies); for uploads, use the provider's chunked or resumable upload. Do not automatically retry a write."
        : "The request failed or its outcome is unknown. Do not automatically retry a write.",
  });
}

export const EXECUTE_TIMEOUT_MS = 90_000;

export async function request(
  ctx: ApiCtx,
  key: string,
  path: string,
  body?: unknown,
  timeoutMs = 20_000,
  method = body ? "POST" : "GET",
): Promise<Record<string, unknown>> {
  const response = await (ctx.deps.composioFetch ?? fetch)(`https://backend.composio.dev/api/v3.1${path}`, {
    method,
    headers: { "x-api-key": key, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok)
    throw new ComposioHttpError(response.status, `Composio request failed: ${await httpFailure(response)}`);
  return (await response.json()) as Record<string, unknown>;
}

export async function externalApps(ctx: ApiCtx): Promise<ConnectorApp[]> {
  return connectorApps(await ctx.deps.mcpServers.list());
}

function maskedError(key: string, error: unknown): Error {
  return new Error(createExactSecretValueMasker([key])(redactSecrets(errMessage(error))));
}

export function nullIfNotFound(key: string, lookup: string): (error: unknown) => null {
  return (error) => {
    if (!(error instanceof ComposioHttpError) || error.status !== 404) throw error;
    swallow(`composio: ${lookup} not found`, maskedError(key, error));
    return null;
  };
}

type CatalogPage = { items: CatalogApp[]; nextCursor: string | null };

function catalogPage(data: Record<string, unknown>): CatalogPage {
  if (!Array.isArray(data.items)) throw new Error("Invalid catalog");
  const items = data.items.flatMap((item) => {
    if (
      !item ||
      !isToolkitId(item.slug) ||
      typeof item.name !== "string" ||
      (Array.isArray(item.auth_schemes) && item.auth_schemes.every((scheme: unknown) => scheme === "NO_AUTH"))
    )
      return [];
    return [
      {
        id: item.slug,
        logoUrl: `https://logos.composio.dev/api/${item.slug}`,
        name: item.name,
        description: typeof item.meta?.description === "string" ? item.meta.description : "",
      },
    ];
  });
  return { items, nextCursor: typeof data.next_cursor === "string" ? data.next_cursor : null };
}

type CatalogPages = LRUCache<string, CatalogPage, { ctx: ApiCtx; key: string; path: string }>;
const catalogCaches = new WeakMap<ApiCtx["deps"], CatalogPages>();

function catalogPages(deps: ApiCtx["deps"]): CatalogPages {
  const cached = catalogCaches.get(deps);
  if (cached) return cached;
  const pages: CatalogPages = new LRUCache({
    max: 100,
    ttl: 10 * 60_000,
    allowStale: true,
    fetchMethod: async (_id, stale, { context }) => {
      try {
        return catalogPage(await request(context.ctx, context.key, context.path));
      } catch (error) {
        if (!stale) throw error;
        reportFailure("composio: catalog refresh", maskedError(context.key, error));
        return stale;
      }
    },
  });
  catalogCaches.set(deps, pages);
  return pages;
}

async function catalog(ctx: ApiCtx): Promise<void> {
  const access = await credential(ctx, true);
  if (!access) return;
  const apps = await externalApps(ctx);
  if (!access.key && !apps.length) return composioUnavailable(ctx, 403);
  const cursor = ctx.url.searchParams.get("cursor") ?? "";
  if (cursor.length > 2048) return sendJson(ctx.res, 400, { error: "bad_cursor" });
  const only = ctx.url.searchParams.get("toolkit");
  if (only !== null && !isToolkitId(only)) return sendJson(ctx.res, 400, { error: "bad_toolkit" });
  const query = new URLSearchParams({ sort_by: "usage", limit: "1000" });
  if (cursor) query.set("cursor", cursor);
  try {
    let page: CatalogPage = { items: [], nextCursor: null };
    if (access.key && only) {
      let data = await request(ctx, access.key, "/toolkits/multi", { toolkits: [only] });
      const missing = !apps.some((app) => app.toolkit === only) && Array.isArray(data.items) && !data.items.length;
      const found = missing
        ? await request(ctx, access.key, `/toolkits?${new URLSearchParams({ search: only })}`)
        : NO_COMPOSIO;
      if (Array.isArray(found.items) && found.items.length === 1) data = found;
      page = { items: catalogPage(data).items, nextCursor: null };
    } else if (access.key) {
      const path = `/toolkits?${query}`;
      const id = JSON.stringify([createHash("sha256").update(access.key).digest("hex"), path]);
      page = (await catalogPages(ctx.deps).fetch(id, { context: { ctx, key: access.key, path } })) ?? page;
    }
    return sendJson(ctx.res, 200, {
      items: withConnectorApps(page.items, only ? apps.filter((app) => app.toolkit === only) : apps, !cursor),
      nextCursor: page.nextCursor,
    });
  } catch (error) {
    reportFailure("composio: catalog", access.key ? maskedError(access.key, error) : error);
    return sendJson(ctx.res, 502, { error: "composio_unavailable", message: "Could not load apps. Please try again." });
  }
}

async function ownedAccount(
  ctx: ApiCtx,
  access: { key: string; principal: string },
  accountId: string,
): Promise<{ account: Record<string, unknown>; toolkit: string } | null> {
  const account = await request(ctx, access.key, `/connected_accounts/${encodeURIComponent(accountId)}`);
  const toolkit = (account.toolkit as { slug?: string } | undefined)?.slug;
  return account.id === accountId &&
    typeof account.user_id === "string" &&
    composioUserIds(access.principal).includes(account.user_id) &&
    toolkit &&
    toolkit !== "composio"
    ? { account, toolkit }
    : null;
}

export async function activeOwnedAccount(
  ctx: ApiCtx,
  access: { key: string; principal: string },
  accountId: string,
): Promise<{ account: Record<string, unknown>; toolkit: string } | null> {
  const owned = await ownedAccount(ctx, access, accountId).catch(nullIfNotFound(access.key, `account ${accountId}`));
  return owned && owned.account.status === "ACTIVE" && owned.account.is_disabled !== true ? owned : null;
}

type Scopes = { scopes: string[]; updatedAt: number };
const NO_SCOPES: Scopes = { scopes: [], updatedAt: Number.NaN };
const scopeCache = new LRUCache<string, Promise<Scopes>>({ ttl: 5 * 60_000, ttlAutopurge: true });

function scopesOf(
  ctx: ApiCtx,
  key: string,
  path: "auth_configs" | "connected_accounts",
  id: string,
  listed: (body: Record<string, unknown>) => unknown,
): Promise<Scopes> {
  const cacheKey = JSON.stringify([tenantOf(ctx).id, id]);
  const cached = scopeCache.get(cacheKey);
  if (cached) return cached;
  const found = request(ctx, key, `/${path}/${encodeURIComponent(id)}`)
    .then((body) => {
      const scopes = listed(body);
      return {
        scopes: Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : [],
        updatedAt: Date.parse(String(body.last_updated_at)),
      };
    })
    .catch((error: unknown) => {
      scopeCache.delete(cacheKey);
      reportFailure(`composio: ${path} scopes`, maskedError(key, error), id);
      return NO_SCOPES;
    });
  scopeCache.set(cacheKey, found);
  return found;
}

function scopeName(scope: string): string {
  return scope.slice(scope.lastIndexOf("/") + 1) || scope;
}

async function missingScopes(
  ctx: ApiCtx,
  key: string,
  account: { id: string; created_at?: unknown },
  config: Scopes,
): Promise<string[]> {
  if (!config.scopes.length || config.updatedAt <= Date.parse(String(account.created_at))) return [];
  const asked = await scopesOf(ctx, key, "connected_accounts", account.id, (body) => body.requested_scopes);
  if (!asked.scopes.length) return [];
  const names = new Set(asked.scopes.map(scopeName));
  return config.scopes.filter((scope) => !names.has(scopeName(scope)));
}

async function connections(ctx: ApiCtx): Promise<void> {
  const access = await credential(ctx, true);
  if (!access) return;
  const servers = await ctx.deps.mcpServers.list();
  if (!access.key && !connectorApps(servers).length) return composioUnavailable(ctx, 403);
  const cursor = ctx.url.searchParams.get("cursor") ?? "";
  if (cursor.length > 2048) return sendJson(ctx.res, 400, { error: "bad_cursor" });
  const userIds = composioUserIds(access.principal);
  const query = new URLSearchParams({ user_ids: userIds.join(","), statuses: "ACTIVE", limit: "100" });
  if (cursor) query.set("cursor", cursor);
  try {
    const [data, external] = await Promise.all([
      access.key ? request(ctx, access.key, `/connected_accounts?${query}`) : NO_COMPOSIO,
      cursor ? [] : ctx.deps.mcpToolService.appConnections(access.principal, servers),
    ]);
    if (!Array.isArray(data.items)) throw new Error("Invalid accounts");
    const accounts = data.items.filter((item) => usableAccount(item, userIds));
    await wakeConfirmedLinks(ctx, accounts).catch(reportFailureAs("composio: connection wake", undefined));
    const configIds = [
      ...new Set(
        accounts
          .map((item) => item.auth_config?.id)
          .filter((id): id is string => typeof id === "string" && /^ac_[a-zA-Z0-9_-]+$/.test(id)),
      ),
    ];
    const configs = new Map(
      await Promise.all(
        configIds.map(
          async (id) =>
            [
              id,
              await scopesOf(
                ctx,
                access.key!,
                "auth_configs",
                id,
                (body) => (body.credentials as { scopes?: unknown } | undefined)?.scopes,
              ),
            ] as const,
        ),
      ),
    );
    const items = [
      ...(await Promise.all(
        accounts.map(async (item) => ({
          id: item.id,
          toolkit: item.toolkit.slug,
          userId: item.user_id,
          ...accountLabel(item),
          missingScopes: await missingScopes(ctx, access.key!, item, configs.get(item.auth_config?.id) ?? NO_SCOPES),
        })),
      )),
      ...external
        .filter((app) => app.connected)
        .map((app) => ({ id: "", toolkit: app.toolkit, connector: app.connector, missingScopes: [] })),
    ];
    ctx.res.setHeader("Cache-Control", "no-store");
    return sendJson(ctx.res, 200, {
      items,
      nextCursor: typeof data.next_cursor === "string" ? data.next_cursor : null,
    });
  } catch (error) {
    reportFailure("composio: connections", access.key ? maskedError(access.key, error) : error);
    return sendJson(ctx.res, 502, {
      error: "composio_unavailable",
      message: "Could not check connected apps. Please try again.",
    });
  }
}

async function disconnect(ctx: ApiCtx): Promise<void> {
  if (ctx.actor?.imp) return refuseImpersonated(ctx.res);
  if (!requirePersonAuthority(ctx)) return;
  const access = await credential(ctx);
  if (!access) return;
  const accountId = (ctx.body as { accountId?: unknown } | null)?.accountId;
  if (typeof accountId !== "string" || !ACCOUNT_ID.test(accountId))
    return sendJson(ctx.res, 400, { error: "invalid_account" });
  try {
    const owned = await ownedAccount(ctx, access, accountId);
    if (!owned) return sendJson(ctx.res, 403, { error: "connection_not_authorized" });
    const { toolkit } = owned;
    if (!(await actionApproved(ctx, { summary: `Disconnect ${toolkit} account ${accountId}` }))) return;
    await request(ctx, access.key, `/connected_accounts/${encodeURIComponent(accountId)}`, undefined, 20_000, "DELETE");
    for (const id of personIds(access.principal))
      if ((await ctx.deps.slackAccounts.get(id))?.accountId === accountId) await ctx.deps.slackAccounts.delete(id);
    audit(ctx, {
      principalId: access.principal,
      action: "composio.disconnected",
      resource: `${toolkit}/${accountId}`,
      scopeLabel: ctx.capability?.scopeId ?? scopeId("personal", access.principal),
    });
    return sendJson(ctx.res, 200, { disconnected: accountId, toolkit });
  } catch (error) {
    if (error instanceof ComposioHttpError && error.status === 404)
      return sendJson(ctx.res, 404, { error: "connection_not_found" });
    reportFailure("composio: disconnect", maskedError(access.key, error));
    return sendJson(ctx.res, 502, {
      error: "composio_disconnect_failed",
      message: "Could not disconnect the app. Please try again.",
    });
  }
}

async function tools(ctx: ApiCtx): Promise<void> {
  const access = await credential(ctx);
  if (!access) return;
  const toolkit = ctx.url.searchParams.get("toolkit") ?? "";
  const query = ctx.url.searchParams.get("query") ?? "";
  const cursor = ctx.url.searchParams.get("cursor") ?? "";
  if (!isToolkitId(toolkit) || query.length > 1000 || cursor.length > 2048)
    return sendJson(ctx.res, 400, { error: "invalid_query" });
  const params = new URLSearchParams({ toolkit_slug: toolkit, query, limit: "25", toolkit_versions: "latest" });
  if (cursor) params.set("cursor", cursor);
  try {
    const data = await request(ctx, access.key, `/tools?${params}`);
    if (!Array.isArray(data.items)) throw new Error("Invalid tools");
    const items = data.items
      .filter((item) => item?.toolkit?.slug === toolkit)
      .map((item) => ({
        slug: item.slug,
        name: item.name,
        description: item.description,
        version: item.version,
        input_parameters: item.input_parameters,
      }));
    return sendJson(ctx.res, 200, {
      items,
      nextCursor: typeof data.next_cursor === "string" ? data.next_cursor : null,
    });
  } catch (error) {
    reportFailure("composio: tools", maskedError(access.key, error), `toolkit=${toolkit}`);
    return sendJson(ctx.res, 502, { error: "composio_unavailable" });
  }
}

async function execute(ctx: ApiCtx): Promise<void> {
  if (!ctx.capability || ctx.actor) return sendJson(ctx.res, 403, { error: "agent_capability_required" });
  const access = await credential(ctx);
  if (!access) return;
  const body = ctx.body as Record<string, unknown> | null;
  if (
    !body ||
    Object.keys(body).some((key) => !["tool", "accountId", "version", "arguments"].includes(key)) ||
    typeof body.tool !== "string" ||
    !/^[A-Z][A-Z0-9_]{1,199}$/.test(body.tool) ||
    body.tool.startsWith("COMPOSIO_") ||
    typeof body.accountId !== "string" ||
    !ACCOUNT_ID.test(body.accountId) ||
    typeof body.version !== "string" ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(body.version) ||
    body.version === "latest" ||
    !body.arguments ||
    typeof body.arguments !== "object" ||
    Array.isArray(body.arguments)
  )
    return sendJson(ctx.res, 400, {
      error: "invalid_execution",
      message: "Supply tool, accountId, a concrete version, and arguments only.",
    });
  const resource = `${body.accountId}/${body.tool}@${body.version}`;
  try {
    const [owned, tool] = await Promise.all([
      activeOwnedAccount(ctx, access, body.accountId),
      request(ctx, access.key, `/tools/${body.tool}?${new URLSearchParams({ toolkit_versions: body.version })}`).catch(
        nullIfNotFound(access.key, `tool ${resource}`),
      ),
    ]);
    if (!owned) return sendJson(ctx.res, 403, { error: "connection_not_authorized" });
    const { account, toolkit } = owned;
    if (!tool)
      return sendJson(ctx.res, 404, {
        error: "tool_not_found",
        message: "No such tool at this version. Search the toolkit's tools for its current slug and version.",
      });
    if (
      tool.slug !== body.tool ||
      (tool.toolkit as { slug?: string } | undefined)?.slug !== toolkit ||
      tool.version !== body.version
    )
      return sendJson(ctx.res, 403, { error: "tool_not_authorized" });
    if (!composioUserIds(access.principal).includes(String(account.user_id)))
      return sendJson(ctx.res, 403, { error: "connection_not_authorized" });
    audit(ctx, {
      principalId: access.principal,
      action: "composio.execute.started",
      resource,
      scopeLabel: ctx.capability.scopeId,
    });
    const result = await request(
      ctx,
      access.key,
      `/tools/execute/${body.tool}`,
      {
        user_id: account.user_id,
        connected_account_id: body.accountId,
        version: body.version,
        arguments: body.arguments,
      },
      EXECUTE_TIMEOUT_MS,
    );
    audit(ctx, {
      principalId: access.principal,
      action: "composio.execute.completed",
      resource,
      scopeLabel: ctx.capability.scopeId,
    });
    return sendJson(ctx.res, 200, {
      data: result.data,
      successful: result.successful === true,
      error: result.error ?? null,
    });
  } catch (error) {
    audit(ctx, {
      principalId: access.principal,
      action: "composio.execute.failed",
      resource,
      scopeLabel: ctx.capability.scopeId,
    });
    const mask = createExactSecretValueMasker([access.key]);
    reportFailure("composio: execute", maskedError(access.key, error), `tool=${body.tool}`);
    return sendExecutionFailure(ctx, error, mask, "composio_execution_failed");
  }
}

export interface ComposioReturn {
  url: string | null;
  toolkit: string;
  expiresAt: number;
  wake?: { principal: string; accountId: string; sessionId: string | null };
}

export function wakeComposioLink(ctx: ApiCtx, saved: ComposioReturn | null): void {
  if (saved?.wake)
    ctx.deps.connectionWake({
      principal: saved.wake.principal,
      connector: saved.toolkit,
      linkId: `composio:${saved.wake.accountId}`,
      sessionId: saved.wake.sessionId,
    });
}

async function wakeConfirmedLinks(
  ctx: ApiCtx,
  accounts: ReadonlyArray<{ id: string; user_id?: unknown }>,
): Promise<void> {
  const returns = ctx.deps.composioReturns;
  if (!accounts.length) return;
  const keys = new Map(accounts.map((account) => [account.id, `${String(account.user_id)}:${account.id}`]));
  for (const pending of await returns.getMany([...keys.values()])) {
    const key = pending.wake && keys.get(pending.wake.accountId);
    if (key) wakeComposioLink(ctx, await returns.take(key));
  }
}

async function identity(ctx: ApiCtx): Promise<void> {
  const principal = ctx.actor?.p ?? ctx.capability?.actorId;
  if (!principal || !(await activePrincipal(ctx.deps, principal)))
    return sendJson(ctx.res, 403, { error: "forbidden" });
  const userIds = composioUserIds(principal);
  return sendJson(ctx.res, 200, { userId: userIds[0], userIds });
}

export interface SlackAccountLink {
  principalId: string;
  accountId: string;
  memberId: string;
  userId: string;
  teamId: string;
  user: string;
  workspace: string;
}

async function slackStatus(ctx: ApiCtx): Promise<void> {
  ctx.res.setHeader("Cache-Control", "no-store");
  const workspaceInstalled = await workspaceSlackConfigured(ctx.deps, ctx.tenant?.id);
  let nativeOAuth = false;
  const signedIn = ctx.actor && !ctx.actor.imp ? ctx.actor.p : undefined;
  const principal = ctx.capability ? ctx.capability.actorId : signedIn;
  if (principal) {
    try {
      if (!(await activePrincipal(ctx.deps, principal))) return sendJson(ctx.res, 403, { error: "forbidden" });
      if (await capabilityRefused(ctx, principal)) return;
      const native = await nativeSlackConnection(ctx, principal);
      if (native)
        return sendJson(ctx.res, 200, {
          connected: true,
          user: native.user,
          workspace: native.workspace,
          nativeOAuth: true,
          workspaceInstalled,
        });
      nativeOAuth = await nativeSlackConfigured(ctx);
      if (nativeOAuth && !(await hasSlackAccount(ctx, principal)))
        return sendJson(ctx.res, 200, { connected: false, nativeOAuth, workspaceInstalled });
    } catch (error) {
      reportFailure("Slack connection status", error);
      return sendJson(ctx.res, 502, { error: "slack_unavailable" });
    }
  }
  const access = await credential(ctx, true);
  if (!access) return;
  if (!access.key)
    return sendJson(ctx.res, 200, { connected: false, workspaceInstalled, nativeOAuth, linkAvailable: nativeOAuth });
  let failed = false;
  for (const id of personIds(access.principal)) {
    const record = await ctx.deps.slackAccounts.get(id);
    if (!record || !samePerson(record.memberId, access.principal)) continue;
    try {
      const account = await request(
        ctx,
        access.key,
        `/connected_accounts/${encodeURIComponent(record.accountId)}`,
      ).catch(nullIfNotFound(access.key, "linked Slack account"));
      const toolkit = account?.toolkit as { slug?: string } | undefined;
      if (
        account &&
        account.id === record.accountId &&
        composioUserIds(access.principal).includes(String(account.user_id)) &&
        toolkit?.slug === "slack" &&
        account.status === "ACTIVE" &&
        account.is_disabled !== true
      )
        return sendJson(ctx.res, 200, {
          connected: true,
          workspaceInstalled,
          user: record.user,
          workspace: record.workspace,
        });
    } catch (error) {
      reportFailure("composio: slack status", maskedError(access.key, error));
      failed = true;
    }
  }
  return failed
    ? sendJson(ctx.res, 502, { error: "status_unavailable" })
    : sendJson(ctx.res, 200, { connected: false, workspaceInstalled, nativeOAuth });
}

async function completeSlack(ctx: ApiCtx): Promise<void> {
  const access = await credential(ctx);
  if (!access) return;
  const { deps, res } = ctx;
  if (!ctx.signingKeys || ctx.actor?.imp)
    return sendJson(res, 403, { error: "link_unavailable", message: "Sign in as yourself to connect Slack." });
  const ticket = (ctx.body as { ticket?: unknown } | null)?.ticket;
  const proof =
    typeof ticket === "string"
      ? ((await verifySignedPayload(ticket, ctx.signingKeys)) as Record<string, unknown> | null)
      : null;
  if (
    !proof ||
    proof.purpose !== "slack-account-link" ||
    proof.org !== orgId() ||
    proof.principal !== access.principal ||
    typeof proof.exp !== "number" ||
    proof.exp <= Date.now() ||
    typeof proof.accountId !== "string" ||
    !ACCOUNT_ID.test(proof.accountId)
  )
    return sendJson(res, 400, {
      error: "invalid_link",
      message:
        "This connection expired or belongs to another QM account. Start again from the account you want to connect.",
    });
  try {
    const account = await request(ctx, access.key, `/connected_accounts/${encodeURIComponent(proof.accountId)}`);
    const toolkit = account.toolkit as { slug?: string } | undefined;
    if (
      account.id !== proof.accountId ||
      !composioUserIds(access.principal).includes(String(account.user_id)) ||
      toolkit?.slug !== "slack" ||
      account.is_disabled === true
    )
      return sendJson(res, 403, {
        error: "wrong_account",
        message: "This Slack connection does not belong to your QM account.",
      });
    if (account.status !== "ACTIVE")
      return sendJson(res, 409, {
        error: "not_connected",
        message: "Slack authorization has not completed. Try again after approving access.",
      });
    const result = await request(ctx, access.key, "/tools/execute/proxy", {
      connected_account_id: proof.accountId,
      endpoint: "https://slack.com/api/auth.test",
      method: "GET",
    });
    const slack = result.data as
      { ok?: boolean; user_id?: string; team_id?: string; bot_id?: string; user?: string; team?: string } | undefined;
    if (
      slack?.ok !== true ||
      slack.bot_id ||
      !/^[UW][A-Z0-9]+$/.test(slack.user_id ?? "") ||
      !/^T[A-Z0-9]+$/.test(slack.team_id ?? "")
    )
      return sendJson(res, 400, {
        error: "not_user",
        message: "Connect your personal Slack account, not a bot account.",
      });
    const installation = await deps.slackInstallation.get();
    let teamId = installation?.teamId;
    const botToken = teamId ? "" : (installation?.botToken ?? (await workspaceSlackBotToken(deps, ctx.tenant?.id)));
    if (!teamId && botToken) {
      const response = await (deps.slackInstallationFetch ?? fetch)("https://slack.com/api/auth.test", {
        method: "POST",
        headers: { authorization: `Bearer ${botToken}` },
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      const bot = (await response.json()) as { ok?: boolean; team_id?: string };
      if (response.ok && bot.ok) teamId = bot.team_id;
    }
    if (!teamId)
      return sendJson(res, 409, {
        error: "workspace_unavailable",
        message:
          "Slack access is authorized. Ask an administrator to finish installing the company bot, then check the connection again.",
      });
    if (teamId !== slack.team_id)
      return sendJson(res, 409, {
        error: "wrong_workspace",
        message: "Connect the Slack workspace where your company uses QM.",
      });
    const members = (await deps.directory.list()).filter(
      (m) => m.slackId === slack.user_id || m.principalId === slack.user_id,
    );
    if (members.length !== 1 || members[0]!.type !== "internal")
      return sendJson(res, 409, {
        error: "member_unavailable",
        message:
          "QM could not find your company Slack membership. Message the bot and try again, or ask your administrator for help.",
      });
    const member = members[0]!;
    await deps.identity.refresh(true);
    if (!(await activePrincipal(deps, member.principalId)) || !(await activePrincipal(deps, access.principal)))
      return sendJson(res, 403, {
        error: "inactive_account",
        message: "An account is inactive. Ask your administrator for help.",
      });
    if (!samePerson(member.principalId, access.principal)) {
      const existingCredentials = (await deps.keychain?.listByOwner(member.principalId)) ?? [];
      const projectKeys = new Set([access.key]);
      const companyCredentials = await deps.serviceCreds.listServiceCredentials(scopeId("org", orgId()));
      for (const candidate of companyCredentials) {
        if (candidate.envKey !== COMPOSIO_ENV_KEY || !candidate.hasSecret) continue;
        const material = await deps.serviceCreds.getServiceCredentialSecret(scopeId("org", orgId()), candidate.slug);
        if (!material?.secret) throw Error("Could not inspect existing connections");
        projectKeys.add(material.secret);
      }
      let hasPriorAccounts = false;
      for (const projectKey of projectKeys) {
        const priorAccounts = await request(
          ctx,
          projectKey,
          `/connected_accounts?${new URLSearchParams({ user_ids: composioUserId(externalOrgId(), member.principalId), limit: "1" })}`,
        );
        if (!Array.isArray(priorAccounts.items)) throw Error("Could not inspect existing connections");
        hasPriorAccounts ||= priorAccounts.items.length > 0;
      }
      if (existingCredentials.length || hasPriorAccounts)
        return sendJson(res, 409, {
          error: "established_account",
          message:
            "Your Slack identity already has connected services. Ask your administrator to combine these accounts so those connections are preserved.",
        });

      if (canonicalPerson(member.principalId) !== member.principalId)
        return sendJson(res, 409, {
          error: "already_linked",
          message: "This Slack identity is connected to another QM account. Ask your administrator for help.",
        });
      await deps.principalLinks.link({
        principalId: member.principalId,
        canonicalId: access.principal,
        evidence: `Slack OAuth user ${slack.user_id} in workspace ${slack.team_id}, connection ${proof.accountId}`,
        linkedBy: access.principal,
      });
      await deps.identity.refresh(true);
      audit(ctx, {
        principalId: access.principal,
        action: "principal_link.create",
        resource: `${member.principalId} -> ${access.principal}`,
        scopeLabel: scopeId("org", orgId()),
      });
    }
    const firstLink = !(await hasSlackAccount(ctx, access.principal));
    await deps.slackAccounts.put(access.principal, {
      principalId: access.principal,
      accountId: proof.accountId,
      memberId: member.principalId,
      userId: slack.user_id!,
      teamId: slack.team_id!,
      user: slack.user ?? member.displayName,
      workspace: slack.team ?? slack.team_id!,
    });
    if (firstLink)
      deps.connectionWake({
        principal: access.principal,
        connector: "slack",
        linkId: `composio:${proof.accountId}`,
        sessionId: typeof proof.sessionId === "string" ? proof.sessionId : null,
      });
    return sendJson(res, 200, { connected: true, user: slack.user, workspace: slack.team });
  } catch (error) {
    if (!(error instanceof PrincipalLinkError)) reportFailure("composio: slack link", maskedError(access.key, error));
    return sendJson(res, error instanceof PrincipalLinkError ? 409 : 502, {
      error: "slack_link_failed",
      message:
        error instanceof PrincipalLinkError
          ? "These accounts need an administrator's help to connect. Your existing data has not been moved."
          : "Could not verify the Slack connection. Please try again.",
    });
  }
}

export const composioRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/composio/tools", auth: "either", handle: tools },
  { method: "POST", path: "/v1/composio/execute", auth: "either", handle: execute },
  {
    method: "POST",
    path: "/v1/composio/slack/reply-status",
    browser: true,
    actor: "person",
    auth: "source",
    handle: (ctx) => slackReply(ctx, false),
  },
  {
    method: "POST",
    path: "/v1/composio/slack/reply",
    browser: true,
    actor: "person",
    auth: "source",
    handle: (ctx) => slackReply(ctx, true),
  },
  { method: "GET", path: "/v1/composio/slack", browser: true, actor: "person", auth: "either", handle: slackStatus },
  {
    method: "POST",
    path: "/v1/composio/slack/complete",
    browser: true,
    actor: "person",
    auth: "source",
    handle: completeSlack,
  },
  {
    method: "GET",
    path: "/v1/composio/connections",
    browser: true,
    actor: "person",
    auth: "either",
    handle: connections,
  },
  { method: "GET", path: "/v1/composio/toolkits", browser: true, actor: "person", auth: "either", handle: catalog },
  {
    method: "POST",
    path: "/v1/composio/disconnect",
    browser: true,
    actor: "person",
    auth: "either",
    handle: disconnect,
  },
  { method: "GET", path: "/v1/composio/identity", auth: "either", handle: identity },
];
