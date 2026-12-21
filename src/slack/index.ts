import { continueInPrivate } from "./private-continuation.ts";
import { type Tenant, withTenant } from "../tenants/context.ts";
import { perTenant } from "../tenants/cache.ts";
import { externalSlackNamespace, type ExternalSlackAccess } from "./external-access.ts";
import { registerKeychainApprovalActions } from "./keychain-approvals.ts";
import { registerBotAccessAction } from "./bot-access.ts";
import { registerDeployAccessActions } from "./deploy-access.ts";
import { SlackPluginStartCleanupError } from "../surfaces/slack-runtime.ts";
import { createSlackRateLimitNotice } from "./rate-limit-notice.ts";
import { createSlackHistoryReader } from "./history.ts";
import { reportFailure, swallow, swallowAs } from "../util/errors.ts";
import { createEnvelopeStaging } from "./envelope-staging.ts";
import { createSweeper } from "../util/sweeper.ts";
import { createTtlRefresh } from "../util/async.ts";
import bolt from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import { createDeduper, createThreadTracker, isSameWorkspaceChannel } from "./lib.ts";
import { installDevIntrospection } from "./dev-introspection.ts";
import { setDefaultBotIdentity, createSurfaceHeaderEnsurer, type SurfaceHeaderClient } from "./delivery.ts";
import { SLACK_CLIENT_OPTIONS } from "./web-client.ts";
import {
  type SlackPluginConfig,
  normalizeSlackApiUrl,
  slackAccountConfigsFromEnv,
  slackPluginConfigFromEnv,
} from "./config.ts";
import { createTurnFlow } from "../surfaces/turn-flow.ts";
import { createActorGate, createDenyResponder } from "./allow-from.ts";
import { createAckEmojiPicker } from "./ack-emoji.ts";
import { type BotIdentity, createDirectory } from "./directory.ts";
import { createMirror } from "./mirror.ts";
import { createConversationSerializer } from "./conversation-view.ts";
import { createApprovals } from "./approvals.ts";
import { createTurnHandler } from "./turn-handler.ts";
import { registerSlackEvents } from "./events.ts";
import { createSurfaceContextFulfiller } from "./surface-context.ts";
import { createSlackDeliverer } from "./deliveries.ts";
import { createDeferredAckReceiver } from "./deferred-ack.ts";
import { createHttpEventsReceiver } from "./http-events.ts";
import { parseChannelPage, parseLogLevel } from "./payloads.ts";
import type { SlackCoreClient, SurfaceContextRequest } from "../api/slack-core-client.ts";
import type { AuthTestResponse } from "@slack/web-api";
import type { SlackStatusCard } from "./session-status.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { parseScopeId, personaSlackAccount } from "../types.ts";
const { App } = bolt;

export type { SlackCoreClient };
export type { SlackPluginConfig };
export { normalizeSlackApiUrl, slackAccountConfigsFromEnv, slackPluginConfigFromEnv };

const slackAccountClients = perTenant(
  () =>
    new Map<
      string,
      {
        client: any;
        deliveryClient: WebClient;
        teamId: string;
        policy?: ExternalSlackAccess;
        inFlightRuns?: { add(id: string): void; delete(id: string): void; has(id: string): boolean };
        threads?: ReturnType<typeof createThreadTracker>;
        card?: (channel: string, threadTs: string) => SlackStatusCard | undefined;
        ids?: BotIdentity;
        personaId?: string;
        hasMember?(channel: string, user: string): Promise<boolean>;
      }
    >(),
);

export async function personaChannelMember(personaId: string, channels: string[], user: string): Promise<boolean> {
  const account = slackAccountClients().get(personaSlackAccount(personaId));
  if (!account?.hasMember) return false;
  const checks = channels.map((channel) =>
    account.hasMember!(channel, user).catch(swallowAs("slack: persona roster lookup", false)),
  );
  return (await Promise.all(checks)).some(Boolean);
}

export async function startSlackPlugin(
  cfg: SlackPluginConfig,
  core: SlackCoreClient,
  tenant: Tenant,
): Promise<{ stop(): Promise<void> }> {
  const accounts = slackAccountClients();
  const EVENTS_MODE = cfg.eventsMode ?? "socket";
  if (!cfg.botToken) {
    throw new Error("Slack plugin needs botToken (SLACK_BOT_TOKEN, xoxb-…)");
  }
  if (!cfg.receiverFactory && EVENTS_MODE === "socket" && !cfg.appToken) {
    throw new Error("Slack plugin needs appToken (SLACK_APP_TOKEN, xapp-…) in socket events mode");
  }
  if (!cfg.receiverFactory && EVENTS_MODE === "http" && (!cfg.signingSecret || !cfg.eventsPort)) {
    throw new Error(
      "Slack plugin needs signingSecret (SLACK_SIGNING_SECRET) and eventsPort (SLACK_EVENTS_PORT) in http events mode",
    );
  }
  const BOT_TOKEN = cfg.botToken;
  const APP_TOKEN = cfg.appToken;
  const SLACK_API_URL = cfg.apiUrl ? normalizeSlackApiUrl(cfg.apiUrl) : undefined;
  const TRUSTED_FILE_HOST = SLACK_API_URL ? new URL(SLACK_API_URL).hostname : undefined;
  const DELIVERY_CLIENT_OPTIONS = {
    ...SLACK_CLIENT_OPTIONS,
    ...(SLACK_API_URL ? { slackApiUrl: SLACK_API_URL } : {}),
  } as const;
  const CLIENT_OPTIONS = { ...DELIVERY_CLIENT_OPTIONS, rejectRateLimitedCalls: false } as const;
  const IDENTITY_TOKENS: Record<string, string | undefined> = {
    copilot: cfg.copilotBotToken,
  };
  const deliveryClient = new WebClient(BOT_TOKEN, DELIVERY_CLIENT_OPTIONS);
  const identityClients = new Map<string, WebClient>();
  function clientForIdentity(identity: string): WebClient {
    const token = IDENTITY_TOKENS[identity];
    if (!token) throw new Error(`no token for post identity "${identity}" (set its *_BOT_TOKEN env)`);
    let c = identityClients.get(identity);
    if (!c) {
      c = new WebClient(token, DELIVERY_CLIENT_OPTIONS);
      identityClients.set(identity, c);
    }
    return c;
  }
  let stopped = false;
  const CORE_SINGLETON = cfg.coreSingleton !== false;
  const ACCOUNT_LABEL = cfg.accountId ?? "default";
  const ENVELOPE_REPLAY_SWEEP_MS = 60_000;
  const ENVELOPE_REPLAY_RETRY_NUM = 99;
  const configuredActorGate = createActorGate(cfg.allowFrom);
  const allowActor = cfg.externalAccess
    ? (actor: import("../types.ts").ActorAssertion) =>
        !actor.isExternalGuest && !actor.isBot && (!configuredActorGate || configuredActorGate(actor))
    : configuredActorGate;
  const denyResponder = allowActor ? createDenyResponder(cfg.denyMessage) : undefined;

  const ids: BotIdentity = {
    ownTeamId: "",
    botUserId: "",
    ownBotId: "",
    botHandle: "",
    ownWorkspaceUrl: "",
    identityMode: cfg.identityEmail === "0" ? "slack-id" : "email",
  };

  let ackOverride: string[] | null = null;
  const refreshAckOverride = createTtlRefresh(60_000, async () => {
    const names = await core.ackEmojiOverride();
    ackOverride = names?.length ? names : null;
  });
  function ackEmojiOverride(): readonly string[] | null {
    refreshAckOverride().catch(swallowAs("slack: ack-emoji override read", undefined));
    return ackOverride;
  }

  const EXTERNAL_PARTICIPANTS_CACHE_MS = 30_000;
  let externalParticipantsCache: { on: boolean; fetchedAt: number } | undefined;
  async function externalParticipantsEnabled(): Promise<boolean> {
    if (cfg.externalAccess) return true;
    if (
      externalParticipantsCache &&
      Date.now() - externalParticipantsCache.fetchedAt < EXTERNAL_PARTICIPANTS_CACHE_MS
    ) {
      return externalParticipantsCache.on;
    }
    try {
      const on = await core.externalSlackParticipants();
      externalParticipantsCache = { on, fetchedAt: Date.now() };
      return on;
    } catch (err) {
      swallow("slack: surface-config read", err);
      return externalParticipantsCache?.on ?? false;
    }
  }

  const stagingAccount = cfg.installationId ? `${ACCOUNT_LABEL}:${cfg.installationId}` : ACCOUNT_LABEL;
  const staging = core.stagedEnvelopes
    ? createEnvelopeStaging(core.stagedEnvelopes, { account: stagingAccount })
    : undefined;
  const receiver = () => {
    if (cfg.receiverFactory) return cfg.receiverFactory(staging);
    return EVENTS_MODE === "http"
      ? createHttpEventsReceiver({
          signingSecret: cfg.signingSecret!,
          port: cfg.eventsPort!,
          ...(cfg.ackCapMs !== undefined ? { capMs: cfg.ackCapMs } : {}),
          ...(staging ? { staging } : {}),
        })
      : createDeferredAckReceiver({
          appToken: APP_TOKEN!,
          ...(cfg.logLevel ? { logLevel: cfg.logLevel } : {}),
          ...(SLACK_API_URL ? { slackApiUrl: SLACK_API_URL } : {}),
          ...(cfg.ackCapMs !== undefined ? { capMs: cfg.ackCapMs } : {}),
          ...(staging ? { staging } : {}),
        });
  };
  const app = new App({
    token: BOT_TOKEN,
    deferInitialization: true,
    ignoreSelf: false,
    receiver: receiver(),
    logLevel: parseLogLevel(cfg.logLevel),
    clientOptions: { ...CLIENT_OPTIONS },
  });
  app.use(({ next }) => withTenant(tenant.id, next));
  if (cfg.externalAccess)
    app.use(async ({ body, next }) => {
      const envelope = body as unknown as { team_id?: string; team?: { id?: string } };
      const teamId = envelope.team_id ?? envelope.team?.id;
      if (!ids.ownTeamId || teamId !== ids.ownTeamId) return;
      await next();
    });
  const replaySweeper = staging
    ? createSweeper(
        () =>
          core.holdEnvelopeReplay(stagingAccount, () =>
            staging.sweep((body, ackGate) =>
              app.processEvent({
                body,
                ack: async () => {},
                retryNum: ENVELOPE_REPLAY_RETRY_NUM,
                customProperties: { ackGate },
              }),
            ),
          ),
        ENVELOPE_REPLAY_SWEEP_MS,
        { label: "slack envelope replay" },
      )
    : undefined;
  if (CORE_SINGLETON) setDefaultBotIdentity(cfg.botIdentity);
  const devIntrospection = installDevIntrospection(
    app,
    cfg.devIntrospection ? { enabled: true, port: cfg.devIntrospection.port } : {},
  );

  const deduper = createDeduper(1000);
  const threads = createThreadTracker();

  const flow = createTurnFlow(core, "slack");
  const ackEmoji = createAckEmojiPicker(core, { candidatesOverride: ackEmojiOverride });
  const directory = createDirectory({
    tenant,
    ...(cfg.externalAccess ? { externalAccess: cfg.externalAccess } : {}),
    core,
    ids,
    coreSingleton: CORE_SINGLETON && !cfg.externalAccess,
    ...(cfg.userSnapshotTtlMs ? { userSnapshotTtlMs: cfg.userSnapshotTtlMs } : {}),
    ...(cfg.channelMembersTtlMs ? { channelMembersTtlMs: cfg.channelMembersTtlMs } : {}),
    ...(cfg.maxPrivateChannels ? { maxPrivateChannels: cfg.maxPrivateChannels } : {}),
    ...(cfg.userCacheTtlMs ? { userCacheTtlMs: cfg.userCacheTtlMs } : {}),
  });
  const siblings = () =>
    [...accounts.values()].flatMap((a) =>
      a.ids && a.ids !== ids && a.teamId === ids.ownTeamId && (a.personaId || cfg.personaId)
        ? [{ ...a.ids, client: a.deliveryClient }]
        : [],
    );
  const mirror = cfg.externalAccess
    ? { mirrorMessageEvent: async () => {}, mirrorDeletionEvent: async () => {}, present: async () => {} }
    : createMirror({
        account: ACCOUNT_LABEL,
        core,
        ids,
        directory,
        externalParticipantsEnabled,
        siblings,
      });
  const statusClient = Object.assign(new WebClient(BOT_TOKEN, { ...DELIVERY_CLIENT_OPTIONS, timeout: 5_000 }), {
    personaId: cfg.personaId,
  });
  const historyRateLimitOptions = {
    managed: Boolean(cfg.installationId && cfg.sharedServiceUrl?.trim()),
    ...(cfg.webUiPublicUrl
      ? { setupUrl: `${trimTrailingSlashes(cfg.webUiPublicUrl)}/settings/slack-settings?setup=slack` }
      : {}),
  };
  const rateLimitNotice = createSlackRateLimitNotice({
    ...historyRateLimitOptions,
    client: statusClient,
  });
  const historyClient = {
    conversations: Object.fromEntries(
      (["history", "replies"] as const).map((method) => [
        method,
        async (args: any) => {
          try {
            return await deliveryClient.conversations[method](args);
          } catch (error) {
            await rateLimitNotice.observe(error);
            throw error;
          }
        },
      ]),
    ) as Pick<typeof deliveryClient.conversations, "history" | "replies">,
  };
  const readHistory = createSlackHistoryReader({
    historyLimit: cfg.historyLimit,
    core,
    ids,
    siblings,
    directory,
    externalParticipantsEnabled,
    externalAccess: !!cfg.externalAccess,
    historyClient,
    ...historyRateLimitOptions,
  });
  const serializer = createConversationSerializer({
    readHistory,
    historyRateLimitOptions,
    ids,
    siblings,
    directory,
    externalParticipantsEnabled,
    ...(cfg.recentMessages ? { recentMessages: cfg.recentMessages } : {}),
  });
  const approvals = createApprovals({
    ...(cfg.personaId ? { personaId: cfg.personaId } : {}),
    core,
    flow,
    directory,
    threads,
    externalAccess: !!cfg.externalAccess,
    ...(cfg.chatWebUrl ? { chatWebUrl: cfg.chatWebUrl } : {}),
  });
  registerKeychainApprovalActions(app, { core, directory, chatWebUrl: cfg.chatWebUrl });
  registerDeployAccessActions(app, { core, directory });
  if (cfg.personaId) registerBotAccessAction(app, { core, directory, personaId: cfg.personaId });
  const ensureHeader = createSurfaceHeaderEnsurer({
    appPersonaId: cfg.personaId,
    headerFacts: (scope) => core.surfaceHeaderFacts(scope),
    channelPinEnabled: (scope) => core.channelHeaderPinEnabled(scope),
    chatWebUrl: cfg.chatWebUrl,
    ids,
  });
  const headerClient = app.client as unknown as SurfaceHeaderClient;
  if (CORE_SINGLETON)
    core.onScopeModelChanged((scope) => {
      const { kind, ref } = parseScopeId(scope);
      if (kind === "channel" && ref) ensureHeader(headerClient, ref, scope, "channel");
    });
  if (CORE_SINGLETON)
    core.onChannelHeaderPinChanged((scope) => {
      const { kind, ref } = parseScopeId(scope);
      if (kind === "channel" && ref) {
        ensureHeader(headerClient, ref, scope, "channel", { pinNew: true });
        return;
      }
      if (kind !== "org") return;
      void (async () => {
        try {
          for await (const res of app.client.paginate("conversations.list", {
            types: "public_channel,private_channel",
            exclude_archived: true,
            limit: 1000,
          })) {
            for (const c of parseChannelPage(res)) {
              if (!c?.id || !c.is_member) continue;
              ensureHeader(headerClient, c.id, `channel:${c.id}`, "channel", { pinNew: true });
            }
          }
        } catch (err) {
          reportFailure("slack: channel header default sweep", err);
        }
      })();
    });
  const statusAccount = () => `${ids.ownTeamId}:${ids.botUserId}`;
  const statusCard = (channel: string, threadTs: string) =>
    core.sessionStatus?.card(statusClient, statusAccount(), channel, threadTs);
  let statusSync: Promise<void> | undefined;
  const reconcileStatus = () => {
    statusSync ??= Promise.all([
      core.sessionStatus
        ?.reconcile(statusClient, statusAccount())
        .catch(swallowAs("slack: session status reconciliation", undefined)),
      CORE_SINGLETON || cfg.externalAccess
        ? core.taskAcknowledgements
            ?.reconcile(statusClient)
            .catch(swallowAs("slack: task ack reconciliation", undefined))
        : undefined,
    ])
      .then(() => undefined)
      .finally(() => {
        statusSync = undefined;
      });
    return statusSync;
  };
  const statusSweep = createSweeper(reconcileStatus, 5_000, { label: "slack session status", immediate: true });
  const handler = createTurnHandler({
    accountId: ACCOUNT_LABEL,
    ...(cfg.personaId ? { personaId: cfg.personaId } : {}),
    siblings,
    ...(cfg.externalAccess ? { externalAccess: cfg.externalAccess } : {}),
    continuePrivate: (runId, task) =>
      continueInPrivate(core, runId, task, (id) => slackAccountClients().get(id), cfg.chatWebUrl),
    onEngaged: (runId, channel, threadTs) => {
      void core.sessionStatus
        ?.start(statusClient, statusAccount(), runId, channel, threadTs)
        .catch(swallowAs("slack: session status start", undefined))
        .finally(() => {
          void reconcileStatus();
        });
    },
    onSettled: () => {
      void reconcileStatus();
    },
    card: statusCard,
    rateLimitNotice,
    readHistory,
    core,
    flow,
    directory,
    mirror,
    serializer,
    ackEmoji,
    ackEmojiCandidates: ackEmojiOverride,
    ids,
    threads,
    deduper,
    externalParticipantsEnabled,
    ...(allowActor ? { allowActor } : {}),
    ...(devIntrospection ? { markEvent: () => devIntrospection.markEvent() } : {}),
    botToken: BOT_TOKEN,
    ...(TRUSTED_FILE_HOST ? { trustedFileHost: TRUSTED_FILE_HOST } : {}),
    ...(cfg.chatWebUrl ? { chatWebUrl: cfg.chatWebUrl } : {}),
    ensureHeader,
  });
  approvals.registerActions(app);
  const inboxMessage = (
    client: unknown,
    msg: {
      channel: string;
      ts: string;
      threadTs?: string;
      text?: string;
      senderSlackId?: string;
      isDirectMessage: boolean;
    },
  ): void => {
    void (async () => {
      let senderEmail: string | undefined;
      if (msg.senderSlackId) {
        try {
          const actor = await directory.classifyActor(client, msg.senderSlackId);
          if (actor.externalId.includes("@")) senderEmail = actor.externalId;
        } catch (e) {
          swallow("slack: classify inbox message sender", e);
          senderEmail = undefined;
        }
      }
      await core.inboxSlackMessage({
        channel: msg.channel,
        ts: msg.ts,
        isDirectMessage: msg.isDirectMessage,
        ...(msg.threadTs ? { threadTs: msg.threadTs } : {}),
        ...(msg.text ? { text: msg.text } : {}),
        ...(senderEmail ? { senderEmail } : {}),
      });
    })().catch((e) => swallow("slack: forward message to inbox", e));
  };
  async function hasMember(channel: string, user: string): Promise<boolean> {
    const info = await directory.getChannelInfo(app.client, channel);
    if (!info?.is_member || info.is_im || info.is_mpim || !isSameWorkspaceChannel(info, ids.ownTeamId)) return false;
    const members = await directory.internalChannelMembers(app.client, channel, { info, authz: "persona-share" });
    return members?.includes(user) === true;
  }
  registerSlackEvents(app, {
    handler,
    mirror,
    directory,
    ids,
    deduper,
    externalParticipantsEnabled,
    ...(!cfg.externalAccess ? { inboxMessage } : {}),
    ...(cfg.personaId && !cfg.externalAccess
      ? {
          async onPersonaInvite(channel: string, inviter: string) {
            if (!(await core.botMemoryEnabled?.(cfg.personaId!))) return;
            const { actor, ok } = await directory.classifyUserCached(app.client, inviter);
            if (!ok || actor.isBot || actor.isExternalGuest || (allowActor && !allowActor(actor))) return;
            await core.shareChannel?.(tenant, actor.externalId, cfg.personaId!, channel);
          },
        }
      : {}),
    ...(allowActor ? { allowActor } : {}),
    ...(cfg.personaId ? { personaId: cfg.personaId } : {}),
    siblings,
    ...(denyResponder ? { denyResponder } : {}),
    ...(cfg.chatWebUrl ? { chatWebUrl: cfg.chatWebUrl } : {}),
    ...(!cfg.externalAccess
      ? { backfillHistory: (client: unknown, channel: string) => readHistory(client, channel) }
      : {}),
    ensureHeader,
  });
  const surfaceContext = createSurfaceContextFulfiller({
    historyLimit: cfg.historyLimit,
    rateLimitNotice,
    historyClient,
    readHistory,
    historyRateLimitOptions,
    core,
    directory,
    serializer,
    externalParticipantsEnabled,
    externalAccess: !!cfg.externalAccess,
    botToken: BOT_TOKEN,
    ...(TRUSTED_FILE_HOST ? { trustedFileHost: TRUSTED_FILE_HOST } : {}),
    ...(cfg.userToken ? { userToken: cfg.userToken } : {}),
    clientOptions: CLIENT_OPTIONS,
  });
  const deliveries = createSlackDeliverer({
    clientForAccount: (id, teamId) => {
      const account = slackAccountClients().get(id);
      if (!account || (teamId && account.teamId !== teamId)) return undefined;
      return account.deliveryClient;
    },
    forAccount: (id) => slackAccountClients().get(id),
    externalNamespace: (id) => {
      const account = slackAccountClients().get(id);
      return account?.policy ? externalSlackNamespace(account.teamId, account.policy) : undefined;
    },
    continuePrivate: (runId, task) =>
      continueInPrivate(core, runId, task, (id) => slackAccountClients().get(id), cfg.chatWebUrl),
    core,
    flow,
    threads,
    clientForIdentity,
    chatWebUrl: cfg.chatWebUrl,
    card: statusCard,
  });

  let auth: AuthTestResponse;
  try {
    await app.init();
    auth = await app.client.auth.test();
    ids.ownTeamId = auth.team_id ?? "";
    ids.botUserId = auth.user_id ?? "";
    ids.ownBotId = auth.bot_id ?? "";
    ids.botHandle = typeof auth.user === "string" ? auth.user : "";
    ids.ownWorkspaceUrl = typeof auth.url === "string" ? trimTrailingSlashes(auth.url) : "";
    if (!ids.ownTeamId || !ids.botUserId) {
      throw new Error("auth.test returned no team_id/user_id — refusing to start (cannot classify members safely)");
    }
    if (!cfg.identityEmail) {
      ids.identityMode = await directory.resolveAutoIdentityMode(app.client);
      if (ids.identityMode === "slack-id") {
        console.warn(
          "[slack] no member emails visible (users:read.email scope missing?) — keying principals on Slack ids; add the scope or set SLACK_IDENTITY_EMAIL=1 to force email keying",
        );
      }
    }
    await directory.getUserSnapshot(app.client);
    if (accounts.has(ACCOUNT_LABEL)) throw new Error(`Duplicate Slack account id: ${ACCOUNT_LABEL}`);
    accounts.set(ACCOUNT_LABEL, {
      client: app.client,
      deliveryClient,
      inFlightRuns: flow.inFlightRuns,
      threads,
      card: statusCard,
      ids,
      teamId: ids.ownTeamId,
      ...(cfg.personaId ? { personaId: cfg.personaId } : {}),
      ...(cfg.externalAccess ? { policy: cfg.externalAccess } : { hasMember }),
    });
    await app.start();
    replaySweeper?.start();
  } catch (err) {
    if (accounts.get(ACCOUNT_LABEL)?.client === app.client) accounts.delete(ACCOUNT_LABEL);
    stopped = true;
    await devIntrospection?.close().catch(swallowAs("slack: dev-introspection close on failed start", undefined));
    try {
      await app.stop();
    } catch (cleanupError) {
      throw new SlackPluginStartCleanupError(err, cleanupError, async () => {
        await app.stop();
      });
    }
    throw err;
  }
  devIntrospection?.ready({ connectedAs: auth.user ?? "", botUserId: ids.botUserId, teamId: ids.ownTeamId });
  console.log(
    `[slack-plugin] account ${ACCOUNT_LABEL} connected as @${auth.user} (bot ${ids.botUserId}) in team ${auth.team} (${ids.ownTeamId}); in-process core`,
  );

  ackEmoji.refreshAckEmoji(app.client);
  ackEmojiOverride();

  const EMOJI_CATALOG_REFRESH_MS = 6 * 60 * 60_000;
  const publishEmojiCatalog = (): void => {
    if (stopped) return;
    void Promise.resolve(app.client.emoji.list())
      .then((res: { emoji?: Record<string, string> }) => {
        const emoji: Record<string, string> = {};
        for (const [name, url] of Object.entries(res.emoji ?? {})) {
          if (typeof url === "string" && !url.startsWith("alias:")) emoji[name] = url;
        }
        return core.publishEmojiCatalog(emoji);
      })
      .catch(swallowAs("slack: emoji catalog publish", undefined));
  };
  let emojiCatalogTimer: NodeJS.Timeout | undefined;
  if (CORE_SINGLETON) {
    publishEmojiCatalog();
    emojiCatalogTimer = setInterval(publishEmojiCatalog, EMOJI_CATALOG_REFRESH_MS);
  }

  statusSweep.start();
  const stopServingDeliveries =
    CORE_SINGLETON || cfg.externalAccess
      ? core.serveDeliveries(tenant.id, (d) => deliveries.deliver(deliveryClient, d))
      : () => {};

  const contextRequestsInFlight = new Set<string>();

  const serviceContextRequest = (r: SurfaceContextRequest): void => {
    if (stopped || !r?.id || contextRequestsInFlight.has(r.id)) return;
    contextRequestsInFlight.add(r.id);
    void surfaceContext
      .fulfillSurfaceContext(app.client, r)
      .catch(swallowAs("slack: context request fulfillment", undefined))
      .finally(() => contextRequestsInFlight.delete(r.id));
  };
  let unsubscribeContextRequests = (): void => {};
  if (CORE_SINGLETON) {
    unsubscribeContextRequests = core.onContextRequest(serviceContextRequest);
    void core
      .pendingContextRequests()
      .then((pending) => pending.forEach(serviceContextRequest))
      .catch(swallowAs("slack: context request drain", undefined));
  }

  return {
    async stop(): Promise<void> {
      if (stopped) {
        await replaySweeper?.stop();
        await app.stop();
        return;
      }
      stopped = true;
      if (accounts.get(ACCOUNT_LABEL)?.client === app.client) accounts.delete(ACCOUNT_LABEL);
      await statusSweep.stop();
      await replaySweeper?.stop();
      if (emojiCatalogTimer) clearInterval(emojiCatalogTimer);
      stopServingDeliveries();
      unsubscribeContextRequests();
      try {
        await app.stop();
      } finally {
        await devIntrospection?.close();
      }
    },
  };
}
