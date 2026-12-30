import { sendJson } from "../../http.ts";
import { activeAdminOutranks, audit, authorizeAdmin, orgScope, type AuthorizedAdmin } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { errMessage, reportFailure } from "../../../util/errors.ts";
import { isObj } from "../../../util/objects.ts";
import { validateSlackInstallation } from "../../../surfaces/slack-installation.ts";
import { SlackInstallStartError } from "../../../surfaces/slack-managed.ts";
import { slackBotManifestCreationUrl } from "../../../surfaces/slack-manifest.ts";
import { envSlackEligible, slackWorkspaceSource } from "../../../slack/web-client.ts";
import { resolveBranding } from "../../../resolution/branding.ts";

async function outranked(ctx: ApiCtx, actor: AuthorizedAdmin): Promise<boolean> {
  return actor.role === "owner" && (await activeAdminOutranks(ctx.deps, tenantOf(ctx), actor.id));
}

async function authorizeSlackConnect(ctx: ApiCtx, scope: string): Promise<AuthorizedAdmin | null> {
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor || !(await outranked(ctx, actor))) return actor;
  sendJson(ctx.res, 403, {
    error: "forbidden",
    message: "admin access required: an admin with a higher role than yours must connect Slack",
  });
  return null;
}

export async function getSlackInstallation(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const canConnect = !(await outranked(ctx, actor));
  audit(ctx, {
    principalId: actor.id,
    action: "slack-installation.read",
    resource: "slack-installation",
    scopeLabel: scope,
  });
  const branding = await resolveBranding(ctx.deps.config, scope, ctx.deps.brandingDefault);
  const name = ctx.url.searchParams.get("name")?.trim();
  const createUrl = slackBotManifestCreationUrl(name || branding.selfLabel);
  const envEligible = envSlackEligible(ctx.deps, tenantOf(ctx));
  const status = await ctx.deps.slackInstallation.status();
  if (!status.managed && envEligible && ctx.deps.slackEnvironmentState === "configured") {
    return sendJson(ctx.res, 200, { configured: true, managed: false, source: "environment", createUrl, canConnect });
  }
  if (ctx.deps.managedSlack) {
    const installation = await ctx.deps.slackInstallation.get();
    const origin = ctx.deps.portalUrl ?? ctx.deps.publicUrl;
    const installUrl = origin ? new URL("/settings/slack-settings?slack=install", origin).href : undefined;
    let setup;
    let setupUnavailable = false;
    try {
      const progress = await ctx.deps.managedSlack.setupStatus();
      if (progress?.companyOwned && origin) {
        setup = {
          ...progress,
          tokenUrl: "https://api.slack.com/apps",
          submitUrl: new URL("/settings/slack-settings?slack=setup", origin).href,
          installUrl,
          statusUrl: new URL("/api/admin/slack-installation", origin).href,
        };
      }
    } catch (error) {
      setupUnavailable = true;
      reportFailure("slack-installation.setup-status", error);
    }
    return sendJson(ctx.res, 200, {
      ...status,
      setup,
      setupUnavailable,
      source: installation?.appToken ? "admin" : "service",
      installAvailable: !setupUnavailable,
      ...(setupUnavailable ? {} : { installUrl }),
      createUrl,
      canConnect,
    });
  }
  if (status.managed) return sendJson(ctx.res, 200, { ...status, source: "admin", createUrl, canConnect });
  return sendJson(ctx.res, 200, {
    configured: false,
    managed: false,
    source: envEligible && ctx.deps.slackEnvironmentState === "partial" ? "invalid_environment" : "none",
    createUrl,
    canConnect,
  });
}

export async function putSlackInstallation(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeSlackConnect(ctx, scope);
  if (!actor) return;
  const body = ctx.body as { botToken?: unknown; appToken?: unknown; signingSecret?: unknown };
  const botToken = typeof body.botToken === "string" ? body.botToken.trim() : "";
  const appToken = typeof body.appToken === "string" ? body.appToken.trim() : "";
  const signingSecret = typeof body.signingSecret === "string" ? body.signingSecret.trim() : "";
  try {
    if (signingSecret && !appToken) {
      const prov = await ctx.deps.slackInstallation.attachHttpApp({
        botToken,
        signingSecret,
        updatedBy: actor.id,
      });
      audit(ctx, {
        principalId: actor.id,
        action: "slack-installation.update",
        resource: "slack-installation",
        scopeLabel: scope,
      });
      return sendJson(ctx.res, 200, { ...prov, configured: true, managed: true, source: "admin" });
    }
    const workspace = await validateSlackInstallation(
      botToken,
      appToken,
      ctx.deps.slackInstallationFetch,
      ctx.deps.slackInstallationSocketAppId,
    );
    const status = await ctx.deps.slackInstallation.set({ botToken, appToken, ...workspace, updatedBy: actor.id });
    audit(ctx, {
      principalId: actor.id,
      action: "slack-installation.update",
      resource: "slack-installation",
      scopeLabel: scope,
    });
    return sendJson(ctx.res, 200, { ...status, source: "admin" });
  } catch (error) {
    return sendJson(ctx.res, 400, { error: "invalid_slack_installation", message: errMessage(error) });
  }
}

export async function deleteSlackInstallation(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const deleteRemote =
    ctx.url.searchParams.get("deleteRemote") === "true" ||
    Boolean((ctx.body as { deleteRemote?: unknown } | undefined)?.deleteRemote === true);
  await ctx.deps.slackInstallation.deleteApp({ updatedBy: actor.id, deleteRemote });
  audit(ctx, {
    principalId: actor.id,
    action: "slack-installation.delete",
    resource: "slack-installation",
    scopeLabel: scope,
  });
  return sendJson(ctx.res, 200, { configured: false, managed: true, source: "admin" });
}

export async function startSlackInstallation(ctx: ApiCtx): Promise<void> {
  const actor = await authorizeSlackConnect(ctx, orgScope(ctx.deps));
  if (!actor) return;
  if (!ctx.deps.managedSlack) return sendJson(ctx.res, 404, { error: "not_configured" });
  try {
    const step = (ctx.body as { step?: unknown } | undefined)?.step ?? "install";
    if (step !== "setup" && step !== "install") return sendJson(ctx.res, 400, { error: "invalid_step" });
    const origin = ctx.req.headers.origin;
    const result = await ctx.deps.managedSlack.start(step, typeof origin === "string" ? origin : undefined);
    return sendJson(ctx.res, 200, result);
  } catch (error) {
    reportFailure("slack-installation: start", error);
    return sendJson(ctx.res, 502, {
      error: "slack_installation_unavailable",
      message:
        error instanceof SlackInstallStartError
          ? error.message
          : "The Slack installation service didn't respond. Try again in a few minutes.",
    });
  }
}

export async function createSlackInstallation(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeSlackConnect(ctx, scope);
  if (!actor) return;
  const body = (ctx.body ?? {}) as {
    name?: unknown;
    description?: unknown;
    configToken?: unknown;
    refreshToken?: unknown;
    saveOrgConfigToken?: unknown;
    orgDeploy?: unknown;
  };
  const branding = await resolveBranding(ctx.deps.config, scope, ctx.deps.brandingDefault);
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : (branding.selfLabel ?? "qm");
  let configToken: string | undefined;
  if (typeof body.refreshToken === "string" && body.refreshToken.trim()) configToken = body.refreshToken;
  else if (typeof body.configToken === "string") configToken = body.configToken;
  try {
    const created = await ctx.deps.slackInstallation.createApp({
      name,
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(configToken ? { configToken } : {}),
      saveOrgConfigToken: body.saveOrgConfigToken !== false,
      ...(body.orgDeploy === true ? { orgDeploy: true } : {}),
      updatedBy: actor.id,
    });
    audit(ctx, {
      principalId: actor.id,
      action: "slack-installation.create",
      resource: "slack-installation",
      scopeLabel: scope,
    });
    return sendJson(ctx.res, 200, created.status);
  } catch (error) {
    return sendJson(ctx.res, 400, { error: "slack_app_create_failed", message: errMessage(error) });
  }
}

export async function slackOAuthCallback(ctx: ApiCtx): Promise<void> {
  const slackErr = ctx.url.searchParams.get("error");
  const state = ctx.url.searchParams.get("state") ?? "";
  const dot = state.indexOf(".");
  const target = dot > 0 ? state.slice(0, dot) : "base";
  const destPath = target === "base" ? "/settings/slack-settings" : `/personas/${encodeURIComponent(target)}`;
  const base = (ctx.deps.publicUrl ?? ctx.deps.portalUrl ?? "").replace(/\/+$/, "");
  const redirectTo = (query: string) => {
    ctx.res.writeHead(302, { location: `${base}${destPath}?${query}` });
    ctx.res.end();
  };
  if (slackErr) return redirectTo(`slack_error=${encodeURIComponent(slackErr)}`);
  const code = ctx.url.searchParams.get("code") ?? "";
  if (!code || !state) return redirectTo("slack_error=missing_oauth_params");
  try {
    await ctx.deps.slackInstallation.completeOAuth({
      code,
      state,
      workspace: slackWorkspaceSource(ctx.deps, tenantOf(ctx)),
    });
    return redirectTo("slack=connected");
  } catch (error) {
    if (target !== "base" && isObj(error) && error.code === "ratelimited") {
      const method = error.method === "oauth.v2.access" || error.method === "auth.test" ? error.method : "unknown";
      const delay =
        typeof error.retryAfter === "number" && Number.isFinite(error.retryAfter) && error.retryAfter > 0
          ? error.retryAfter
          : undefined;
      reportFailure(
        "slack-installation: throttled persona OAuth",
        error,
        `persona=${target} method=${method} retryAfter=${delay ?? "unknown"}`,
      );
      const retry = delay ? `in ${Math.ceil(delay)} seconds` : "shortly";
      return redirectTo(
        `slack_error=${encodeURIComponent(`Slack is rate-limiting this connection. Try installing the app again ${retry}.`)}`,
      );
    }
    return redirectTo(`slack_error=${encodeURIComponent(errMessage(error))}`);
  }
}

export async function getSlackConfigToken(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  return sendJson(ctx.res, 200, await ctx.deps.slackInstallation.configTokenStatus());
}

export async function putSlackConfigToken(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const body = (ctx.body ?? {}) as { accessToken?: unknown; refreshToken?: unknown };
  try {
    const status = await ctx.deps.slackInstallation.setConfigToken({
      ...(actor.role === "org_admin" ? { workspace: slackWorkspaceSource(ctx.deps, tenantOf(ctx)) } : {}),
      ...(typeof body.accessToken === "string" ? { accessToken: body.accessToken } : {}),
      ...(typeof body.refreshToken === "string" ? { refreshToken: body.refreshToken } : {}),
      updatedBy: actor.id,
    });
    audit(ctx, {
      principalId: actor.id,
      action: "slack-config-token.update",
      resource: "slack-config-token",
      scopeLabel: scope,
    });
    return sendJson(ctx.res, 200, status);
  } catch (error) {
    return sendJson(ctx.res, 400, { error: "invalid_config_token", message: errMessage(error) });
  }
}

export async function deleteSlackConfigToken(ctx: ApiCtx): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  await ctx.deps.slackInstallation.deleteConfigToken();
  audit(ctx, {
    principalId: actor.id,
    action: "slack-config-token.delete",
    resource: "slack-config-token",
    scopeLabel: scope,
  });
  return sendJson(ctx.res, 200, { configured: false, hasRefreshToken: false });
}
