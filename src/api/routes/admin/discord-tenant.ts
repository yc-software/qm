import { sendJson } from "../../http.ts";
import { reportFailure } from "../../../util/errors.ts";
import { audit, authorizeAdmin, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { DiscordConfigurationError } from "../../../surfaces/discord/settings.ts";

type Discord = NonNullable<ApiCtx["deps"]["discordTenantAdmin"]>;

async function handle(
  ctx: ApiCtx,
  action: string | undefined,
  work: (discord: Discord, actor: string) => Promise<unknown>,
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
  try {
    status = await work(discord, actor.id);
  } catch (error) {
    if (!(error instanceof DiscordConfigurationError)) throw error;
    if (error.cause) reportFailure("Discord setup", error.cause);
    return sendJson(ctx.res, 400, { error: "invalid_discord_tenant", message: error.message });
  }
  if (action) audit(ctx, { principalId: actor.id, action, resource: "discord-tenant", scopeLabel: scope });
  sendJson(ctx.res, 200, status);
}

export const getDiscordTenant = (ctx: ApiCtx) => handle(ctx, undefined, (discord) => discord.status(tenantOf(ctx)));

export const putDiscordTenant = (ctx: ApiCtx) =>
  handle(ctx, "discord-tenant.update", (discord, updatedBy) => {
    const body = ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
    const text = (key: string) => (typeof body[key] === "string" ? body[key].trim() : "");
    const botToken = text("botToken");
    return discord.connect(tenantOf(ctx), {
      ...(botToken ? { botToken } : {}),
      guildId: text("guildId"),
      userMappings: body.userMappings,
      updatedBy,
    });
  });

export const deleteDiscordTenant = (ctx: ApiCtx) =>
  handle(ctx, "discord-tenant.disconnect", (discord) => discord.disconnect(tenantOf(ctx)));
