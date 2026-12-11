import { sendJson } from "../../http.ts";
import { audit, authorizeAdmin, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import {
  DiscordConfigurationError,
  type DiscordTenantAdminService,
  type DiscordUserMapping,
} from "./discord-tenant-contract.ts";

type MappingCandidate = { discordUserId?: unknown; email?: unknown };

function service(ctx: ApiCtx): DiscordTenantAdminService | null {
  return ctx.deps.discordTenantAdmin ?? null;
}

function unavailable(ctx: ApiCtx): void {
  sendJson(ctx.res, 404, {
    error: "not_configured",
    message: "Discord tenant administration is not available on this deployment.",
  });
}

function configurationError(ctx: ApiCtx, error: unknown): boolean {
  if (!(error instanceof DiscordConfigurationError)) return false;
  sendJson(ctx.res, 400, { error: "invalid_discord_tenant", message: error.message });
  return true;
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

function mappings(body: Record<string, unknown>): DiscordUserMapping[] | string {
  if (!Array.isArray(body.userMappings)) return [];
  const out: DiscordUserMapping[] = [];
  const seen = new Set<string>();
  for (const item of body.userMappings as MappingCandidate[]) {
    const discordUserId = typeof item?.discordUserId === "string" ? item.discordUserId.trim() : "";
    const email = typeof item?.email === "string" ? item.email.trim().toLowerCase() : "";
    if (!discordUserId && !email) continue;
    if (!discordUserId || !email) return "Each Discord user mapping needs both a Discord user ID and a QM email.";
    if (seen.has(discordUserId)) return "Each Discord user ID can be mapped once.";
    seen.add(discordUserId);
    out.push({ discordUserId, email });
  }
  return out;
}

async function admin(ctx: ApiCtx) {
  const scope = orgScope(ctx.deps);
  const actor = await authorizeAdmin(ctx, scope);
  return actor ? { actor, scope } : null;
}

export async function getDiscordTenant(ctx: ApiCtx): Promise<void> {
  const authorized = await admin(ctx);
  if (!authorized) return;
  const discord = service(ctx);
  if (!discord) return unavailable(ctx);
  let status;
  try {
    status = await discord.status(tenantOf(ctx));
  } catch (error) {
    if (configurationError(ctx, error)) return;
    throw error;
  }
  audit(ctx, {
    principalId: authorized.actor.id,
    action: "discord-tenant.read",
    resource: "discord-tenant",
    scopeLabel: authorized.scope,
  });
  sendJson(ctx.res, 200, status);
}

export async function putDiscordTenant(ctx: ApiCtx): Promise<void> {
  const authorized = await admin(ctx);
  if (!authorized) return;
  const discord = service(ctx);
  if (!discord) return unavailable(ctx);
  const body = ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
  const botToken = stringField(body, "botToken");
  const guildId = stringField(body, "guildId");
  const userMappings = mappings(body);
  if (!guildId) return sendJson(ctx.res, 400, { error: "invalid_discord_tenant", message: "Guild ID is required." });
  if (typeof userMappings === "string") {
    return sendJson(ctx.res, 400, { error: "invalid_discord_tenant", message: userMappings });
  }
  let status;
  try {
    status = await discord.connect(tenantOf(ctx), {
      ...(botToken ? { botToken } : {}),
      guildId,
      userMappings,
      updatedBy: authorized.actor.id,
    });
  } catch (error) {
    if (configurationError(ctx, error)) return;
    throw error;
  }
  audit(ctx, {
    principalId: authorized.actor.id,
    action: "discord-tenant.update",
    resource: "discord-tenant",
    scopeLabel: authorized.scope,
  });
  sendJson(ctx.res, 200, status);
}

export async function rotateDiscordTenantToken(ctx: ApiCtx): Promise<void> {
  const authorized = await admin(ctx);
  if (!authorized) return;
  const discord = service(ctx);
  if (!discord) return unavailable(ctx);
  const body = ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>) : {};
  const botToken = stringField(body, "botToken");
  if (!botToken) return sendJson(ctx.res, 400, { error: "invalid_discord_tenant", message: "Bot token is required." });
  let status;
  try {
    status = await discord.rotateBotToken(tenantOf(ctx), { botToken, updatedBy: authorized.actor.id });
  } catch (error) {
    if (configurationError(ctx, error)) return;
    throw error;
  }
  audit(ctx, {
    principalId: authorized.actor.id,
    action: "discord-tenant.token.rotate",
    resource: "discord-tenant",
    scopeLabel: authorized.scope,
  });
  sendJson(ctx.res, 200, status);
}

export async function deleteDiscordTenant(ctx: ApiCtx): Promise<void> {
  const authorized = await admin(ctx);
  if (!authorized) return;
  const discord = service(ctx);
  if (!discord) return unavailable(ctx);
  let status;
  try {
    status = await discord.disconnect(tenantOf(ctx), { updatedBy: authorized.actor.id });
  } catch (error) {
    if (configurationError(ctx, error)) return;
    throw error;
  }
  audit(ctx, {
    principalId: authorized.actor.id,
    action: "discord-tenant.disconnect",
    resource: "discord-tenant",
    scopeLabel: authorized.scope,
  });
  sendJson(ctx.res, 200, status);
}
