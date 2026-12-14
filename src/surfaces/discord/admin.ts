import { randomUUID } from "node:crypto";
import { deleteReplacedSecrets, type SecretStore } from "../../credentials/secret-store.ts";
import type { Tenant } from "../../tenants/context.ts";
import { reportFailureAs } from "../../util/errors.ts";
import { verifyDiscordInstallation } from "./rest.ts";
import {
  DiscordConfigurationError,
  discordSettingsSchema,
  discordSnowflake,
  readDiscordSettings,
  withDiscordSettings,
  writeDiscordSettings,
  type DiscordSettings,
  type DiscordStore,
} from "./settings.ts";

type DiscordTenantInput = { botToken?: string; guildId: string; userMappings?: unknown; updatedBy: string };

export function createDiscordAdmin(
  deps: DiscordStore & {
    secrets?: SecretStore;
    members(emails: readonly string[]): Promise<ReadonlySet<string>>;
    changed(): void;
  },
) {
  async function status(tenant: Tenant) {
    const c = await readDiscordSettings(deps, tenant);
    if (!c) return { configured: false, userMappings: [] };
    return {
      configured: true,
      guildId: c.guildId,
      guildName: c.guildName,
      botUserId: c.botUserId,
      botUsername: c.botUsername,
      updatedAt: c.updatedAt,
      updatedBy: c.updatedBy,
      userMappings: c.userMappings,
      ...(c.gatewayError ? { lastError: c.gatewayError } : {}),
    };
  }

  async function save(tenant: Tenant, input: DiscordTenantInput, prior?: DiscordSettings) {
    const secrets = deps.secrets;
    if (!secrets)
      throw new DiscordConfigurationError(
        "The operator must configure CONNECTOR_SECRET_KEY before connecting Discord.",
      );
    if (!discordSnowflake.safeParse(input.guildId).success)
      throw new DiscordConfigurationError("Enter a valid Discord server ID.");
    const parsed = discordSettingsSchema.shape.userMappings.safeParse(input.userMappings ?? []);
    if (!parsed.success)
      throw new DiscordConfigurationError("Each mapping needs a valid Discord user ID and QM email.");
    const userMappings = parsed.data;
    const emails = new Set(userMappings.map((m) => m.email));
    if (emails.size !== userMappings.length || new Set(userMappings.map((m) => m.discordUserId)).size !== emails.size)
      throw new DiscordConfigurationError("Each person can be linked only once.");
    const members = await deps.members([...emails]);
    if ([...emails].some((email) => !members.has(email)))
      throw new DiscordConfigurationError("Every mapped email must belong to a current QM workspace member.");
    if (prior && prior.guildId !== input.guildId)
      throw new DiscordConfigurationError("Disconnect the existing bot before changing its server or application.");
    const edit = { userMappings, updatedAt: new Date().toISOString(), updatedBy: input.updatedBy };
    let next: DiscordSettings;
    if (input.botToken) {
      const { bot, guild } = await verifyDiscordInstallation(input.botToken, input.guildId);
      if (prior && prior.botUserId !== bot.id)
        throw new DiscordConfigurationError("Disconnect the existing bot before changing its server or application.");
      const version = randomUUID();
      const tokenRef = await secrets.put(`discord-${tenant.id}-${version}`, input.botToken);
      next = {
        guildId: guild.id,
        guildName: guild.name,
        botUserId: bot.id,
        botUsername: bot.username,
        version,
        tokenRef,
        ...edit,
      };
    } else if (prior) next = { ...prior, ...edit };
    else throw new DiscordConfigurationError("A Discord bot token is required for this server.");
    try {
      await writeDiscordSettings(deps, tenant, next);
    } catch (cause) {
      await deleteReplacedSecrets(secrets, [next.tokenRef], [prior?.tokenRef]).catch(
        reportFailureAs("Discord token cleanup", undefined),
      );
      if (typeof cause === "object" && cause && "code" in cause && cause.code === "23505")
        throw new DiscordConfigurationError(
          "This Discord server or bot is already connected to another QM workspace.",
          {
            cause,
          },
        );
      throw cause;
    }
    await deleteReplacedSecrets(secrets, [prior?.tokenRef], [next.tokenRef]);
    deps.changed();
    return status(tenant);
  }

  return {
    status,
    connect: (tenant: Tenant, input: DiscordTenantInput) =>
      withDiscordSettings(deps, tenant, async () => save(tenant, input, await readDiscordSettings(deps, tenant))),
    disconnect: (tenant: Tenant) =>
      withDiscordSettings(deps, tenant, async () => {
        const prior = await readDiscordSettings(deps, tenant);
        await writeDiscordSettings(deps, tenant, null);
        if (deps.secrets) await deleteReplacedSecrets(deps.secrets, [prior?.tokenRef], []);
        deps.changed();
        return status(tenant);
      }),
  };
}
