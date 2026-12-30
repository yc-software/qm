import { guestAudience, guestRef } from "../../resolution/guest-audience.ts";
import type { App } from "../../api/app-types.ts";
import type { SurfaceContextQuery, SurfaceContextResult } from "../../reach/reach.ts";
import type { ActorAssertion, Destination, TurnResult } from "../../types.ts";
import type { SurfaceCache } from "../../surface-cache/surface-cache.ts";
import type { Tenant } from "../../tenants/context.ts";
import { inTenant } from "../../tenants/claim.ts";
import { errMessage, reportFailureAs, swallow } from "../../util/errors.ts";
import type { AddressFetch } from "../../util/network.ts";
import { buildContextWindow, detectInputs } from "../context-window.ts";
import type { ConnectorSource } from "../contract.ts";
import { buildReactionTurnText, shouldSurfaceReaction } from "../reactions.ts";
import { genericChatPrincipal } from "./adapter.ts";
import type { GenericChatActionClick } from "./approvals.ts";
import type { GenericChatClient } from "./client.ts";
import { stageGenericChatFiles } from "./files.ts";
import {
  GENERIC_CHAT,
  chatContainer,
  findMessage,
  genericChatRef,
  genericChatAccount,
  genericChatTs,
  parseGenericChatEvent,
  parseGenericChatRef,
  verifyGenericChat,
  type GenericChatEvent,
  type GenericChatActionEvent,
  type GenericChatReactionEvent,
  type GenericChatUser,
} from "./protocol.ts";
import type { GenericChatTurns } from "./turns.ts";

const CONTEXT_SCAN = 500;
const CONTEXT_DEFAULT_COUNT = 100;

function eventContainer(surface: string, event: Pick<GenericChatEvent, "account" | "chat">): string {
  return chatContainer({ surface, account: event.account, kind: event.chat.kind, chat: event.chat.id });
}

type Reply = { status: number; body: Record<string, unknown> };

export function signedGenericChatHandler(
  secret: string,
  dispatch: (raw: unknown, observedAt?: number) => Promise<Reply>,
  now: () => number = Date.now,
) {
  return async (timestamp: string | undefined, signature: string | undefined, rawBody: string): Promise<Reply> => {
    if (!verifyGenericChat(secret, timestamp, signature, rawBody, now()))
      return { status: 401, body: { error: "unauthorized" } };
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch (e) {
      return { status: 400, body: { error: "invalid_json", detail: errMessage(e) } };
    }
    return dispatch(parsed, Number(timestamp) * 1000);
  };
}

type InboundApp = Pick<App, "turn" | "ingestSurfaceEvents" | "onContextRequestCreated" | "fulfillContextRequest">;

export function createGenericChatInbound(deps: {
  accountTenant: (account: string) => Promise<string | undefined>;
  client: GenericChatClient;
  stageBlob: (bytes: Uint8Array) => Promise<{ blobId: string }>;
  storageFetch?: AddressFetch;
  app: InboundApp;
  surfaceCache: Pick<SurfaceCache, "readMessages"> & Partial<Pick<SurfaceCache, "observeGroupMembers">>;
  memberCheck: (observedAt: number) => Promise<(email: string) => boolean>;
  onVouchedMembers?: (emails: string[], observedAt: number) => Promise<void>;
  unansweredReply: (result: TurnResult, destination: Destination, idempotencyKey: string) => Promise<void>;
  guestReply: (destination: Destination, idempotencyKey: string) => Promise<void>;
  turns: Pick<GenericChatTurns, "start">;
  onAction: (click: GenericChatActionClick) => Promise<void>;
  registerGroup: (
    tenant: Tenant,
    groupId: string,
    principalIds: readonly string[] | undefined,
    observedAt: number,
  ) => Promise<void | boolean>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const cache = deps.surfaceCache;
  const { surface } = deps.client;
  const containerOf = (event: Pick<GenericChatEvent, "account" | "chat">) => eventContainer(surface, event);

  async function followedThread(container: string, thread: string) {
    const [root, [lastReply]] = await Promise.all([
      findMessage(cache, surface, container, thread),
      cache.readMessages(container, { surface, sub: thread, self: true, limit: 1 }),
    ]);
    if (!root?.self && !lastReply) return undefined;
    return { ...(root?.self ? { opener: root.text } : {}), ...(lastReply ? { lastReplyTs: lastReply.ts } : {}) };
  }

  async function threadDetection(
    container: string,
    thread: string,
    followed: { opener?: string; lastReplyTs?: string },
    triggerTs: string,
  ) {
    const unanswered = await cache.readMessages(container, {
      surface,
      sub: thread,
      ...(followed.lastReplyTs ? { after: followed.lastReplyTs } : {}),
    });
    return detectInputs(
      unanswered.map((m) => ({
        name: m.authorName ?? m.authorId ?? "",
        text: m.text,
        ...(m.bot ? { isBot: true } : {}),
        ...(m.self ? { isSelf: true } : {}),
        ...(m.ts === triggerTs ? { isTrigger: true } : {}),
      })),
      followed.opener,
    );
  }

  async function dispatch(parsed: unknown, observedAt = now()): Promise<Reply> {
    const result = parseGenericChatEvent(parsed);
    if (!result.success)
      return {
        status: 400,
        body: { error: "bad_request", issues: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) },
      };
    const event = result.data;
    if (event.origin !== undefined && event.message.scoped_connector)
      return {
        status: 400,
        body: { error: "bad_request", issues: ["only the configured host can scope a connector"] },
      };
    const tenant = await deps.accountTenant(event.account);
    if (!tenant) {
      console.log(`[${surface}] ignoring an event for account ${event.account}: no serving workspace is bound to it`);
      return { status: 404, body: { error: "unknown_account" } };
    }
    if (event.origin !== undefined) event.account = genericChatAccount(event.account, event.origin);
    return inTenant(tenant, (token): Promise<Reply> => {
      switch (event.type) {
        case "reaction.added":
        case "reaction.removed":
          return acceptReaction(token, event, observedAt);
        case "action.invoked":
          return acceptAction(token, event, observedAt);
        case "message.deleted":
          return acceptDeletion(token, event, observedAt);
        default:
          return accept(token, event, observedAt);
      }
    });
  }

  const normEmail = (email: string | undefined) => email?.trim().toLowerCase();

  async function participants(
    tenant: Tenant,
    event: GenericChatEvent | GenericChatReactionEvent | GenericChatActionEvent,
    actorUser: GenericChatUser,
    observedAt: number,
  ) {
    const { chat } = event;
    const members = chat.members.filter((m) => !m.bot);
    const botActor = chat.members.some((m) => m.bot && m.id === actorUser.id);
    if (chat.kind === "dm" && (members.length !== 1 || (!botActor && members[0]!.id !== actorUser.id))) {
      console.log(
        `[${surface}] ignoring dm ${chat.id}: it lists ${members.length} non-bot member(s), and a dm must list only its one person`,
      );
      return { ignored: "not_one_to_one" } as const;
    }
    const listed = chat.members.find((m) => m.id === actorUser.id);
    const actorEmail = normEmail(actorUser.email);
    const listedEmail = normEmail(listed?.email);
    const actorConflict = Boolean(
      listed &&
      ((actorEmail && actorEmail !== listedEmail) ||
        (actorUser.member === false && listed.member === true) ||
        (actorUser.bot !== undefined && Boolean(listed.bot) !== actorUser.bot)),
    );
    const openGroup = deps.client.groupsAreExternal === true && chat.kind === "group";
    const observeGroup = surface === GENERIC_CHAT && chat.kind === "group" ? cache.observeGroupMembers : undefined;
    const existingMessage = event.type === "message.updated" || event.type === "message.deleted";
    let invalidateRoster = !listed && surface === GENERIC_CHAT && existingMessage;
    const internalIds = (people: ActorAssertion[]) => people.filter((p) => !p.isExternalGuest).map((p) => p.externalId);
    async function recordGroup(humans: ActorAssertion[]) {
      if (chat.kind !== "group") return;
      const container = containerOf(event);
      const internal = internalIds(humans);
      const known =
        !openGroup && !invalidateRoster && !actorConflict && internal.length > 0 && internal.length === humans.length;
      const [persisted, vouched] = await Promise.all([
        known && !listed ? undefined : deps.registerGroup(tenant, container, known ? internal : undefined, observedAt),
        observeGroup?.(
          tenant,
          container,
          humans.map((person) => person.externalId),
          internal,
          observedAt,
          { surface },
        ),
      ]);
      return { stale: known && persisted === false, vouched };
    }
    let humans: ActorAssertion[];
    try {
      const isInternalEmail = await deps.memberCheck(observedAt);
      const classifyHuman = (user: GenericChatUser) =>
        genericChatPrincipal(surface, user, user.member === true && isInternalEmail(normEmail(user.email) ?? ""));
      humans = members.map(classifyHuman);
      if (!listed && !actorUser.bot) invalidateRoster ||= classifyHuman(actorUser).isExternalGuest === true;
    } catch (error) {
      await recordGroup([]).catch((e) => swallow("generic-chat: invalidate group on classification failure", e));
      throw error;
    }
    const guests = humans.filter((p) => p.isExternalGuest).length;
    const guestsWelcome = event.protocol === 2 && chat.kind === "group";
    const roster = await recordGroup(humans);
    if ((guests && !guestsWelcome) || !listed || actorConflict) {
      console.log(
        `[${surface}] ignoring chat ${chat.id}: ${guests} member(s) not vouched for as internal, author listed: ${Boolean(listed)}`,
      );
      return { ignored: "unvouched_participants" } as const;
    }
    if (roster?.stale) {
      console.log(`[generic-chat] ignoring chat ${chat.id}: group roster observation is older than stored membership`);
      return { ignored: "stale_roster" } as const;
    }
    if (deps.onVouchedMembers) {
      try {
        await deps.onVouchedMembers(roster ? (roster.vouched ?? []) : internalIds(humans), observedAt);
      } catch (error) {
        await recordGroup([]).catch((e) => swallow("generic-chat: invalidate group on reactivation failure", e));
        throw error;
      }
    }
    const actor = listed.bot ? genericChatPrincipal(surface, listed, false) : humans[members.indexOf(listed)]!;
    const messageMembers = observeGroup ? {} : { members: humans.map((person) => person.externalId) };
    return { humans, messageMembers, listed, actor, guests: guests > 0, external: openGroup || guests > 0, openGroup };
  }

  function turnFrame(
    event: Pick<GenericChatEvent, "account" | "chat">,
    actor: ActorAssertion,
    actorId: string,
    who: { humans: ActorAssertion[]; external: boolean; openGroup: boolean },
    replyThread: string | undefined,
    connectorSource?: ConnectorSource,
  ) {
    const { humans, external } = who;
    const { chat } = event;
    const container = containerOf(event);
    const replyTarget = genericChatRef({
      surface,
      account: event.account,
      kind: chat.kind,
      chat: chat.id,
      ...(replyThread ? { thread: replyThread } : {}),
    });
    const author = { surface, account: event.account, id: actorId };
    return {
      surface,
      actor,
      surfaceOrigin: {
        author,
        workspace: event.account,
        ...(replyThread ? { replyThread } : {}),
        ...(connectorSource ? { connectorSource } : {}),
        ...(external ? guestAudience() : { audience: "internal" as const }),
      },
      conversation: {
        kind: chat.kind,
        threadRef: external ? guestRef(replyTarget) : replyTarget,
        ...(chat.kind === "group" ? { channelRef: external ? guestRef(container) : container, isPrivate: true } : {}),
        ...(chat.name ? { channelName: chat.name } : {}),
        audience: humans,
      },
      deliveryTarget: replyTarget,
      ...(chat.kind === "group" && replyTarget !== container
        ? {
            deliveryCandidates: [
              { target: replyTarget, label: "this thread" },
              { target: container, label: chat.name ? `${chat.name} (the whole chat)` : "the whole chat" },
            ],
          }
        : {}),
    };
  }

  async function acceptAction(tenant: Tenant, event: GenericChatActionEvent, observedAt: number) {
    const { chat, action } = event;
    const who = await participants(tenant, event, action.user, observedAt);
    if (action.user.bot) return { status: 200, body: { ok: true, ignored: "bot_action" } };
    if ("ignored" in who) return { status: 200, body: { ok: true, ignored: who.ignored } };
    if (who.actor.isExternalGuest || who.openGroup) return { status: 200, body: { ok: true, ignored: "guest" } };
    await deps.onAction({
      eventId: event.event_id,
      account: event.account,
      kind: chat.kind,
      chat: chat.id,
      ...(event.thread_id ? { thread: event.thread_id } : {}),
      messageId: event.message.id,
      actionId: action.id,
      userId: action.user.id,
      actor: who.actor,
    });
    return { status: 200, body: { ok: true } };
  }

  async function acceptReaction(tenant: Tenant, event: GenericChatReactionEvent, observedAt: number) {
    const { message, chat, reaction } = event;
    const added = event.type === "reaction.added";
    const who = await participants(tenant, event, reaction.user, observedAt);
    if (reaction.user.bot) return { status: 200, body: { ok: true, ignored: "bot_reaction" } };
    if ("ignored" in who) return { status: 200, body: { ok: true, ignored: who.ignored } };
    if (who.guests) return { status: 200, body: { ok: true, ignored: "guest_chat" } };
    const reactor = who.actor;
    const container = containerOf(event);
    const isDM = chat.kind === "dm";
    const onBotMessage =
      (message.app_post && message.user.bot === true) ||
      (await findMessage(cache, surface, container, message.id, { self: true })) !== undefined;
    const onFollowedRoot =
      !isDM && !onBotMessage && !event.thread_id && (await followedThread(container, message.id)) !== undefined;
    const surfaces = shouldSurfaceReaction({
      itemType: "message",
      reactorId: reaction.user.id,
      botUserId: "",
      isDM,
      onBotMessage,
      onFollowedRoot,
    });
    console.log(
      `[${surface}] heard reaction ${added ? "+" : "-"}:${reaction.name}: in chat ${chat.id} on message ${message.id} → ${surfaces ? "turn" : "no stake"}`,
    );
    if (!surfaces) return { status: 200, body: { ok: true, ignored: "no_stake" } };
    const authorName = message.user.name?.trim();
    const replyThread = event.thread_id ?? (chat.kind === "group" ? message.id : undefined);
    await deps.turns.start({
      where: {
        surface,
        account: event.account,
        kind: chat.kind,
        chat: chat.id,
        ...(replyThread ? { thread: replyThread } : {}),
      },
      authorId: reaction.user.id,
      trigger: genericChatTs(message.created_at, message.id),
      unprompted: true,
      synthetic: true,
      body: {
        ...turnFrame(event, reactor, reaction.user.id, who, replyThread),
        text: buildReactionTurnText({
          surfaceLabel: "Chat",
          reactorName: reactor.displayName || "Someone",
          emoji: reaction.name,
          added,
          onBotMessage,
          ...(!onBotMessage && authorName && message.user.id !== reaction.user.id ? { authorName } : {}),
          ...(message.body ? { messageText: message.body } : {}),
        }),
        redeliveryKey: `${surface}:${event.account}:${chat.id}:reaction:${event.event_id}`,
      },
    });
    return { status: 200, body: { ok: true } };
  }

  async function acceptDeletion(tenant: Tenant, event: GenericChatEvent, observedAt: number): Promise<Reply> {
    const { chat, message } = event;
    const who = await participants(tenant, event, message.user, observedAt);
    if ("ignored" in who) return { status: 200, body: { ok: true, ignored: who.ignored } };
    const container = containerOf(event);
    const known = await findMessage(cache, surface, container, message.id, { includeDeleted: true });
    if (known?.deleted) return { status: 200, body: { ok: true } };
    const authorId = known ? known.authorId : who.actor.externalId;
    await deps.app.ingestSurfaceEvents(
      [
        {
          surface,
          container,
          ts: known?.ts ?? genericChatTs(message.created_at, message.id),
          sub: known ? (known.sub ?? null) : (event.thread_id ?? null),
          ...(authorId ? { authorId } : {}),
          text: known?.text ?? message.body,
          ...(known?.self ? { self: true } : {}),
          ...((known ? known.bot : who.listed.bot) ? { bot: true } : {}),
          handled: true,
          deleted: true,
          createdAt: known?.createdAt ?? Date.parse(message.created_at),
          ...who.messageMembers,
          ...(chat.name ? { containerName: chat.name } : {}),
          kind: chat.kind,
        },
      ],
      surface,
    );
    return { status: 200, body: { ok: true } };
  }

  async function accept(tenant: Tenant, event: GenericChatEvent, observedAt: number) {
    const { message, chat } = event;
    const who = await participants(tenant, event, message.user, observedAt);
    if ("ignored" in who) return { status: 200, body: { ok: true, ignored: who.ignored } };
    const { listed, actor: author, guests, external } = who;
    const bot = listed.bot === true;
    const thread = event.thread_id ?? undefined;
    const container = containerOf(event);
    const appPost = bot && message.app_post;
    const own = appPost
      ? await findMessage(cache, surface, container, message.id, { self: true, includeDeleted: true })
      : undefined;
    if (appPost && (event.type === "message.created" || !own)) {
      console.log(
        `[${surface}] ignoring chat ${chat.id} message ${message.id}: it echoes one of the agent's own posts`,
      );
      return { status: 200, body: { ok: true, ignored: "own_message" } };
    }
    const ts = own?.ts ?? genericChatTs(message.created_at, message.id);
    const startsTurn = event.type === "message.created" && !bot && !message.backfill;
    const direct = chat.kind === "dm" || chat.participation === "always" || message.mentions_agent;
    const followed =
      startsTurn && !direct && !guests && thread !== undefined ? await followedThread(container, thread) : undefined;
    const addressed = startsTurn && (direct || followed !== undefined);
    await deps.app.ingestSurfaceEvents(
      [
        {
          surface,
          container,
          ts,
          sub: own ? (own.sub ?? null) : (thread ?? null),
          authorId: own?.authorId ?? author.externalId,
          ...(!own && author.displayName ? { authorName: author.displayName } : {}),
          text: message.body,
          ...(own ? { self: true, handled: true } : {}),
          ...(bot ? { bot: true } : {}),
          ...(message.mentions_agent ? { mentionsSelf: true } : {}),
          ...((startsTurn && direct) || external || message.backfill ? { handled: true } : {}),
          ...(followed !== undefined ? { ambientClaimed: true } : {}),
          ...(event.type === "message.updated" ? { editedAt: now() } : {}),
          createdAt: own?.createdAt ?? Date.parse(message.created_at),
          ...who.messageMembers,
          ...(chat.name ? { containerName: chat.name } : {}),
          kind: chat.kind,
        },
      ],
      surface,
    );
    if (!addressed) {
      if (startsTurn && chat.kind === "group")
        console.log(
          `[generic-chat] chat ${chat.id} message ${message.id} names no agent and is in no followed thread: left to ambient judgment`,
        );
      return { status: 200, body: { ok: true } };
    }
    const replyThread = thread ?? (chat.kind === "group" ? message.id : undefined);
    const frame = turnFrame(
      event,
      author,
      message.user.id,
      who,
      replyThread,
      message.scoped_connector
        ? { connector: message.scoped_connector, account: event.account, chatId: chat.id, messageId: message.id }
        : undefined,
    );
    const replyTarget = frame.deliveryTarget;
    if (author.isExternalGuest) {
      await deps.guestReply(
        { type: surface, target: replyTarget, account: { id: event.account, workspace: event.account } },
        `notice:${surface}:${event.account}:${chat.id}:${message.id}`,
      );
      return { status: 200, body: { ok: true, ignored: "guest_author" } };
    }
    const staged = message.files.length
      ? await stageGenericChatFiles(
          deps.client,
          { account: event.account, chat: chat.id },
          message.files,
          deps.stageBlob,
          author.displayName,
          deps.storageFetch,
        )
      : undefined;
    const selection =
      surface === GENERIC_CHAT && direct && message.model ? { model: message.model, midTurn: "queue" as const } : {};
    if (event.protocol === 2) {
      await deps.turns.start({
        where: {
          surface,
          account: event.account,
          kind: chat.kind,
          chat: chat.id,
          ...(replyThread ? { thread: replyThread } : {}),
        },
        authorId: message.user.id,
        trigger: ts,
        body: {
          ...frame,
          ...selection,
          text: message.body,
          ...(staged?.attachments.length ? { attachments: staged.attachments } : {}),
          ...(staged?.issues.length ? { inboundNotes: staged.issues } : {}),
          ...(followed && thread ? await threadDetection(container, thread, followed, ts) : {}),
          redeliveryKey: `${surface}:${event.account}:${chat.id}:${message.id}`,
        },
        ...(followed && thread ? { unprompted: true } : {}),
      });
      return { status: 200, body: { ok: true } };
    }
    const queued = await deps.app.turn({
      ...frame,
      ...selection,
      text: message.body,
      ...(staged?.attachments.length ? { attachments: staged.attachments } : {}),
      ...(staged?.issues.length ? { inboundNotes: staged.issues } : {}),
      ...(followed && thread
        ? {
            origin: { kind: "ambient" as const, entryTs: ts, live: true },
            ...(await threadDetection(container, thread, followed, ts)),
          }
        : { origin: { kind: "human" as const, messageTs: ts }, typedOn: { desktopApp: false as const } }),
      async: true,
      redeliveryKey: `${surface}:${event.account}:${chat.id}:${message.id}`,
    });
    const destination = {
      type: surface,
      target: replyTarget,
      account: { id: event.account, workspace: event.account },
    };
    if (!queued.runId)
      await deps.unansweredReply(queued, destination, `notice:${surface}:${event.account}:${chat.id}:${message.id}`);
    return { status: 200, body: { ok: true } };
  }

  async function answerContext(query: SurfaceContextQuery): Promise<SurfaceContextResult> {
    if (typeof query.searchAll === "string" && query.searchAll) return { messages: [], liveSearch: "unconfigured" };
    const ref = query.conversationTarget ? parseGenericChatRef(surface, query.conversationTarget) : null;
    if (!ref) return { messages: [], note: "this conversation can't be read" };
    const container = chatContainer(ref);
    const replies = await cache.readMessages(container, {
      surface,
      ...(ref.thread ? { sub: ref.thread } : {}),
      ...(query.before ? { before: query.before } : {}),
      limit: CONTEXT_SCAN,
    });
    const root =
      ref.thread && replies.length < CONTEXT_SCAN
        ? await findMessage(cache, surface, container, ref.thread)
        : undefined;
    const scan = root && (!query.before || root.ts < query.before) ? [root, ...replies] : replies;
    return buildContextWindow(
      scan.map((m) => ({
        ts: m.ts,
        name: m.authorName ?? m.authorId ?? "",
        text: m.text,
        ...(m.self ? { isSelf: true } : {}),
        ...(m.sub ? { parentTs: m.sub } : {}),
      })),
      {
        count: query.count ?? CONTEXT_DEFAULT_COUNT,
        ...(query.match ? { match: query.match } : {}),
        scanHasMore: replies.length === CONTEXT_SCAN,
      },
    );
  }

  deps.app.onContextRequestCreated((request) => {
    if (request.source !== surface) return;
    void answerContext(request.query)
      .then((result) => deps.app.fulfillContextRequest(request.id, { result }))
      .catch(reportFailureAs(`${surface}: answer context request`, undefined));
  });

  return { dispatch };
}
