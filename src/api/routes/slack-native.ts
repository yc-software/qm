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
      const installation = await ctx.deps.slackInstallation.get();
      let teamId = installation?.teamId;
      const botToken = teamId
        ? ""
        : (installation?.botToken ?? (await workspaceSlackBotToken(ctx.deps, ctx.tenant?.id)));
      if (!teamId && botToken) {
        const bot = await call("auth.test", undefined, botToken);
        if (bot.ok) teamId = bot.team_id;
      }
      if (!teamId || teamId !== identity.team_id) continue;
      return { call, user: identity.user ?? member.displayName, workspace: identity.team };
    }
  }
  return null;
}
