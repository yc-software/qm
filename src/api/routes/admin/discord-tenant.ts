import { sendJson } from "../../http.ts";
import { reportFailure, reportFailureAs } from "../../../util/errors.ts";
import { audit, authorizeAdmin, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { DiscordConfigurationError } from "../../../surfaces/discord/settings.ts";
import type { DiscordLinkChange } from "../../../surfaces/discord/admin.ts";

type Discord = NonNullable<ApiCtx["deps"]["discordTenantAdmin"]>;

async function handle(
  ctx: ApiCtx,
  action: string | undefined,
  work: (discord: Discord, actor: string, record: DiscordLinkChange) => Promise<unknown>,
): Promise<void> {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const discord = ctx.deps.discordTenantAdmin;
  if (!discord)
    return sendJson(ctx.res, 404, {
      error: "not_configured",
      message: "Discord tenant administration is not available on this deployment.",
    });
  let status;
  let linksChanged = false;
  const record: DiscordLinkChange = (linkAction, link) => {
    linksChanged = true;
    audit(ctx, {
      principalId: actor.id,
      action: linkAction,
      resource: `discord:${link.discordUserId} -> ${link.email}`,
      scopeLabel: scope,
    });
  };
  try {
    status = await work(discord, actor.id, record);
  } catch (error) {
    if (linksChanged) await ctx.deps.identity.refresh(true).catch(reportFailureAs("Discord link refresh", undefined));
    if (!(error instanceof DiscordConfigurationError)) throw error;
    if (error.cause) reportFailure("Discord setup", error.cause);
    return sendJson(ctx.res, 400, { error: "invalid_discord_tenant", message: error.message });
  }
  if (linksChanged) await ctx.deps.identity.refresh(true);
  if (action) audit(ctx, { principalId: actor.id, action, resource: "discord-tenant", scopeLabel: scope });
  sendJson(ctx.res, 200, status);
}

export const getDiscordTenant = (ctx: ApiCtx) => handle(ctx, undefined, (discord) => discord.status(tenantOf(ctx)));

export const putDiscordTenant = (ctx: ApiCtx) =>
  handle(ctx, "discord-tenant.update", (discord, updatedBy, record) => {
    const body = ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
    const text = (key: string) => (typeof body[key] === "string" ? body[key].trim() : "");
    const botToken = text("botToken");
    return discord.connect(
      tenantOf(ctx),
      {
        ...(botToken ? { botToken } : {}),
        guildId: text("guildId"),
        userMappings: body.userMappings,
        updatedBy,
      },
      record,
    );
  });

export const deleteDiscordTenant = (ctx: ApiCtx) =>
  handle(ctx, "discord-tenant.disconnect", (discord, actor, record) =>
    discord.disconnect(tenantOf(ctx), actor, record),
  );
