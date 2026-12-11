import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Events, type Client } from "discord.js";
import {
  DiscordConfigurationError,
  type DiscordTenantAdminService,
  type DiscordTenantConnectInput,
  type DiscordTenantStatus,
} from "../../api/routes/admin/discord-tenant-contract.ts";
import { deleteReplacedSecrets, type SecretStore } from "../../credentials/secret-store.ts";
import type { AdvisoryLock } from "../../persistence/advisory-lock.ts";
import type { LeaderLease } from "../../persistence/leader-lease.ts";
import type { PgPool } from "../../persistence/pg-pool.ts";
import { claimRows, inTenant } from "../../tenants/claim.ts";
import type { Tenant } from "../../tenants/context.ts";
import { withAbort } from "../../util/async.ts";
import { reportFailure, reportFailureAs } from "../../util/errors.ts";
import { createSweeper } from "../../util/sweeper.ts";
import type { createGenericChatInbound } from "../generic-chat/inbound.ts";
import { createDiscordGateway, discordGatewayClient } from "./gateway.ts";
import {
  DISCORD_GATEWAY_HEALTH_MS,
  DISCORD_LOGIN_TIMEOUT_MS,
  discordBotReady,
  gatewayRetry,
  type DiscordGatewayFailure,
} from "./lifecycle.ts";
import { verifyDiscordInstallation } from "./rest.ts";
import { discordSettingsSchema, discordSnowflake, type DiscordSettings } from "./settings.ts";

type LiveBot = {
  tenantId: string;
  version: string;
  client: Client;
  signal: AbortSignal;
  validated: boolean;
  unreadySince?: number;
  dispose: () => Promise<void>;
};
type BotSlot = {
  tenant: Tenant;
  version: string;
  bot?: LiveBot;
  failure?: DiscordGatewayFailure;
  starting?: Promise<void>;
};

const emailSchema = z.email();
const DISCOVERY_INTERVAL_MS = 5_000;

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
  const readHealth = async (tenant: Tenant, version: string) =>
    (
      await deps.pg.forTenant(tenant).q(
        `SELECT ready AND observed_at > clock_timestamp() - ($3::int * interval '1 millisecond') AS connected,
              last_error, failures, retry_at, paused
         FROM discord_gateway_health WHERE tenant_id = $1 AND version = $2`,
        [tenant.id, version, DISCORD_GATEWAY_HEALTH_MS],
      )
    )[0];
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
      return bot?.validated && !bot.signal.aborted && discordBotReady(bot.client) ? bot.client : undefined;
    },
    resolveTenant,
    canDm,
  );

  async function publish(slot: BotSlot, signal: AbortSignal) {
    if (signal.aborted || slots.get(slot.tenant.id) !== slot) return;
    const bot = slot.bot;
    const ready = Boolean(bot?.validated && discordBotReady(bot.client));
    const { failure } = slot;
    const error = failure?.message ?? (bot?.validated && !ready ? "Discord Gateway is reconnecting." : null);
    await deps.pg.forTenant(slot.tenant).q(
      `INSERT INTO discord_gateway_health (tenant_id, version, ready, observed_at, last_error, failures, retry_at, paused)
       VALUES ($1, $2, $3, clock_timestamp(), $4, $5, $6, $7)
       ON CONFLICT (tenant_id) DO UPDATE SET version = EXCLUDED.version, ready = EXCLUDED.ready,
         observed_at = EXCLUDED.observed_at, last_error = EXCLUDED.last_error, failures = EXCLUDED.failures,
         retry_at = EXCLUDED.retry_at, paused = EXCLUDED.paused`,
      [
        slot.tenant.id,
        slot.version,
        ready,
        error,
        failure?.failures ?? 0,
        failure?.retryAt ?? null,
        failure?.paused ?? false,
      ],
    );
  }

  async function startBinding(slot: BotSlot, owner: AbortSignal) {
    const { tenant, version } = slot;
    const config = await read(tenant);
    if (!config || config.version !== version || owner.aborted || slots.get(tenant.id) !== slot || !deps.secrets)
      return;
    const secretStore = deps.secrets;
    const client = (deps.createClient ?? discordGatewayClient)({ allowedMentions: { parse: [], repliedUser: false } });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner]);
    const startup = AbortSignal.any([signal, AbortSignal.timeout(deps.loginTimeoutMs ?? DISCORD_LOGIN_TIMEOUT_MS)]);
    let gateway: ReturnType<typeof createDiscordGateway> | undefined;
    let disposal: Promise<void> | undefined;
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
        disposal = client
          .destroy()
          .catch(() => reportFailure("Discord Gateway", new Error("Could not close the client")));
        return disposal;
      },
    };
    const report = (cause: unknown) => {
      if (!signal.aborted)
        reportFailure("Discord Gateway", cause instanceof Error ? new Error(cause.name) : new Error("Gateway error"));
    };
    const fail = (code?: number, cause?: unknown, message?: string) => {
      if (signal.aborted) return;
      if (cause) report(cause);
      slot.failure = gatewayRetry(slot.failure?.failures ?? 0, Date.now(), code, cause);
      if (message) slot.failure = { failures: slot.failure.failures, message, paused: true };
      void bot.dispose();
      void publish(slot, owner).catch(reportFailureAs("Discord Gateway health", undefined));
    };
    client.on(Events.Error, report);
    client.on(Events.ShardError, report);
    client.on(Events.ShardDisconnect, (event) => fail(event.code));
    client.on(Events.GuildDelete, (guild) => {
      if (guild.id === config.guildId)
        fail(undefined, undefined, "Reinstall this bot in the configured server, then save the token again.");
    });
    client.once(Events.ClientReady, (ready) => {
      if (startup.aborted) return;
      if (ready.user.id !== config.botUserId || !ready.guilds.cache.has(config.guildId)) {
        fail(undefined, undefined, "Install this bot in the configured server, then save the token again.");
        return;
      }
      bot.validated = true;
      slot.failure = undefined;
      gateway = createDiscordGateway({
        client: ready,
        account: config.guildId,
        boundGuildId: config.guildId,
        bot: { id: ready.user.id, bot: true, name: ready.user.username },
        async accept(event, observedAt) {
          if (signal.aborted || active.get(config.guildId) !== bot) return;
          const latest = await read(tenant);
          if (signal.aborted || latest?.version !== version) return;

          if (
            event.chat.members.some(
              (user) =>
                !user.bot &&
                user.email &&
                !latest.userMappings.some((m) => m.discordUserId === user.id && m.email === user.email),
            )
          )
            return;
          const out = await runtime.inbound.dispatch(event, observedAt);
          if (out.status >= 400) throw new Error(`Discord event was rejected: ${String(out.body.error)}`);
        },
        async resolveIdentity({ userId, dm }) {
          if (signal.aborted) return undefined;
          const latest = await read(tenant);
          if (signal.aborted || latest?.version !== version) return undefined;
          const email = latest.userMappings.find((m) => m.discordUserId === userId)?.email;
          if (!dm) return { email, linked: Boolean(email), currentMember: true };
          return email ? { email, linked: true, currentMember: false } : undefined;
        },
        onError: (cause) => reportFailure("Discord event", cause),
      });
      gateway.start();
    });
    slot.bot = bot;
    active.set(config.guildId, bot);
    try {
      await withAbort(async () => {
        const token = await secretStore.get(config.tokenRef);
        startup.throwIfAborted();

        const ready = once(client, Events.ClientReady, { signal: startup });
        await Promise.all([ready, client.login(token)]);
      }, startup);
    } catch (cause) {
      fail(undefined, cause);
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
          let slot = slots.get(id);
          if (!slot) {
            const health = await readHealth(tenant, version);
            if (signal.aborted) return;
            slot = { tenant, version };
            if (typeof health?.last_error === "string" && Number(health.failures) > 0) {
              slot.failure = {
                message: health.last_error,
                failures: Number(health.failures),
                paused: health.paused === true,
                ...(health.retry_at instanceof Date ? { retryAt: health.retry_at } : {}),
              };
            }
            slots.set(id, slot);
          }
          if (signal.aborted) return;
          const bot = slot.bot;
          const now = Date.now();
          if (bot?.validated) {
            if (discordBotReady(bot.client)) bot.unreadySince = undefined;
            else if ((bot.unreadySince ??= now) < now - 90_000) {
              slot.failure = gatewayRetry(slot.failure?.failures ?? 0, now);
              void bot.dispose();
            }
          }
          const current = slot;
          if (!slot.bot && !slot.starting && !slot.failure?.paused && (slot.failure?.retryAt?.getTime() ?? 0) <= now) {
            slot.starting = startBinding(slot, signal)
              .catch(reportFailureAs("Discord Gateway startup", undefined))
              .finally(() => {
                current.starting = undefined;
              });
          }
          await publish(slot, signal);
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
          await deps.lease.hold(
            "discord-gateway",
            async (lost) => {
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
            },
            DISCOVERY_INTERVAL_MS,
          );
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
    if (!c) return { configured: false, connected: false, mappingCount: 0, userMappings: [] };
    const health = await readHealth(tenant, c.version);
    return {
      configured: true,
      connected: health?.connected === true,
      guildId: c.guildId,
      guildName: c.guildName,
      botUserId: c.botUserId,
      botUsername: c.botUsername,
      updatedAt: c.updatedAt,
      updatedBy: c.updatedBy,
      mappingCount: c.userMappings.length,
      userMappings: c.userMappings,
      ...(typeof health?.last_error === "string" ? { lastError: health.last_error } : {}),
    };
  }

  async function save(tenant: Tenant, input: DiscordTenantConnectInput, prior?: DiscordSettings) {
    const secrets = deps.secrets;
    if (!secrets)
      throw new DiscordConfigurationError(
        "The operator must configure CONNECTOR_SECRET_KEY before connecting Discord.",
      );
    if (!discordSnowflake.safeParse(input.guildId).success)
      throw new DiscordConfigurationError("Enter a valid Discord server ID.");
    const emailSet = new Set<string>();
    const userIdSet = new Set<string>();
    for (const { discordUserId, email } of input.userMappings) {
      if (!discordSnowflake.safeParse(discordUserId).success || !emailSchema.safeParse(email).success)
        throw new DiscordConfigurationError("Each mapping needs a valid Discord user ID and QM email.");
      if (emailSet.has(email) || userIdSet.has(discordUserId))
        throw new DiscordConfigurationError("Each person can be linked only once.");
      emailSet.add(email);
      userIdSet.add(discordUserId);
    }
    if ((await Promise.all([...emailSet].map((email) => deps.member(email)))).some((member) => !member))
      throw new DiscordConfigurationError("Every mapped email must belong to a current QM workspace member.");
    if (prior && prior.guildId !== input.guildId)
      throw new DiscordConfigurationError("Disconnect the existing bot before changing its server or application.");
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
        userMappings: input.userMappings,
        updatedAt: new Date().toISOString(),
        updatedBy: input.updatedBy,
      };
    } else {
      if (!prior) throw new DiscordConfigurationError("A Discord bot token is required for this server.");

      next = {
        ...prior,
        userMappings: input.userMappings,
        updatedAt: new Date().toISOString(),
        updatedBy: input.updatedBy,
      };
    }
    try {
      await deps.pg
        .forTenant(tenant)
        .q("SELECT qm_set_discord_settings($1::uuid, $2::jsonb)", [tenant.id, JSON.stringify(next)]);
    } catch (cause) {
      await deleteReplacedSecrets(secrets, [next.tokenRef], [prior?.tokenRef]);
      if (typeof cause === "object" && cause && "code" in cause && cause.code === "23505")
        throw new DiscordConfigurationError("This Discord server or bot is already connected to another QM workspace.");
      throw cause;
    }
    await deleteReplacedSecrets(secrets, [prior?.tokenRef], [next.tokenRef]);
    return status(tenant);
  }

  const admin: DiscordTenantAdminService = {
    status,
    connect: (tenant, input) =>
      deps.lock.withLock(`discord-config:${tenant.id}`, async () => save(tenant, input, await read(tenant))),
    rotateBotToken: (tenant, input) =>
      deps.lock.withLock(`discord-config:${tenant.id}`, async () => {
        const prior = await read(tenant);
        if (!prior) throw new DiscordConfigurationError("Connect a bot before rotating its token.");
        return save(tenant, { ...input, guildId: prior.guildId, userMappings: prior.userMappings }, prior);
      }),
    disconnect: (tenant) =>
      deps.lock.withLock(`discord-config:${tenant.id}`, async () => {
        const prior = await read(tenant);
        await deps.pg.forTenant(tenant).q("SELECT qm_set_discord_settings($1::uuid, NULL)", [tenant.id]);
        await deps.pg.forTenant(tenant).q("DELETE FROM discord_gateway_health WHERE tenant_id = $1", [tenant.id]);
        if (deps.secrets) await deleteReplacedSecrets(deps.secrets, [prior?.tokenRef], []);
        return status(tenant);
      }),
  };
  return {
    admin,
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
