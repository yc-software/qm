import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { DiscordAPIError, DiscordjsErrorCodes, Events, Status, type Client } from "discord.js";
import { deleteReplacedSecrets, type SecretStore } from "../../credentials/secret-store.ts";
import type { AdvisoryLock } from "../../persistence/advisory-lock.ts";
import type { LeaderLease } from "../../persistence/leader-lease.ts";
import type { PgPool } from "../../persistence/pg-pool.ts";
import { claimRows, inTenant } from "../../tenants/claim.ts";
import type { Tenant } from "../../tenants/context.ts";
import { withAbort } from "../../util/async.ts";
import { asError, errMessage, reportFailure, reportFailureAs } from "../../util/errors.ts";
import { createSweeper } from "../../util/sweeper.ts";
import type { createGenericChatInbound } from "../generic-chat/inbound.ts";
import { createDiscordGateway, discordGatewayClient } from "./gateway.ts";
import { verifyDiscordInstallation } from "./rest.ts";
import {
  DiscordConfigurationError,
  discordSettingsSchema,
  discordSnowflake,
  type DiscordSettings,
} from "./settings.ts";

type Gateway = NonNullable<DiscordSettings["gateway"]>;
type LiveBot = {
  tenantId: string;
  version: string;
  client: Client;
  signal: AbortSignal;
  validated: boolean;
  recorded?: Gateway;
  dispose: () => Promise<void>;
};
type BotSlot = {
  tenant: Tenant;
  version: string;
  bot?: LiveBot;
  starting?: Promise<void>;
  stopped?: boolean;
  retryAt?: number;
};
type DiscordTenantInput = { botToken?: string; guildId: string; userMappings?: unknown; updatedBy: string };
type DiscordTenantStatus = {
  configured: boolean;
  connected: boolean;
  guildId?: string;
  guildName?: string;
  botUserId?: string;
  botUsername?: string;
  userMappings: DiscordSettings["userMappings"];
  updatedBy?: string;
  updatedAt?: string;
  lastError?: string;
};

const DISCOVERY_INTERVAL_MS = 5_000;
const LOGIN_TIMEOUT_MS = 25_000;
const IDENTIFY_SPACING_MS = 90_000;
const TOKEN_REJECTED = "Discord rejected the bot token. Save a new token.";

function closeReason(code: number) {
  if (code === 4014) return "Enable Message Content Intent, then save the bot token again.";
  if (code === 4004) return TOKEN_REJECTED;
  return `Discord closed the Gateway with code ${code}. Check the bot settings, then save the token again.`;
}

function tokenRejected(cause: unknown) {
  return (
    (cause instanceof DiscordAPIError && cause.status === 401) ||
    (typeof cause === "object" && cause !== null && "code" in cause && cause.code === DiscordjsErrorCodes.TokenInvalid)
  );
}

function botReady(client: Client) {
  return client.isReady() && client.ws.shards.size > 0 && client.ws.shards.every((s) => s.status === Status.Ready);
}

export function createDiscordIntegration(deps: {
  pg: Pick<PgPool, "q" | "forTenant">;
  lock: AdvisoryLock;
  lease: LeaderLease;
  createClient?: typeof discordGatewayClient;
  reconcileMs?: number;
  loginTimeoutMs?: number;
  secrets?: SecretStore;
  member(email: string): Promise<boolean>;
  handler(
    client: (account: string) => Client | undefined,
    tenant: (account: string) => Promise<string | undefined>,
    canDm: (account: string, userId: string) => Promise<boolean>,
  ): { inbound: ReturnType<typeof createGenericChatInbound>; relay: { start(): void; stop(): Promise<void> } };
}) {
  const slots = new Map<string, BotSlot>();
  const active = new Map<string, LiveBot>();
  let lifetime: AbortController | undefined;
  let ownership: Promise<void> | undefined;

  const read = async (tenant: Tenant) => {
    const row = (
      await deps.pg.forTenant(tenant).q("SELECT settings->'discord' AS discord FROM tenants WHERE id = $1", [tenant.id])
    )[0];
    return row?.discord ? discordSettingsSchema.parse(row.discord) : undefined;
  };
  const write = (tenant: Tenant, config: DiscordSettings | null) =>
    deps.pg
      .forTenant(tenant)
      .q("SELECT qm_set_discord_settings($1::uuid, $2::jsonb)", [tenant.id, config && JSON.stringify(config)]);
  const configured = <T>(tenant: Tenant, work: () => Promise<T>) =>
    deps.lock.withLock(`discord-config:${tenant.id}`, work);
  const resolveTenant = async (account: string) => {
    if (!discordSnowflake.safeParse(account).success) return undefined;
    const binding = (await claimRows(deps.pg, "qm_discord_bindings", [account]))[0];
    const bot = active.get(account);
    if (bot && (bot.tenantId !== binding?.tenantId || bot.version !== binding.id)) void bot.dispose();
    return binding?.tenantId;
  };
  async function canDm(account: string, userId: string) {
    const bot = active.get(account);
    if (!bot?.validated || bot.signal.aborted) throw new Error("Discord bot is reconnecting");
    if ((await resolveTenant(account)) !== bot.tenantId || bot.signal.aborted)
      throw new Error("Discord bot configuration changed during delivery");
    return inTenant(bot.tenantId, async (tenant) => {
      const config = await read(tenant);
      if (config?.version !== bot.version || bot.signal.aborted)
        throw new Error("Discord bot configuration changed during delivery");
      const mapping = config.userMappings.find((m) => m.discordUserId === userId);
      const allowed = Boolean(mapping && (await deps.member(mapping.email)));
      if (bot.signal.aborted) throw new Error("Discord bot is reconnecting");
      return allowed;
    });
  }
  const runtime = deps.handler(
    (account) => {
      const bot = active.get(account);
      return bot?.validated && !bot.signal.aborted && botReady(bot.client) ? bot.client : undefined;
    },
    resolveTenant,
    canDm,
  );

  async function record(slot: BotSlot, bot: LiveBot, gateway: Gateway) {
    if (bot.recorded?.connected === gateway.connected && bot.recorded.error === gateway.error) return;
    bot.recorded = gateway;
    await configured(slot.tenant, async () => {
      const current = await read(slot.tenant);
      if (current?.version === bot.version) await write(slot.tenant, { ...current, gateway: bot.recorded });
    });
  }

  async function startBinding(slot: BotSlot, owner: AbortSignal) {
    const { tenant, version } = slot;
    const config = await read(tenant);
    if (!config || config.version !== version || owner.aborted || slots.get(tenant.id) !== slot || !deps.secrets)
      return;
    if (config.gateway?.error) {
      slot.stopped = true;
      return;
    }
    const secretStore = deps.secrets;
    const client = (deps.createClient ?? discordGatewayClient)({ allowedMentions: { parse: [], repliedUser: false } });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner]);
    const startup = AbortSignal.any([signal, AbortSignal.timeout(deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS)]);
    let gateway: ReturnType<typeof createDiscordGateway> | undefined;
    let disposal: Promise<void> | undefined;
    let token = "";
    const bot: LiveBot = {
      tenantId: tenant.id,
      version,
      client,
      signal,
      validated: false,
      dispose() {
        if (disposal) return disposal;
        controller.abort();
        gateway?.stop();
        if (active.get(config.guildId) === bot) active.delete(config.guildId);
        if (slot.bot === bot) slot.bot = undefined;
        disposal = client.destroy().catch((cause: unknown) => reportFailure("Discord Gateway close", cause));
        return disposal;
      },
    };
    const report = (cause: unknown) => {
      if (signal.aborted) return;
      const error = asError(cause);
      const code = "code" in error ? ` (code ${String(error.code)})` : "";
      const message = token ? errMessage(error).replaceAll(token, "[token]") : errMessage(error);
      reportFailure("Discord Gateway", new Error(`${error.name}${code}: ${message}`));
    };
    const persist = (gateway: Gateway) =>
      void record(slot, bot, gateway).catch(reportFailureAs("Discord Gateway status", undefined));
    const stop = (error: string) => {
      if (signal.aborted) return;
      slot.stopped = true;
      persist({ connected: false, error });
      void bot.dispose();
    };
    const connected = (value: boolean) => () => {
      if (!signal.aborted && bot.validated) persist({ connected: value });
    };
    client.on(Events.Error, report);
    client.on(Events.ShardError, report);
    client.on(Events.ShardDisconnect, (event) => stop(closeReason(event.code)));
    client.on(Events.ShardReconnecting, connected(false));
    client.on(Events.ShardResume, connected(true));
    client.on(Events.ShardReady, connected(true));
    client.on(Events.GuildDelete, (guild) => {
      if (guild.id === config.guildId) stop("Reinstall this bot in the configured server, then save the token again.");
    });
    client.once(Events.ClientReady, (ready) => {
      if (startup.aborted) return;
      if (ready.user.id !== config.botUserId || !ready.guilds.cache.has(config.guildId))
        return stop("Install this bot in the configured server, then save the token again.");
      bot.validated = true;
      gateway = createDiscordGateway({
        client: ready,
        account: config.guildId,
        boundGuildId: config.guildId,
        bot: { id: ready.user.id, bot: true, name: ready.user.username },
        async mappings() {
          if (signal.aborted || active.get(config.guildId) !== bot) return undefined;
          const latest = await read(tenant);
          return !signal.aborted && latest?.version === version ? latest.userMappings : undefined;
        },
        async accept(event, observedAt) {
          if (signal.aborted) return;
          const out = await runtime.inbound.dispatch(event, observedAt);
          if (out.status >= 400) throw new Error(`Discord event was rejected: ${String(out.body.error)}`);
        },
        onError: (cause) => reportFailure("Discord event", cause),
      });
      gateway.start();
      connected(true)();
    });
    slot.bot = bot;
    active.set(config.guildId, bot);
    try {
      await withAbort(async () => {
        token = await secretStore.get(config.tokenRef);
        startup.throwIfAborted();
        await Promise.all([once(client, Events.ClientReady, { signal: startup }), client.login(token)]);
      }, startup);
    } catch (cause) {
      if (tokenRejected(cause)) stop(TOKEN_REJECTED);
      else {
        report(cause);
        slot.retryAt = Date.now() + IDENTIFY_SPACING_MS;
      }
    } finally {
      if (signal.aborted || startup.aborted || !bot.validated) await bot.dispose();
    }
  }

  async function sync(signal: AbortSignal) {
    const wanted = new Map((await claimRows(deps.pg, "qm_discord_bindings")).map(({ tenantId, id }) => [tenantId, id]));
    if (signal.aborted) return;
    for (const [id, slot] of slots) {
      if (wanted.get(id) === slot.version) continue;
      slots.delete(id);
      void slot.bot?.dispose();
    }
    await Promise.allSettled(
      [...wanted].map(([id, version]) =>
        inTenant(id, async (tenant) => {
          const slot = slots.get(id) ?? { tenant, version };
          slots.set(id, slot);
          if (signal.aborted || slot.bot || slot.starting || slot.stopped || (slot.retryAt ?? 0) > Date.now()) return;
          slot.starting = startBinding(slot, signal)
            .catch(reportFailureAs("Discord Gateway startup", undefined))
            .finally(() => {
              slot.starting = undefined;
            });
        }).catch(reportFailureAs("Discord bot reconciliation", undefined)),
      ),
    );
  }

  const interval = deps.reconcileMs ?? DISCOVERY_INTERVAL_MS;
  const discovery = createSweeper(
    () => {
      const signal = lifetime?.signal;
      if (!signal || signal.aborted || ownership || !deps.secrets) return;
      ownership = claimRows(deps.pg, "qm_discord_bindings")
        .then(async (rows) => {
          if (rows.length === 0 || signal.aborted) return;
          await deps.lease.hold("discord-gateway", async (lost) => {
            const controller = new AbortController();
            const owner = AbortSignal.any([signal, controller.signal]);
            if (owner.aborted) return;
            let tick: Promise<void> | undefined;
            const polling = createSweeper(
              () => {
                if (tick || owner.aborted) return;
                tick = sync(owner).finally(() => {
                  tick = undefined;
                });
                return tick;
              },
              interval,
              { label: "Discord bot reconciliation", immediate: true },
            );
            runtime.relay.start();
            polling.start();
            try {
              await Promise.race([lost, once(owner, "abort")]);
            } finally {
              controller.abort();
              await polling.stop();
              const old = [...slots.values()];
              slots.clear();
              await Promise.all(old.map((slot) => slot.bot?.dispose()));
              await Promise.allSettled(old.map((slot) => slot.starting));
              await runtime.relay.stop();
            }
          });
        })
        .finally(() => {
          ownership = undefined;
        });
      return ownership;
    },
    interval,
    { label: "Discord Gateway ownership", immediate: true },
  );

  async function status(tenant: Tenant): Promise<DiscordTenantStatus> {
    const c = await read(tenant);
    if (!c) return { configured: false, connected: false, userMappings: [] };
    return {
      configured: true,
      connected: c.gateway?.connected === true,
      guildId: c.guildId,
      guildName: c.guildName,
      botUserId: c.botUserId,
      botUsername: c.botUsername,
      updatedAt: c.updatedAt,
      updatedBy: c.updatedBy,
      userMappings: c.userMappings,
      ...(c.gateway?.error ? { lastError: c.gateway.error } : {}),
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
    if ((await Promise.all([...emails].map((email) => deps.member(email)))).some((member) => !member))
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
      await write(tenant, next);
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
    return status(tenant);
  }

  return {
    admin: {
      status,
      connect: (tenant: Tenant, input: DiscordTenantInput) =>
        configured(tenant, async () => save(tenant, input, await read(tenant))),
      disconnect: (tenant: Tenant) =>
        configured(tenant, async () => {
          const prior = await read(tenant);
          await write(tenant, null);
          if (deps.secrets) await deleteReplacedSecrets(deps.secrets, [prior?.tokenRef], []);
          return status(tenant);
        }),
    },
    start() {
      lifetime ??= new AbortController();
      discovery.start();
    },
    async stop() {
      lifetime?.abort();
      lifetime = undefined;
      await discovery.stop();
    },
  };
}
