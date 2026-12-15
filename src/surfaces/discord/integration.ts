import { once } from "node:events";
import { DiscordAPIError, DiscordjsErrorCodes, Events, Status, type Client } from "discord.js";
import type { SecretStore } from "../../credentials/secret-store.ts";
import type { AdvisoryLock } from "../../persistence/advisory-lock.ts";
import type { LeaderLease } from "../../persistence/leader-lease.ts";
import type { PgPool } from "../../persistence/pg-pool.ts";
import { claimRows, inTenant } from "../../tenants/claim.ts";
import type { Tenant } from "../../tenants/context.ts";
import { withAbort } from "../../util/async.ts";
import { asError, errMessage, reportFailure, reportFailureAs } from "../../util/errors.ts";
import { createSweeper } from "../../util/sweeper.ts";
import type { createGenericChatInbound } from "../generic-chat/inbound.ts";
import { createDiscordAdmin } from "./admin.ts";
import { createDiscordGateway, discordGatewayClient } from "./gateway.ts";
import {
  discordSnowflake,
  readDiscordSettings,
  withDiscordSettings,
  writeDiscordSettings,
  type DiscordStore,
} from "./settings.ts";

type LiveBot = {
  tenantId: string;
  version: string;
  client: Client;
  signal: AbortSignal;
  validated: boolean;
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

const DISCOVERY_INTERVAL_MS = 60_000;
const LOGIN_TIMEOUT_MS = 25_000;
const DISCORD_DAILY_IDENTIFY_LIMIT = 1_000;
const IDENTIFY_SPACING_MS = Math.ceil((24 * 60 * 60 * 1000) / DISCORD_DAILY_IDENTIFY_LIMIT);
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
  members(emails: readonly string[]): Promise<ReadonlySet<string>>;
  handler(
    client: (account: string) => Client | undefined,
    tenant: (account: string) => Promise<string | undefined>,
    canDm: (account: string, userId: string) => Promise<boolean>,
  ): { inbound: ReturnType<typeof createGenericChatInbound>; relay: { start(): void; stop(): Promise<void> } };
}) {
  const store: DiscordStore = deps;
  const slots = new Map<string, BotSlot>();
  const active = new Map<string, LiveBot>();
  const lookups = new Map<string, Promise<string | undefined>>();
  let lifetime: AbortController | undefined;
  let ownership: Promise<void> | undefined;
  let resync: (() => void) | undefined;

  const resolveTenant = (account: string) => {
    if (!discordSnowflake.safeParse(account).success) return Promise.resolve(undefined);
    const pending = lookups.get(account);
    if (pending) return pending;
    const lookup = claimRows(deps.pg, "qm_discord_bindings", [account])
      .then(([binding]) => {
        const bot = active.get(account);
        if (bot && (bot.tenantId !== binding?.tenantId || bot.version !== binding.id)) void bot.dispose();
        return binding?.tenantId;
      })
      .finally(() => lookups.delete(account));
    lookups.set(account, lookup);
    return lookup;
  };
  async function canDm(account: string, userId: string) {
    const bot = active.get(account);
    if (!bot?.validated || bot.signal.aborted) throw new Error("Discord bot is reconnecting");
    if ((await resolveTenant(account)) !== bot.tenantId || bot.signal.aborted)
      throw new Error("Discord bot configuration changed during delivery");
    return inTenant(bot.tenantId, async (tenant) => {
      const config = await readDiscordSettings(store, tenant);
      if (config?.version !== bot.version || bot.signal.aborted)
        throw new Error("Discord bot configuration changed during delivery");
      const mapping = config.userMappings.find((m) => m.discordUserId === userId);
      const allowed = Boolean(mapping && (await deps.members([mapping.email])).has(mapping.email));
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

  async function recordError(slot: BotSlot, error: string) {
    await withDiscordSettings(store, slot.tenant, async () => {
      const current = await readDiscordSettings(store, slot.tenant);
      if (current?.version === slot.version)
        await writeDiscordSettings(store, slot.tenant, { ...current, gatewayError: error });
    });
  }

  async function startBinding(slot: BotSlot, owner: AbortSignal) {
    const { tenant, version } = slot;
    const config = await readDiscordSettings(store, tenant);
    if (!config || config.version !== version || owner.aborted || slots.get(tenant.id) !== slot || !deps.secrets)
      return;
    if (config.gatewayError) {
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
      const redact = (text: string) => (token ? text.replaceAll(token, "[token]") : text);
      const redacted = new Error(`${error.name}${code}: ${redact(errMessage(error))}`);
      if (error.stack) redacted.stack = redact(error.stack);
      reportFailure("Discord Gateway", redacted);
    };
    const stop = (error: string) => {
      if (signal.aborted) return;
      slot.stopped = true;
      void recordError(slot, error).catch(reportFailureAs("Discord Gateway status", undefined));
      void bot.dispose();
    };
    client.on(Events.Error, report);
    client.on(Events.ShardError, report);
    client.on(Events.ShardDisconnect, (event) => stop(closeReason(event.code)));
    client.on(Events.GuildDelete, (guild) => {
      if (guild.id === config.guildId) stop("Reinstall this bot in the configured server, then save the token again.");
    });
    client.once(Events.ClientReady, (ready) => {
      if (startup.aborted) return;
      if (ready.user.id !== config.botUserId || !ready.guilds.cache.has(config.guildId)) {
        console.log(
          `[discord] bot ${ready.user.id} is in servers [${[...ready.guilds.cache.keys()].join(", ")}], but the configuration expects bot ${config.botUserId} in server ${config.guildId}`,
        );
        return stop("Install this bot in the configured server, then save the token again.");
      }
      bot.validated = true;
      gateway = createDiscordGateway({
        client: ready,
        account: config.guildId,
        boundGuildId: config.guildId,
        bot: { id: ready.user.id, bot: true, name: ready.user.username },
        async mappings() {
          if (signal.aborted || active.get(config.guildId) !== bot) return undefined;
          const latest = await readDiscordSettings(store, tenant);
          return !signal.aborted && latest?.version === version ? latest.userMappings : undefined;
        },
        async accept(event, observedAt) {
          if (signal.aborted) return;
          const out = await runtime.inbound.dispatch(event, observedAt);
          if (out.status >= 400)
            throw new Error(`Discord event was rejected: ${out.status} ${JSON.stringify(out.body)}`);
        },
        async acceptDeletions(event, messageIds, observedAt) {
          if (signal.aborted) return;
          const out = await runtime.inbound.dispatchDeletions(event, messageIds, observedAt);
          if (out.status >= 400)
            throw new Error(`Discord deletions were rejected: ${out.status} ${JSON.stringify(out.body)}`);
        },
        onError: (cause) => reportFailure("Discord event", cause),
      });
      gateway.start();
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
      report(cause);
      if (tokenRejected(cause)) stop(TOKEN_REJECTED);
      else slot.retryAt = Date.now() + IDENTIFY_SPACING_MS;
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
  const discover = () => {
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
          let again = false;
          const syncNow = (): Promise<void> | undefined => {
            if (owner.aborted) return;
            again = Boolean(tick);
            tick ??= sync(owner).finally(() => {
              tick = undefined;
              if (again) void syncNow()?.catch(reportFailureAs("Discord bot reconciliation", undefined));
            });
            return tick;
          };
          const polling = createSweeper(syncNow, interval, { label: "Discord bot reconciliation", immediate: true });
          runtime.relay.start();
          polling.start();
          resync = () => void syncNow()?.catch(reportFailureAs("Discord bot reconciliation", undefined));
          try {
            await Promise.race([lost, once(owner, "abort")]);
          } finally {
            resync = undefined;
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
  };
  const discovery = createSweeper(discover, interval, { label: "Discord Gateway ownership", immediate: true });

  return {
    admin: createDiscordAdmin({
      ...store,
      secrets: deps.secrets,
      members: deps.members,
      changed: () =>
        resync ? resync() : void discover()?.catch(reportFailureAs("Discord Gateway ownership", undefined)),
    }),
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
