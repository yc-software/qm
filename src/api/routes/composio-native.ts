import { PROVIDERS, selfConnectUrl } from "../../connectors/oauth.ts";
import { APP_CONNECTION_ROUTES } from "../../connectors/app-connection-routes.ts";
import { configuredConnectorProviders, providerTokenStatuses } from "../../credentials/connector-status.ts";
import { isBackendCredential, isUsableComposioKey } from "../../credentials/keychain.ts";
import { orgId } from "../../config.ts";
import { scopeId } from "../../types.ts";
import { sendJson } from "../http.ts";
import { isOrgAdmin } from "./shared.ts";
import type { ApiCtx } from "./route.ts";

export interface NativeConnector {
  toolkit: string;
  provider: string;
  name: string;
  connectUrl?: string;
}

function providerFor(toolkit: string): string | undefined {
  if (Object.hasOwn(PROVIDERS, toolkit)) return toolkit;
  const hosts = (APP_CONNECTION_ROUTES[toolkit] ?? []).map(([host]) => host);
  return Object.keys(PROVIDERS).find((name) => PROVIDERS[name]!.hosts.some((host) => hosts.includes(host)));
}

async function configuredProviders(ctx: ApiCtx): Promise<string[]> {
  if (!ctx.deps.connectorTokens || !ctx.deps.resolveClient) return [];
  return (await configuredConnectorProviders(ctx.deps.resolveClient)).filter((name) => name !== "slack");
}

function connector(ctx: ApiCtx, toolkit: string, provider: string): NativeConnector {
  return {
    toolkit,
    provider,
    name: PROVIDERS[provider]!.label,
    ...(ctx.deps.portalUrl ? { connectUrl: selfConnectUrl(ctx.deps.portalUrl, provider) } : {}),
  };
}

async function nativeConnector(ctx: ApiCtx, toolkits: readonly string[]): Promise<NativeConnector | null> {
  const configured = await configuredProviders(ctx);
  for (const toolkit of toolkits) {
    const provider = providerFor(toolkit);
    if (provider && configured.includes(provider)) return connector(ctx, toolkit, provider);
  }
  return null;
}

export async function nativeConnectors(ctx: ApiCtx): Promise<NativeConnector[]> {
  return (await configuredProviders(ctx)).map((provider) => connector(ctx, provider, provider));
}

export async function nativeCatalog(ctx: ApiCtx, only: string | null): Promise<NativeConnector[]> {
  if (!only) return nativeConnectors(ctx);
  const native = await nativeConnector(ctx, [only]);
  return native ? [native] : [];
}

export async function nativelyConnected(ctx: ApiCtx, provider: string, principal: string): Promise<boolean> {
  const statuses = await providerTokenStatuses(ctx.deps.connectorTokens, principal);
  return !!statuses.find((status) => status.name === provider)?.hosts.some((h) => h.connected && !h.needsReconnect);
}

function sendConnectNatively(ctx: ApiCtx, native: NativeConnector, error: string, connected: boolean): void {
  sendJson(ctx.res, 409, {
    error,
    toolkit: native.toolkit,
    connector: native.provider,
    ...(native.connectUrl ? { connectUrl: native.connectUrl } : {}),
    message: connected
      ? `${native.name} is connected for you through its own connector, not app connections. Use that connector's token instead of this route.`
      : `${native.name} isn’t connected for you yet. Connect it on the Connectors page and try again.`,
  });
}

type CompanyKey = "none" | "unusable" | "saved";

async function companyKey(ctx: ApiCtx): Promise<CompanyKey> {
  const saved = (await ctx.deps.serviceCreds?.listServiceCredentials(scopeId("org", orgId()))) ?? [];
  if (saved.some(isUsableComposioKey)) return "saved";
  return saved.some(isBackendCredential) ? "unusable" : "none";
}

const UNAVAILABLE: Record<CompanyKey, { admin: string; member: string }> = {
  saved: {
    admin:
      "App connections aren’t granted here: the workspace’s Composio API key isn’t shared with this person or conversation. Grant it under Admin → Credentials.",
    member:
      "App connections aren’t available to you here yet. Ask an admin to grant you the workspace’s Composio API key.",
  },
  unusable: {
    admin:
      "App connections aren’t working for this workspace: its Composio API key is disabled or not delivered as COMPOSIO_API_KEY. Fix it under Admin → Credentials.",
    member: "App connections aren’t working for this workspace yet. Ask an admin to check its Composio API key.",
  },
  none: {
    admin:
      "App connections aren’t set up for this workspace: no Composio API key is saved. Add one under Admin → Credentials.",
    member: "App connections aren’t set up for this workspace yet. Ask an admin to add a Composio API key.",
  },
};

export async function sendAppConnectionsUnavailable(ctx: ApiCtx, principal: string): Promise<void> {
  const [admin, key] = await Promise.all([isOrgAdmin(ctx, principal), companyKey(ctx)]);
  sendJson(ctx.res, 403, { error: "composio_unavailable", message: UNAVAILABLE[key][admin ? "admin" : "member"] });
}

export async function sendNoAppConnection(
  ctx: ApiCtx,
  principal: string,
  toolkits: readonly string[],
  error = "not_connected",
): Promise<void> {
  const native = await nativeConnector(ctx, toolkits);
  if (!native) return sendAppConnectionsUnavailable(ctx, principal);
  sendConnectNatively(ctx, native, error, await nativelyConnected(ctx, native.provider, principal));
}
