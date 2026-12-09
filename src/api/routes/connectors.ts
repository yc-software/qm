import { getSentEmail, listSentEmails } from "../../connectors/gmail-sent.ts";
import { GmailApiError } from "../../connectors/gmail-api.ts";
import { orgId as configOrgId } from "../../config.ts";
import {
  authorizeUrl,
  exchangeCode,
  openOAuthState,
  PROVIDERS,
  oauthProvider,
  sealOAuthState,
  generateCodeVerifier,
  codeChallengeS256,
  type AccountType,
  type OAuthState,
  ACCOUNT_TYPES,
  isAccountType,
  keychainRowPath,
  oauthCallbackUrl,
} from "../../connectors/oauth.ts";
import { providerTokenStatuses } from "../../credentials/connector-status.ts";
import type { ConnectorTokenStore, DerivedOAuthAuth, OAuthTokenStatus } from "../../credentials/keychain.ts";
import type { ServerDeps } from "../deps.ts";
import { personKey, samePerson } from "../../directory/person.ts";
import { errMessage, swallowAs } from "../../util/errors.ts";
import { normalizeInboundExpiresAt } from "../expiry.ts";
import { escapeHtml, sendBuffered } from "../../../plugins/chassis/src/http.ts";
import { connectPage, connectSignInRequiredHtml, LOCK_ICON, PAGE_CSP } from "../../../plugins/portal/src/pages.ts";
import { sendJson, sendRedirect } from "../http.ts";
import { audit, isObj, requirePersonAuthority, resolveSelfRead } from "./shared.ts";
import type { ApiCtx, BaseCtx, Route } from "./route.ts";
import { forInboxLoopsPeople } from "./loops.ts";
import { returnPathSession } from "../../connectors/connection-wake.ts";

const OAUTH_STATE_MAX_AGE_MS = 10 * 60_000;
function oauthStateKeys(deps: ServerDeps, signingKeys: string[] | undefined): string[] {
  const keys = deps.oauthStateSecret ? [deps.oauthStateSecret] : signingKeys;
  if (!keys) throw new Error("OAuth state secret required");
  return keys;
}

type OAuthFlowContext = Omit<OAuthState, "issuedAt" | "nonce">;

function beginOAuthFlow(deps: ServerDeps, signingKeys: string[] | undefined, state: OAuthFlowContext): Promise<string> {
  if (deps.oauthFlows) return deps.oauthFlows.start(state);
  return sealOAuthState(state, { secret: oauthStateKeys(deps, signingKeys)[0]! });
}

async function resumeOAuthFlow(
  deps: ServerDeps,
  signingKeys: string[] | undefined,
  param: string,
): Promise<OAuthState> {
  const stored = deps.oauthFlows ? await deps.oauthFlows.finish(param) : null;
  if (stored) return stored;
  return openOAuthState(param, { secret: oauthStateKeys(deps, signingKeys), maxAgeMs: OAUTH_STATE_MAX_AGE_MS });
}

function parseAccountType(v: string | null | undefined): AccountType {
  return isAccountType(v) ? v : "default";
}

async function providerConfigured(deps: ServerDeps, provider: string): Promise<boolean> {
  try {
    await deps.resolveClient(provider, {});
    return true;
  } catch {
    return false;
  }
}

function parseOAuthRoute(pathname: string): { provider: string; action: "start" } | null {
  const prefix = "/v1/connectors/oauth/";
  if (!pathname.startsWith(prefix)) return null;
  const parts = pathname.slice(prefix.length).split("/");
  if (parts.length !== 2) return null;
  const [provider, action] = parts;
  if (!provider || action !== "start") return null;
  return { provider: decodeURIComponent(provider), action };
}

function safeReturnTo(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/")) return undefined;
  const url = new URL(value, "http://x");
  return url.host === "x" && !url.pathname.startsWith("//") ? value : undefined;
}

const APP_RETURN_CONTEXT = ["composioReturn", "slackReturn", "view", "session", "scope", "seq", "tab"];
const APP_RETURN_OUTCOME = ["status", "error", "connectedAccountId", "connector"];

export function appReturnPath(body: Record<string, unknown>, returnTo: string): string | null {
  if (body.mobileReturn !== true) return returnTo;
  if (typeof body.state !== "string" || !body.state) return null;
  return `/api/app-return?${new URLSearchParams({ state: body.state, returnTo })}`;
}

function appReturn(ctx: BaseCtx): void {
  ctx.res.setHeader("Cache-Control", "no-store");
  ctx.res.setHeader("Referrer-Policy", "no-referrer");
  const state = ctx.url.searchParams.get("state");
  const returnTo = safeReturnTo(ctx.url.searchParams.get("returnTo"));
  if (!state) return sendJson(ctx.res, 400, { error: "invalid_return_state" });
  if (!returnTo) return sendJson(ctx.res, 400, { error: "invalid_return_url" });
  const target = new URL(returnTo, "http://x");
  const kept = [
    ...[...target.searchParams].filter(([key]) => APP_RETURN_CONTEXT.includes(key)),
    ...[...ctx.url.searchParams].filter(([key]) => APP_RETURN_OUTCOME.includes(key)),
  ].map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  const path = `${target.pathname}${kept.length ? `?${kept.join("&")}` : ""}`;
  ctx.res.writeHead(303, {
    location: `qm://connection/callback?state=${encodeURIComponent(state)}&returnTo=${encodeURIComponent(path)}`,
  });
  ctx.res.end();
}

function latestRefreshFailure(
  entries: ReadonlyArray<Pick<OAuthTokenStatus, "refreshFailedAt" | "refreshError">>,
): Pick<OAuthTokenStatus, "refreshFailedAt" | "refreshError"> {
  let latest: Pick<OAuthTokenStatus, "refreshFailedAt" | "refreshError"> = {};
  for (const entry of entries) {
    if (
      entry.refreshFailedAt !== undefined &&
      (latest.refreshFailedAt === undefined || entry.refreshFailedAt > latest.refreshFailedAt)
    ) {
      latest = {
        refreshFailedAt: entry.refreshFailedAt,
        ...(entry.refreshError ? { refreshError: entry.refreshError } : {}),
      };
    }
  }
  return latest;
}

async function connectorProviderStatus(
  deps: ServerDeps,
  tokens: ConnectorTokenStore,
  principalId: string,
): Promise<Record<string, unknown>> {
  const entries = await Promise.all(
    (await providerTokenStatuses(tokens, principalId)).map(async ({ name, provider, hosts }) => {
      const configured = await providerConfigured(deps, name);
      const reconnectHosts = hosts.filter((h) => h.needsReconnect);
      const latestFailure = latestRefreshFailure(hosts);
      return [
        name,
        {
          ...(provider.mcpLabel ? { mcpLabel: provider.mcpLabel } : {}),
          hosts,
          connected: hosts.some((h) => h.connected && !h.needsReconnect),
          ...(reconnectHosts.length ? { needsReconnect: true } : {}),
          ...latestFailure,
          configured,
          available: configured,
          consentMode: provider.consentMode,
        },
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
}

function sendCallbackPage(res: BaseCtx["res"], status: number, html: string): void {
  sendBuffered(
    res,
    status,
    {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": PAGE_CSP,
      "cross-origin-opener-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
    html,
  );
}

async function oauthCallback(ctx: ApiCtx): Promise<void> {
  const { deps, url, res } = ctx;
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  const actor = personKey(ctx.actor?.p);
  if (!actor) return sendCallbackPage(res, 401, connectSignInRequiredHtml());
  if (ctx.actor?.imp) {
    return sendCallbackPage(
      res,
      403,
      connectPage({
        title: "Can't connect while impersonating",
        body: "Stop impersonating, then connect this account yourself.",
        icon: LOCK_ICON,
      }),
    );
  }
  const provider = ctx.params.provider!;
  const code = url.searchParams.get("code") ?? "";
  const stateParam = url.searchParams.get("state") ?? "";
  const providerError = url.searchParams.get("error");
  if (providerError) return sendJson(res, 400, { error: "oauth_denied", message: providerError });
  if (!code || !stateParam) return sendJson(res, 400, { error: "bad_request", message: "code and state required" });
  let state;
  try {
    state = await resumeOAuthFlow(deps, ctx.signingKeys, stateParam);
    if (state.provider !== provider) throw new Error("OAuth provider mismatch");
    if (state.orgId !== undefined && state.orgId !== configOrgId()) {
      throw new Error("OAuth state is for a different org");
    }
    if (!samePerson(actor, state.principalId)) {
      audit(ctx, {
        principalId: ctx.actor!.p,
        action: "connector.oauth.callback.wrong_recipient",
        resource: provider,
        scopeLabel: state.principalId,
      });
      const label = oauthProvider(provider)?.label ?? provider;
      return sendCallbackPage(
        res,
        403,
        connectPage({
          title: "This connection was started by someone else",
          body: `You're signed in as a different account than the one that started connecting ${label}. No tokens were saved.`,
          ...(deps.portalUrl
            ? {
                action: `<a class="btn primary" href="/connect/${encodeURIComponent(provider)}/self-connect">Connect my ${escapeHtml(label)}</a>`,
              }
            : {}),
          icon: LOCK_ICON,
        }),
      );
    }
    if (!(await deps.replayDedupe.claim(`oauth:${state.nonce}`, state.issuedAt + OAUTH_STATE_MAX_AGE_MS))) {
      throw new Error("OAuth state was already used or replay protection is unavailable");
    }
    const accountType = state.accountType ?? "default";
    const client = await deps.resolveClient(provider, { accountType });
    const { hosts, token } = await exchangeCode(provider, code, state.redirectUri, {
      client,
      fetchImpl: deps.oauthFetch,
      accountType,
      ...(state.codeVerifier ? { codeVerifier: state.codeVerifier } : {}),
    });
    if (!token.accessToken) throw new Error("oauth exchange returned an empty access token");
    const stamped = { ...token, clientRef: client.clientRef, accountType, orgId: configOrgId() };
    const linkedBefore = await principalHasProvider(deps, provider, state.principalId, (st) => st.connected);
    for (const host of hosts)
      await deps.connectorTokens.setConnectorToken(host, state.principalId, stamped, accountType);
    audit(ctx, {
      principalId: state.principalId,
      action: "connector.oauth.connected",
      resource: provider,
      scopeLabel: state.principalId,
    });
    if (!linkedBefore)
      deps.connectionWake({
        principal: state.principalId,
        connector: oauthProvider(provider)?.label ?? provider,
        linkId: `oauth:${state.nonce}`,
        sessionId: returnPathSession(state.returnTo),
      });
    if (state.consentLinkId && deps.consentLinks) {
      await deps.consentLinks.redeem(state.consentLinkId).catch(swallowAs("connectors: redeem consent link", null));
    }
    if (state.returnTo) {
      const dest = new URL(state.returnTo, "http://localhost");
      dest.searchParams.set("connector", provider);
      dest.searchParams.set("status", "connected");
      return sendRedirect(res, `${dest.pathname}${dest.search}${dest.hash}`);
    }
    return sendJson(res, 200, { ok: true, provider, principalId: state.principalId, hosts });
  } catch (e) {
    return sendJson(res, 400, { error: "oauth_callback_failed", message: errMessage(e) });
  }
}

async function principalHasProvider(
  deps: ServerDeps,
  provider: string,
  principalId: string,
  usable = (st: OAuthTokenStatus) => st.connected && !st.needsReconnect,
): Promise<boolean> {
  const p = oauthProvider(provider);
  if (!p) return false;
  for (const host of p.hosts) {
    for (const at of ACCOUNT_TYPES) {
      const st = await deps.connectorTokens
        .connectorTokenStatus(host, principalId, at)
        .catch(swallowAs("connectors: token status", { connected: false } as OAuthTokenStatus));
      if (usable(st)) return true;
    }
  }
  return false;
}

async function consentRedeem(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const clicker = personKey(ctx.actor?.p);
  if (!clicker) return sendJson(res, 401, { error: "unauthorized", message: "sign in to complete this connection" });
  const linkId = decodeURIComponent(ctx.params.linkId ?? "");
  const peeked = await deps.consentLinks.peek(linkId);
  if (!peeked.ok) {
    return sendJson(res, 200, { status: peeked.reason === "expired" ? "expired" : "invalid" });
  }
  const rec = peeked.rec;
  if (rec.orgId !== undefined && rec.orgId !== configOrgId()) return sendJson(res, 200, { status: "invalid" });
  if (!oauthProvider(rec.provider)) return sendJson(res, 200, { status: "invalid" });
  if (!samePerson(clicker, rec.principalId)) {
    const clickerConnected = await principalHasProvider(deps, rec.provider, clicker);
    audit(ctx, {
      principalId: clicker,
      action: "connector.oauth.consent.wrong_recipient",
      resource: rec.provider,
      scopeLabel: rec.principalId,
    });
    return sendJson(res, 200, {
      status: "wrong_recipient",
      provider: rec.provider,
      intended: rec.principalId,
      clickerConnected,
    });
  }
  try {
    const client = await deps.resolveClient(rec.provider, { accountType: rec.accountType });
    if (client.redirectAllowlist && !client.redirectAllowlist.includes(rec.redirectUri)) {
      return sendJson(res, 400, {
        error: "redirect_not_allowed",
        message: "redirectUri is not registered for this client",
      });
    }
    const returnTo = safeReturnTo(url.searchParams.get("returnTo")) ?? rec.returnTo;
    const codeVerifier = oauthProvider(rec.provider)?.pkce ? generateCodeVerifier() : undefined;
    const state = await beginOAuthFlow(deps, ctx.signingKeys, {
      provider: rec.provider,
      principalId: rec.principalId,
      redirectUri: rec.redirectUri,
      orgId: configOrgId(),
      ...(rec.accountType !== "default" ? { accountType: rec.accountType } : {}),
      clientRef: client.clientRef,
      ...(returnTo ? { returnTo } : {}),
      ...(codeVerifier ? { codeVerifier } : {}),
      consentLinkId: linkId,
    });
    const consentUrl = authorizeUrl(rec.provider, {
      redirectUri: rec.redirectUri,
      state,
      client,
      accountType: rec.accountType,
      ...(codeVerifier ? { codeChallenge: codeChallengeS256(codeVerifier) } : {}),
    });
    audit(ctx, {
      principalId: rec.principalId,
      action: "connector.oauth.consent.redeem",
      resource: rec.provider,
      scopeLabel: rec.principalId,
    });
    return sendJson(res, 200, { status: "authorize", authorizeUrl: consentUrl });
  } catch (e) {
    return sendJson(res, 501, { error: "oauth_not_configured", message: errMessage(e) });
  }
}

async function consentMint(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, capability } = ctx;
  if (!capability)
    return sendJson(res, 401, { error: "unauthorized", message: "oauth-consent capability token required" });
  if (!requirePersonAuthority(ctx)) return;
  const b = body as {
    provider?: unknown;
    accountType?: unknown;
    redirectUri?: unknown;
    returnTo?: unknown;
    intendedPrincipalId?: unknown;
  };
  const provider = typeof b.provider === "string" ? b.provider : "";
  if (!oauthProvider(provider))
    return sendJson(res, 404, { error: "not_found", message: `unknown OAuth provider: ${provider}` });
  const accountType = parseAccountType(typeof b.accountType === "string" ? b.accountType : null);
  const base = deps.publicUrl ? deps.publicUrl.replace(/\/$/, "") : "";
  const intendedPrincipalId = personKey(typeof b.intendedPrincipalId === "string" ? b.intendedPrincipalId : "");
  if (intendedPrincipalId && !samePerson(intendedPrincipalId, capability.actorId)) {
    const selfConnect = deps.portalUrl
      ? `send them ${deps.portalUrl.replace(/\/$/, "")}/connect/${encodeURIComponent(provider)}/self-connect (no token needed; signing in there is what identifies them)`
      : "tell them to open the Connectors page in the org's web UI and connect it themselves";
    return sendJson(res, 400, {
      error: "bad_request",
      message: `consent links are only mintable for yourself — to get someone else connected, ${selfConnect}`,
    });
  }
  let redirectUri = "";
  if (base) redirectUri = oauthCallbackUrl(base, provider);
  else if (typeof b.redirectUri === "string") redirectUri = b.redirectUri;
  if (!redirectUri)
    return sendJson(res, 400, {
      error: "bad_request",
      message: "no public callback configured (set PUBLIC_WEB_URL) and no redirectUri supplied",
    });
  let client;
  try {
    client = await deps.resolveClient(provider, { accountType });
  } catch (e) {
    return sendJson(res, 501, { error: "oauth_not_configured", message: errMessage(e) });
  }
  if (base) {
    if (client.redirectAllowlist && !client.redirectAllowlist.includes(redirectUri)) {
      return sendJson(res, 400, {
        error: "redirect_not_allowed",
        message: "redirectUri is not registered for this client",
      });
    }
  } else if (!client.redirectAllowlist || !client.redirectAllowlist.includes(redirectUri)) {
    return sendJson(res, 400, {
      error: "redirect_not_allowed",
      message: "set PUBLIC_WEB_URL, or supply a redirectUri registered in the client's redirect allowlist",
    });
  }
  const returnTo =
    safeReturnTo(typeof b.returnTo === "string" ? b.returnTo : null) ??
    (deps.portalUrl ? keychainRowPath(provider) : undefined);
  const { linkId } = await deps.consentLinks.mint({
    principalId: capability.actorId,
    orgId: configOrgId(),
    provider,
    accountType,
    redirectUri,
    ...(returnTo ? { returnTo } : {}),
  });
  audit(ctx, {
    principalId: capability.actorId,
    action: "connector.oauth.consent.mint",
    resource: provider,
    scopeLabel: capability.actorId,
  });
  const connectPath = `/connect/redeem/${linkId}?p=${encodeURIComponent(provider)}`;
  return sendJson(res, 200, {
    provider,
    accountType,
    connectPath,
    connectUrl: base ? `${base}${connectPath}` : connectPath,
  });
}

interface OAuthStart {
  provider: string;
  principalId: string;
  redirectUri: string;
  returnTo: string | undefined;
  accountType: AccountType;
}

async function oauthStart(ctx: ApiCtx): Promise<void> {
  const { url, pathname, deps } = ctx;
  const provider = parseOAuthRoute(pathname)!.provider;
  return startOAuth(ctx, {
    provider,
    principalId: url.searchParams.get("principalId") ?? "",
    redirectUri: url.searchParams.get("redirectUri") ?? "",
    returnTo:
      safeReturnTo(url.searchParams.get("returnTo")) ?? (deps.portalUrl ? keychainRowPath(provider) : undefined),
    accountType: parseAccountType(url.searchParams.get("accountType")),
  });
}

async function browserOAuthStart(ctx: ApiCtx): Promise<void> {
  if (!ctx.actor || !ctx.deps.portalUrl)
    return sendJson(ctx.res, 401, { error: "unauthorized", message: "portal identity required" });
  const base = ctx.deps.portalUrl.replace(/\/$/, "");
  const provider = ctx.params.provider!;
  const body = isObj(ctx.body) ? ctx.body : {};
  const returnTo = appReturnPath(body, safeReturnTo(body.returnTo) ?? keychainRowPath(provider));
  if (!returnTo) return sendJson(ctx.res, 400, { error: "invalid_return_state" });
  return startOAuth(ctx, {
    provider,
    principalId: ctx.actor.p,
    redirectUri: `${base}/v1/connectors/oauth/${encodeURIComponent(provider)}/callback`,
    returnTo,
    accountType: "default",
  });
}

async function startOAuth(ctx: ApiCtx, start: OAuthStart): Promise<void> {
  const { res, deps } = ctx;
  const provider = oauthProvider(start.provider);
  if (!provider)
    return sendJson(res, 404, { error: "not_found", message: `unknown OAuth provider: ${start.provider}` });
  const { principalId, redirectUri, accountType, returnTo } = start;
  if (!principalId || !redirectUri)
    return sendJson(res, 400, { error: "bad_request", message: "principalId and redirectUri required" });
  try {
    const client = await deps.resolveClient(start.provider, { accountType });
    if (client.redirectAllowlist && !client.redirectAllowlist.includes(redirectUri)) {
      return sendJson(res, 400, {
        error: "redirect_not_allowed",
        message: "redirectUri is not registered for this client",
      });
    }
    const codeVerifier = provider.pkce ? generateCodeVerifier() : undefined;
    const state = await beginOAuthFlow(deps, ctx.signingKeys, {
      provider: start.provider,
      principalId,
      redirectUri,
      orgId: configOrgId(),
      ...(accountType !== "default" ? { accountType } : {}),
      clientRef: client.clientRef,
      ...(returnTo ? { returnTo } : {}),
      ...(codeVerifier ? { codeVerifier } : {}),
    });
    const consentUrl = authorizeUrl(start.provider, {
      redirectUri,
      state,
      client,
      accountType,
      ...(codeVerifier ? { codeChallenge: codeChallengeS256(codeVerifier) } : {}),
    });
    audit(ctx, {
      principalId,
      action: "connector.oauth.start",
      resource: start.provider,
      scopeLabel: principalId,
    });
    return sendJson(res, 200, {
      provider: start.provider,
      principalId,
      accountType,
      hosts: provider.hosts,
      authorizeUrl: consentUrl,
    });
  } catch (e) {
    return sendJson(res, 501, { error: "oauth_not_configured", message: errMessage(e) });
  }
}

async function oauthStatus(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const access = resolveSelfRead(ctx, {
    botMessage: "bot turns cannot read connector status",
    privateOnlyMessage: "connector status is only available in your own private conversation",
  });
  if (!access) return;
  const { principalId } = access;
  audit(ctx, { principalId, action: "connector.oauth.status", resource: "connectors", scopeLabel: principalId });
  return sendJson(res, 200, {
    principalId,
    providers: await connectorProviderStatus(deps, deps.connectorTokens, principalId),
  });
}

async function oauthRevoke(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, capability } = ctx;
  if (!requirePersonAuthority(ctx)) return;
  const b = body as Record<string, unknown>;
  let principalId = typeof b.principalId === "string" ? b.principalId : "";
  if (capability) {
    principalId = personKey(principalId) || capability.actorId;
    if (!samePerson(principalId, capability.actorId)) {
      const members = capability.keychainMembers ?? [];
      if (!members.some((m) => samePerson(m.id, principalId))) {
        return sendJson(res, 400, {
          error: "bad_request",
          message: "principalId must be a member of this conversation",
        });
      }
    }
  }
  const providerName = typeof b.provider === "string" ? b.provider : "";
  const host = typeof b.host === "string" ? b.host : "";
  if (!principalId || (!providerName && !host)) {
    return sendJson(res, 400, { error: "bad_request", message: "principalId and provider or host required" });
  }
  if (providerName) {
    const provider = oauthProvider(providerName);
    if (!provider)
      return sendJson(res, 404, { error: "not_found", message: `unknown OAuth provider: ${providerName}` });
    for (const h of provider.hosts)
      for (const at of ACCOUNT_TYPES) await deps.connectorTokens.deleteConnectorToken(h, principalId, at);
    audit(ctx, {
      principalId: capability?.actorId ?? principalId,
      action: "connector.oauth.revoked",
      resource: providerName,
      scopeLabel: principalId,
    });
    return sendJson(res, 200, { ok: true, principalId, provider: providerName, hosts: provider.hosts });
  }
  for (const at of ACCOUNT_TYPES) await deps.connectorTokens.deleteConnectorToken(host, principalId, at);
  audit(ctx, {
    principalId: capability?.actorId ?? principalId,
    action: "connector.oauth.revoked",
    resource: host,
    scopeLabel: principalId,
  });
  return sendJson(res, 200, { ok: true, principalId, host });
}

async function setToken(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const b = body as Record<string, unknown>;
  const host = typeof b.host === "string" ? b.host : "";
  const principalId = typeof b.principalId === "string" ? b.principalId : "";
  const accessToken = typeof b.accessToken === "string" ? b.accessToken : "";
  const expiresAt = normalizeInboundExpiresAt(b.expiresAt);
  if (!expiresAt.ok) return sendJson(res, 400, { error: "bad_request", message: expiresAt.message });
  if (!host || !principalId || !accessToken) {
    return sendJson(res, 400, { error: "bad_request", message: "host, principalId, accessToken required" });
  }
  await deps.connectorTokens.setConnectorToken(host, principalId, {
    accessToken,
    ...(typeof b.refreshToken === "string" ? { refreshToken: b.refreshToken } : {}),
    ...(expiresAt.value !== undefined ? { expiresAt: expiresAt.value } : {}),
  });
  audit(ctx, { principalId, action: "connector.token.set", resource: host, scopeLabel: principalId });
  return sendJson(res, 200, { ok: true });
}

async function catalog(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const entries = await Promise.all(
    Object.entries(PROVIDERS).map(async ([name, p]) => ({
      provider: name,
      hosts: p.hosts,
      scopes: p.scopes,
      consentMode: p.consentMode,
      redirectPath: p.redirectPath,
      setupGuide: p.setupGuide,
      configured: await providerConfigured(deps, name),
    })),
  );
  return sendJson(res, 200, { catalog: entries });
}

export async function gmailSent(ctx: ApiCtx): Promise<void> {
  const principal = ctx.actor?.p;
  ctx.res.setHeader("Cache-Control", "no-store");
  if (!principal) return sendJson(ctx.res, 403, { error: "forbidden", message: "Sign in to read sent mail." });
  const requestedAccountType = ctx.url.searchParams.get("accountType");
  if (requestedAccountType !== null && !isAccountType(requestedAccountType))
    return sendJson(ctx.res, 400, { error: "bad_request" });
  const pageToken = ctx.url.searchParams.get("pageToken") ?? undefined;
  if (pageToken && pageToken.length > 2048) return sendJson(ctx.res, 400, { error: "bad_request" });
  try {
    let accountType: AccountType | undefined;
    let auth: DerivedOAuthAuth | null | undefined;
    let authError: unknown;
    for (const candidate of requestedAccountType ? [requestedAccountType] : ACCOUNT_TYPES) {
      try {
        auth = await ctx.deps.connectorTokens.connectorDerivedAuth("gmail.googleapis.com", principal, candidate);
        if (auth) {
          accountType = candidate;
          break;
        }
      } catch (error) {
        authError ??= error;
      }
    }
    if (!auth && authError) throw authError;
    if (!auth || !accountType)
      return sendJson(ctx.res, 409, {
        error: "not_connected",
        message: "Connect this Google account in Settings to see sent mail.",
      });
    return sendJson(ctx.res, 200, {
      ...(ctx.params.messageId
        ? await getSentEmail(auth.accessToken, ctx.params.messageId)
        : await listSentEmails(auth.accessToken, pageToken)),
      accountType,
    });
  } catch (error) {
    const upstream = error instanceof GmailApiError ? error.status : 0;
    const reconnect = upstream === 401 || upstream === 403;
    let status = upstream === 404 ? 404 : 502;
    if (reconnect) status = 409;
    return sendJson(ctx.res, status, {
      error: "gmail_unavailable",
      message: reconnect ? "Reconnect Google to read sent mail." : "Couldn't load sent mail from Gmail. Try again.",
    });
  }
}

export const connectorRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...forInboxLoopsPeople([
    { method: "GET", path: "/v1/connectors/gmail/sent/:messageId", actor: "person", auth: "source", handle: gmailSent },
    { method: "GET", path: "/v1/connectors/gmail/sent", actor: "person", auth: "source", handle: gmailSent },
  ]),
  { method: "POST", path: "/v1/connectors/oauth/consent/mint", auth: { aud: "oauth-consent" }, handle: consentMint },
  {
    method: "GET",
    path: "/v1/connectors/oauth/consent/redeem/:linkId",
    actor: "person",
    auth: "source",
    handle: consentRedeem,
  },
  {
    method: "GET",
    path: "/v1/connectors/oauth/:provider/callback",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: oauthCallback,
  },
  {
    method: "POST",
    path: "/v1/connectors/oauth/:provider/start",
    browser: "self",
    actor: "person",
    auth: "source",
    handle: browserOAuthStart,
  },
  { method: "GET", path: "/v1/app-return", auth: "public", tenant: "none", handle: appReturn },
  {
    match: (m, p) => m === "GET" && parseOAuthRoute(p)?.action === "start",
    actor: "query.principalId",
    auth: "source",
    handle: oauthStart,
  },
  {
    method: "GET",
    path: "/v1/connectors/oauth/status",
    browser: true,
    actor: "query.principalId",
    auth: "either",
    handle: oauthStatus,
  },
  {
    method: "POST",
    path: "/v1/connectors/oauth/revoke",
    browser: "self",
    actor: "body.principalId",
    auth: "either",
    handle: oauthRevoke,
  },
  { method: "POST", path: "/v1/connectors/token", actor: "body.principalId", auth: "source", handle: setToken },
  { method: "GET", path: "/v1/connectors/catalog", browser: "self", actor: "person", auth: "either", handle: catalog },
];
