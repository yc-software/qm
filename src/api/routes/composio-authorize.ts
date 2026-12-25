import { APPROVAL_LIFETIME_MS } from "../../types.ts";
import { reconnectKey } from "./composio-reconnect.ts";
import { externalOrgId } from "../../tenants/external-org.ts";
import { mintSignedPayload } from "../../auth/signed-token.ts";
import { orgId } from "../../config.ts";
import { canonicalPerson } from "../../directory/person.ts";
import { createExactSecretValueMasker } from "../../security/secret-masking.ts";
import { scopeId } from "../../types.ts";
import { errMessage, reportFailure } from "../../util/errors.ts";
import { redactSecrets } from "../../../plugins/chassis/src/redact-secrets.ts";
import { sendJson } from "../http.ts";
import { appReturnPath } from "./connectors.ts";
import {
  activeOwnedAccount,
  isAccountId,
  composioUnavailable,
  composioUserId,
  credential,
  externalApps,
  request,
} from "./composio.ts";
import { returnPathSession } from "../../connectors/connection-wake.ts";
import { isToolkitId } from "../../mcp/connector-apps.ts";
import { audit, isObj, requirePersonAuthority } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

export function composioCallbackUrl(publicUrl: string | undefined, returnTo: unknown, state: unknown): string | null {
  if (!publicUrl || typeof returnTo !== "string" || typeof state !== "string" || !/^[a-zA-Z0-9_-]{20,100}$/.test(state))
    return null;
  if (!returnTo.startsWith("/") || returnTo.startsWith("//") || /[\\\r\n]/.test(returnTo) || returnTo.length > 4096)
    return null;
  const base = new URL(publicUrl);
  const target = new URL(returnTo, base);
  const prefix = base.pathname.replace(/\/$/, "");
  if (
    target.origin !== base.origin ||
    !(
      target.pathname === `${prefix}/` ||
      target.pathname === `${prefix}/settings` ||
      target.pathname === `${prefix}/settings/connections` ||
      new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/s/[a-zA-Z0-9_-]+$`).test(target.pathname)
    )
  )
    return null;
  for (const key of ["status", "error", "connectedAccountId", "composioReturn"]) target.searchParams.delete(key);
  target.hash = "";
  target.searchParams.set("composioReturn", state);
  return target.href;
}

async function authorize(ctx: ApiCtx, linkSlack: boolean, callbackUrl: unknown): Promise<void> {
  if (!requirePersonAuthority(ctx)) return;
  const access = await credential(ctx, true);
  if (!access) return;
  const body = (ctx.body ?? {}) as { toolkit?: unknown; replaces?: unknown };
  const toolkit = linkSlack ? "slack" : body.toolkit;
  if (linkSlack && (!ctx.deps.signingSecret || ctx.actor?.imp))
    return sendJson(ctx.res, 403, { error: "link_unavailable", message: "Sign in as yourself to connect Slack." });
  if (!isToolkitId(toolkit)) return sendJson(ctx.res, 400, { error: "invalid_toolkit" });
  const external = (await externalApps(ctx)).find((app) => app.toolkit === toolkit);
  if (external)
    return sendJson(ctx.res, 409, {
      error: "connect_elsewhere",
      connectUrl: external.connectUrl,
      connector: external.connector,
      message: `${external.name} connects at ${external.connectUrl}, not through this API. Give the person that link; once it is connected, use the ${external.connector} connector's tools for ${external.name}.`,
    });
  if (!access.key) return composioUnavailable(ctx, 403);
  if (callbackUrl !== undefined) {
    try {
      if (typeof callbackUrl !== "string" || callbackUrl.length > 4096) throw new Error("Invalid callback");
      const callback = new URL(callbackUrl);
      if (
        callback.username ||
        callback.password ||
        callback.hash ||
        !(
          callback.protocol === "https:" ||
          (callback.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname))
        )
      )
        throw new Error("Invalid callback");
    } catch {
      return sendJson(ctx.res, 400, { error: "invalid_callback" });
    }
  }
  const userId = composioUserId(externalOrgId(), canonicalPerson(access.principal));
  try {
    const replaces = toolkit === "gmail" && typeof body.replaces === "string" ? body.replaces : undefined;
    const original = isAccountId(replaces)
      ? await activeOwnedAccount(ctx, { key: access.key, principal: access.principal }, replaces)
      : null;
    if (replaces !== undefined && original?.toolkit !== toolkit)
      return sendJson(ctx.res, 403, { error: "connection_not_authorized" });
    const session = await request(ctx, access.key, "/tool_router/session", {
      user_id: userId,
      toolkits: { enable: [toolkit] },
      manage_connections: { enable: false },
      workbench: { enable: false },
    });
    if (typeof session.session_id !== "string" || !/^trs_[a-zA-Z0-9_-]+$/.test(session.session_id))
      throw new Error("Invalid session");
    const wakeSession =
      ctx.capability?.sessionId ?? returnPathSession(typeof callbackUrl === "string" ? callbackUrl : null);
    const link = await request(ctx, access.key, `/tool_router/session/${encodeURIComponent(session.session_id)}/link`, {
      toolkit,
      ...(callbackUrl ? { callback_url: callbackUrl } : {}),
    });
    if (!isAccountId(link.connected_account_id)) throw new Error("Invalid account");
    const expiresAt = Date.now() + 20 * 60_000;
    await ctx.deps.composioReturns.put(`${userId}:${link.connected_account_id}`, {
      url: typeof callbackUrl === "string" ? callbackUrl : null,
      toolkit,
      expiresAt,
      ...(!linkSlack && typeof body.replaces !== "string"
        ? {
            wake: {
              principal: access.principal,
              accountId: link.connected_account_id,
              sessionId: wakeSession,
            },
          }
        : {}),
    });
    const url = new URL(String(link.redirect_url));
    if (
      !(
        (url.origin === "https://connect.composio.dev" && /^\/link\/lk_[a-zA-Z0-9_-]+$/.test(url.pathname)) ||
        (url.origin === "https://app.composio.dev" && /^\/link\/lt_[a-zA-Z0-9_-]+$/.test(url.pathname))
      ) ||
      url.username ||
      url.password
    )
      throw new Error("Invalid authorization URL");
    if (original)
      await ctx.deps.composioReturns.put(reconnectKey(original.account), {
        toolkit,
        url: null,
        expiresAt: expiresAt + APPROVAL_LIFETIME_MS,
        replacementId: link.connected_account_id,
      });
    audit(ctx, {
      principalId: access.principal,
      action: "composio.authorize",
      resource: toolkit,
      scopeLabel: scopeId("personal", access.principal),
    });
    const ticket = linkSlack
      ? await mintSignedPayload(
          {
            purpose: "slack-account-link",
            principal: access.principal,
            org: orgId(),
            accountId: link.connected_account_id,
            sessionId: wakeSession,
            exp: Date.now() + 20 * 60_000,
          },
          ctx.deps.signingSecret!,
        )
      : undefined;
    return sendJson(ctx.res, 200, {
      url: url.href,
      accountId: link.connected_account_id,
      ...(replaces ? { replaces } : {}),
      ...(ticket ? { ticket } : {}),
    });
  } catch (error) {
    const mask = createExactSecretValueMasker([access.key]);
    reportFailure("composio: authorize", new Error(mask(redactSecrets(errMessage(error)))), `toolkit=${toolkit}`);
    return sendJson(ctx.res, 502, {
      error: "composio_authorization_failed",
      message: "Could not start authorization. Please try again.",
    });
  }
}

async function authorizeToolkit(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  if (ctx.capability) return authorize(ctx, false, body.callbackUrl);
  ctx.res.setHeader("Cache-Control", "no-store");
  const callbackUrl = composioCallbackUrl(ctx.deps.portalUrl, body.returnTo, body.state);
  if (!callbackUrl && (body.returnTo !== undefined || body.state !== undefined))
    return sendJson(ctx.res, 400, { error: "invalid_return_url" });
  return authorize(ctx, false, callbackUrl ? appCallbackUrl(body, callbackUrl) : undefined);
}

async function authorizeSlack(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const callback = composioCallbackUrl(ctx.deps.portalUrl, body.returnTo, body.state);
  if (!callback) return sendJson(ctx.res, 400, { error: "invalid_return_url" });
  const url = new URL(callback);
  url.searchParams.delete("composioReturn");
  url.searchParams.set("slackReturn", String(body.state));
  ctx.res.setHeader("Cache-Control", "no-store");
  return authorize(ctx, true, appCallbackUrl(body, url.href));
}

function appCallbackUrl(body: Record<string, unknown>, callbackUrl: string): string {
  const web = new URL(callbackUrl);
  return new URL(appReturnPath(body, `${web.pathname}${web.search}`)!, web).href;
}

export const composioAuthorizeRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "POST",
    path: "/v1/composio/authorize",
    browser: true,
    actor: "person",
    auth: "either",
    handle: authorizeToolkit,
  },
  {
    method: "POST",
    path: "/v1/composio/slack/authorize",
    browser: true,
    actor: "person",
    auth: "source",
    handle: authorizeSlack,
  },
];
