import { ACCOUNT_TYPES, PROVIDERS } from "../../connectors/oauth.ts";
import { isUsableComposioKey, type OAuthTokenStatus } from "../../credentials/keychain.ts";
import { orgId } from "../../config.ts";
import { scopeId } from "../../types.ts";
import { personIds } from "../../directory/person.ts";
import { swallowAs } from "../../util/errors.ts";
import { sendJson } from "../http.ts";
import { isOrgAdmin } from "./shared.ts";
import type { ApiCtx } from "./route.ts";

const TOOLKIT_PROVIDERS: Readonly<Record<string, string>> = {
  gmail: "google",
  googlecalendar: "google",
  googletasks: "google",
  googledrive: "google",
  googledocs: "google",
  googlesheets: "google",
  googleslides: "google",
  twitter: "x",
};

export interface NativeConnector {
  toolkit: string;
  provider: string;
  name: string;
  connectUrl?: string;
}

function providerFor(toolkit: string): string | undefined {
  if (toolkit === "slack") return undefined;
  return TOOLKIT_PROVIDERS[toolkit] ?? (Object.hasOwn(PROVIDERS, toolkit) ? toolkit : undefined);
}

async function configured(ctx: ApiCtx, provider: string): Promise<boolean> {
  if (!ctx.deps.connectorTokens) return false;
  try {
    await ctx.deps.resolveClient(provider, {});
    return true;
  } catch {
    return false;
  }
}

function connector(ctx: ApiCtx, toolkit: string, provider: string): NativeConnector {
  const portal = ctx.deps.portalUrl?.replace(/\/$/, "");
  return {
    toolkit,
    provider,
    name: PROVIDERS[provider]!.label,
    ...(portal ? { connectUrl: `${portal}/connect/${encodeURIComponent(provider)}/self-connect` } : {}),
  };
}

export async function nativeConnector(ctx: ApiCtx, toolkits: readonly string[]): Promise<NativeConnector | null> {
  for (const toolkit of toolkits) {
    const provider = providerFor(toolkit);
    if (provider && (await configured(ctx, provider))) return connector(ctx, toolkit, provider);
  }
  return null;
}

export async function nativeConnectors(ctx: ApiCtx): Promise<NativeConnector[]> {
  const found = await Promise.all(
    Object.keys(PROVIDERS).map(async (provider) =>
      provider !== "slack" && (await configured(ctx, provider)) ? connector(ctx, provider, provider) : null,
    ),
  );
  return found.filter((item): item is NativeConnector => item !== null);
}

export async function nativeCatalog(ctx: ApiCtx, only: string | null): Promise<NativeConnector[]> {
  if (!only) return nativeConnectors(ctx);
  const native = await nativeConnector(ctx, [only]);
  return native ? [native] : [];
}

export async function nativelyConnected(ctx: ApiCtx, provider: string, principal: string): Promise<boolean> {
  for (const id of personIds(principal))
    for (const host of PROVIDERS[provider]?.hosts ?? [])
      for (const accountType of ACCOUNT_TYPES) {
        const status = await ctx.deps.connectorTokens
          .connectorTokenStatus(host, id, accountType)
          .catch(swallowAs<OAuthTokenStatus>("composio: native connector status", { connected: false }));
        if (status.connected && !status.needsReconnect) return true;
      }
  return false;
}

export function sendConnectNatively(ctx: ApiCtx, native: NativeConnector, error: string, connected: boolean): void {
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

async function companyKeySaved(ctx: ApiCtx): Promise<boolean> {
  const saved = (await ctx.deps.serviceCreds?.listServiceCredentials(scopeId("org", orgId()))) ?? [];
  return saved.some(isUsableComposioKey);
}

function unavailableMessage(admin: boolean, saved: boolean): string {
  if (saved)
    return admin
      ? "App connections aren’t granted here: the workspace’s Composio API key isn’t shared with this person or conversation. Grant it under Admin → Credentials."
      : "App connections aren’t available to you here yet. Ask an admin to grant you the workspace’s Composio API key.";
  return admin
    ? "App connections aren’t set up for this workspace: no Composio API key is saved. Add one under Admin → Credentials."
    : "App connections aren’t set up for this workspace yet. Ask an admin to add a Composio API key.";
}

export async function sendAppConnectionsUnavailable(ctx: ApiCtx, principal: string): Promise<void> {
  const [admin, saved] = await Promise.all([
    isOrgAdmin(ctx, principal).catch(swallowAs("composio: admin standing", false)),
    companyKeySaved(ctx).catch(swallowAs("composio: company key lookup", false)),
  ]);
  sendJson(ctx.res, 403, { error: "composio_unavailable", message: unavailableMessage(admin, saved) });
}

export async function sendNoAppConnection(ctx: ApiCtx, principal: string, toolkits: readonly string[]): Promise<void> {
  const native = await nativeConnector(ctx, toolkits);
  if (!native) return sendAppConnectionsUnavailable(ctx, principal);
  sendConnectNatively(ctx, native, "not_connected", await nativelyConnected(ctx, native.provider, principal));
}
