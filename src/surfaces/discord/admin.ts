import { randomUUID } from "node:crypto";
import { deleteReplacedSecrets, type SecretStore } from "../../credentials/secret-store.ts";
import { withTenant, type Tenant } from "../../tenants/context.ts";
import { reportFailureAs } from "../../util/errors.ts";
import { PrincipalLinkError } from "../../identity/principal-links.ts";
import { verifyDiscordInstallation } from "./rest.ts";
import {
  DiscordConfigurationError,
  DISCORD_LINK_ORIGIN,
  discordPrincipal,
  discordSnowflake,
  discordUserMappings,
  discordUserMappingsSchema,
  readDiscordSettings,
  withDiscordSettings,
  writeDiscordSettings,
  type DiscordLinks,
  type DiscordSettings,
  type DiscordStore,
  type DiscordUserMapping,
} from "./settings.ts";

export type DiscordLinkChange = (
  action: "principal_link.create" | "principal_link.delete",
  link: DiscordUserMapping,
) => void;

type DiscordTenantInput = { botToken?: string; guildId: string; userMappings?: unknown; updatedBy: string };

export function createDiscordAdmin(
  deps: DiscordStore & {
    secrets?: SecretStore;
    links: DiscordLinks;
    member(email: string): Promise<boolean>;
    changed(): void;
  },
) {
  async function status(tenant: Tenant) {
    const c = await readDiscordSettings(deps, tenant);
    const userMappings = await discordUserMappings(deps.links, tenant);
    if (!c) return { configured: false, userMappings };
    return {
      configured: true,
      guildId: c.guildId,
      guildName: c.guildName,
      botUserId: c.botUserId,
      botUsername: c.botUsername,
      updatedAt: c.updatedAt,
      updatedBy: c.updatedBy,
      userMappings,
      ...(c.gatewayError ? { lastError: c.gatewayError } : {}),
    };
  }

  async function syncLinks(
    tenant: Tenant,
    wanted: DiscordUserMapping[],
    by: { server: string; linkedBy: string; record: DiscordLinkChange },
  ) {
    const same = (a: DiscordUserMapping, b: DiscordUserMapping) =>
      a.discordUserId === b.discordUserId && a.email.toLowerCase() === b.email.toLowerCase();
    const current = await discordUserMappings(deps.links, tenant);
    await withTenant(tenant.id, async () => {
      for (const old of current)
        if (!wanted.some((m) => same(m, old))) {
          await deps.links.unlink(discordPrincipal(old.discordUserId));
          by.record("principal_link.delete", old);
        }
      for (const m of wanted)
        if (!current.some((old) => same(m, old))) {
          const stored = await deps.links.link({
            principalId: discordPrincipal(m.discordUserId),
            canonicalId: m.email,
            evidence: `Linked by a workspace admin in the Discord settings for server ${by.server}`,
            origin: DISCORD_LINK_ORIGIN,
            linkedBy: by.linkedBy,
          });
          if (stored.origin !== DISCORD_LINK_ORIGIN)
            throw new DiscordConfigurationError(
              `${discordPrincipal(m.discordUserId)} is already linked outside the Discord settings. Remove that principal link, then save again.`,
            );
          by.record("principal_link.create", m);
        }
    });
  }

  async function save(tenant: Tenant, input: DiscordTenantInput, record: DiscordLinkChange, prior?: DiscordSettings) {
    const secrets = deps.secrets;
    if (!secrets)
      throw new DiscordConfigurationError(
        "The operator must configure CONNECTOR_SECRET_KEY before connecting Discord.",
      );
    if (!discordSnowflake.safeParse(input.guildId).success)
      throw new DiscordConfigurationError("Enter a valid Discord server ID.");
    const parsed = discordUserMappingsSchema.safeParse(input.userMappings ?? []);
    if (!parsed.success)
      throw new DiscordConfigurationError("Each mapping needs a valid Discord user ID and QM email.");
    const userMappings = parsed.data;
    const emails = new Set(userMappings.map((m) => m.email));
    if (emails.size !== userMappings.length || new Set(userMappings.map((m) => m.discordUserId)).size !== emails.size)
      throw new DiscordConfigurationError("Each person can be linked only once.");
    if ((await Promise.all([...emails].map((email) => deps.member(email)))).some((member) => !member))
      throw new DiscordConfigurationError("Every mapped email must belong to a current QM workspace member.");
    if (prior && prior.guildId !== input.guildId)
      throw new DiscordConfigurationError("Disconnect the existing bot before changing its server or application.");
    const edit = { updatedAt: new Date().toISOString(), updatedBy: input.updatedBy };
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
    try {
      await syncLinks(tenant, userMappings, { server: next.guildName, linkedBy: input.updatedBy, record });
    } catch (cause) {
      if (!(cause instanceof PrincipalLinkError)) throw cause;
      throw new DiscordConfigurationError(`The bot was saved, but a user link was refused: ${cause.message}`, {
        cause,
      });
    }
    return status(tenant);
  }

  return {
    status,
    connect: (tenant: Tenant, input: DiscordTenantInput, record: DiscordLinkChange = () => {}) =>
      withDiscordSettings(deps, tenant, async () =>
        save(tenant, input, record, await readDiscordSettings(deps, tenant)),
      ),
    disconnect: (tenant: Tenant, actor: string, record: DiscordLinkChange = () => {}) =>
      withDiscordSettings(deps, tenant, async () => {
        const prior = await readDiscordSettings(deps, tenant);
        await writeDiscordSettings(deps, tenant, null);
        await syncLinks(tenant, [], { server: prior?.guildName ?? "", linkedBy: actor, record });
        if (deps.secrets) await deleteReplacedSecrets(deps.secrets, [prior?.tokenRef], []);
        deps.changed();
        return status(tenant);
      }),
  };
}
