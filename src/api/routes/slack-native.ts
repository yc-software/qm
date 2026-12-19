import type { AuthTestResponse } from "@slack/web-api";
import { slackApiCall, workspaceSlackBotToken } from "../../slack/web-client.ts";
import { personIds, samePerson } from "../../directory/person.ts";
import { ACCOUNT_TYPES } from "../../connectors/oauth.ts";
import type { ApiCtx } from "./route.ts";

export async function nativeSlackConfigured(ctx: ApiCtx): Promise<boolean> {
  try {
    await ctx.deps.resolveClient("slack", {});
    return Boolean(ctx.deps.connectorTokens);
  } catch {
    return false;
  }
}

export async function workspaceTeamId(ctx: ApiCtx): Promise<string | undefined> {
  const installation = await ctx.deps.slackInstallation.get();
  if (installation?.teamId) return installation.teamId;
  const botToken = installation?.botToken ?? (await workspaceSlackBotToken(ctx.deps, ctx.tenant?.id));
  if (!botToken) return undefined;
  const bot = await slackApiCall<AuthTestResponse>(botToken, "auth.test", undefined, ctx.deps.slackWebClient);
  return bot.ok ? bot.team_id : undefined;
}

export async function nativeSlackConnection(ctx: ApiCtx, principal = ctx.actor!.p) {
  for (const id of personIds(principal)) {
    for (const accountType of ACCOUNT_TYPES) {
      const auth = await ctx.deps.connectorTokens.connectorDerivedAuth("slack.com", id, accountType);
      if (!auth) continue;
      const call = (method: string, payload?: Record<string, unknown>, token = auth.accessToken) =>
        slackApiCall<AuthTestResponse & { ts?: string }>(token, method, payload, ctx.deps.slackWebClient);
      const identity = await call("auth.test");
      if (!identity.ok || identity.bot_id || !identity.user_id || !identity.team_id) continue;
      const member = (await ctx.deps.directory.getBySlackIds([identity.user_id])).get(identity.user_id);
      if (!member || member.type !== "internal" || !samePerson(member.principalId, principal)) continue;
      const teamId = await workspaceTeamId(ctx);
      if (!teamId || teamId !== identity.team_id) continue;
      return { call, user: identity.user ?? member.displayName, workspace: identity.team };
    }
  }
  return null;
}
