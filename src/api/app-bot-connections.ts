import { randomBytes, randomUUID } from "node:crypto";
import {
  EXCHANGE_PAGE,
  type BotConnection,
  type BotConnectionStore,
  type BotExchange,
  type ConnectionState,
  type DrivePin,
  type ExchangeState,
  type HoldReason,
  type ReplyRule,
} from "../bot-connections/connection-store.ts";
import { createConfirmations, sheetPath, startsConnection } from "../bot-connections/confirmations.ts";
import {
  answersDirectly,
  audienceCleared,
  createExchangeRunner,
  exchangeLockKey,
  type RoomWake,
} from "../bot-connections/exchange-runner.ts";
import type { ComposeModel } from "../bot-connections/reply-composer.ts";
import { createBotRooms, ownsRoom, peopleCount, type BotRoom } from "../bot-connections/rooms.ts";
import { SECRET_DROP_TTL_MS } from "../credentials/secret-drop.ts";
import { samePerson } from "../directory/person.ts";
import { principalDestination } from "../reach/reach.ts";
import type { Tenant } from "../tenants/context.ts";
import type { TriggerOutcome } from "../triggers/run-trigger.ts";
import { hashId } from "../util/crypto.ts";
import { reportFailureAs } from "../util/errors.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { App, AppDeps } from "./app-types.ts";

const codeHashOf = (code: string): string => hashId([code.trim()], 64);

export interface BotConnectionDeps {
  store: BotConnectionStore;
  compose?: ComposeModel;
  wake(spec: RoomWake): Promise<TriggerOutcome>;
}

interface BotExchangeView {
  id: string;
  question: string;
  asker: string;
  state: ExchangeState;
  holdReason?: HoldReason;
  reply?: string;
  unannounced?: true;
  createdAt: number;
  review: string | null;
  mine: boolean;
}

export interface BotConnectionView {
  id: string;
  direction: "asks" | "answers";
  bot: string;
  team: string | null;
  owner: string | null;
  state: ConnectionState;
  direct: boolean;
  earlier: string | null;
  replyRule?: ReplyRule;
  pins?: DrivePin[];
  stalePins?: string[];
  review: string | null;
  manage: string | null;
  canEnd: boolean;
  exchanges: BotExchangeView[];
}

export type BotAskTarget = { connectionId: string } | { roomId: string } | { code: string };

export type BotAsk =
  | { ok: true; exchangeId: string; review: string | null }
  | { ok: false; reason: "unavailable" | "owner_only"; message: string };

type Methods = Pick<
  App,
  | "botConnections"
  | "askConnectedBot"
  | "mintBotConnectCode"
  | "endBotConnection"
  | "withdrawBotAsk"
  | "botConfirmSheet"
  | "commitBotConfirmation"
  | "advanceBotExchange"
  | "botRoomsNeedingOwner"
>;

const UNAVAILABLE: BotAsk = {
  ok: false,
  reason: "unavailable",
  message: "That Bot can't be asked from here. Check the connect code, or ask its owner for a new one.",
};

export function createBotConnectionMethods(deps: AppDeps, app: App, helpers: AppHelpers): Methods {
  const connections = deps.botConnections;
  const nameOf = async (principalId: string): Promise<string> =>
    (await deps.directory.get(principalId))?.displayName ?? "Someone";
  const rooms = createBotRooms({
    sessions: deps.sessions,
    ...(deps.personas ? { personas: deps.personas } : {}),
    projects: deps.projects,
    readers: (principalIds, root) => helpers.botAccess.readers(principalIds, root),
    isActive: (principalId) => deps.identity.isInternal(deps.identity.classify(principalId)),
  });

  function tellOwner(target: BotRoom, key: string, text: string, id: string): void {
    const base = deps.publicWebUrl ? new URL(sheetPath(id), deps.publicWebUrl).href : null;
    if (!target.ownerId || !base) return;
    void deps.deliveries
      .enqueue({
        destination: principalDestination(target.ownerId, target.ownerId),
        text: `${text}\n${base}`,
        idempotencyKey: `bot-connection:${key}`,
      })
      .catch(reportFailureAs("bot connection: tell owner", undefined, key));
  }

  const runner =
    connections &&
    createExchangeRunner({
      store: connections.store,
      rooms,
      ...(deps.drive ? { drive: deps.drive } : {}),
      lock: deps.advisoryLock,
      ...(connections.compose ? { compose: connections.compose } : {}),
      wake: connections.wake,
      nameOf,
      onHeld: async (_tenant, connection, exchange, target) => {
        const source = await rooms.of(connection.sourceRootId);
        tellOwner(
          target,
          `held:${exchange.id}`,
          `${target.botName} drafted a reply for ${source?.botName ?? "another Bot"}. Nothing is sent until you approve it.`,
          connection.state === "active" ? exchange.id : connection.id,
        );
      },
    });
  const confirmations =
    connections &&
    createConfirmations({
      store: connections.store,
      rooms,
      ...(deps.drive ? { drive: deps.drive } : {}),
      mayWrite: (principalId, root) => helpers.mayWriteSession(principalId, root),
      nameOf,
    });

  const advanceLater = (tenant: Tenant, exchangeIds: readonly string[]): void => {
    for (const id of exchangeIds)
      void app.advanceBotExchange(tenant, id).catch(reportFailureAs("bot connection: advance", undefined, id));
  };

  async function sameReaderRooms(tenant: Tenant, principalId: string, source: BotRoom): Promise<BotRoom[]> {
    const standing = await deps.sessions.standingBotRoots(tenant, source.root.scopeId);
    const readable = await helpers.botAccess.readable(
      [principalId],
      standing.filter((root) => root.id !== source.root.id && root.personaId),
    );
    const nearby = await roomsOf(readable.map((root) => root.id));
    return [...nearby.values()].filter((room) => room.audienceHash === source.audienceHash);
  }

  async function roomSeenBy(principalId: string, sessionId: string): Promise<BotRoom | null> {
    const session = await helpers.sessionForViewer(sessionId, principalId);
    return session?.botRootId ? rooms.of(session.botRootId) : null;
  }

  const needsOwner = (connection: BotConnection): boolean =>
    connection.state === "requested" ||
    connection.state === "paused" ||
    (connection.state === "active" && (connection.hasHeld || connection.stalePins.length > 0));

  async function roomsOf(rootIds: readonly string[]): Promise<Map<string, BotRoom>> {
    const ids = [...new Set(rootIds)];
    const found = await Promise.all(ids.map((id) => rooms.of(id)));
    return new Map(found.flatMap((room, i) => (room ? [[ids[i]!, room] as const] : [])));
  }

  const ownerOf = (room: BotRoom): string[] => (room.ownerId ? [room.ownerId] : []);

  function exchangeView(
    exchange: BotExchange,
    asker: string,
    viewer: { principalId: string; answers: boolean; owner: boolean; cleared: boolean; connectionId: string },
  ): BotExchangeView {
    let review: string | null = null;
    if (exchange.state === "proposed" && samePerson(exchange.asker, viewer.principalId))
      review = sheetPath(exchange.id);
    if (exchange.state === "held" && viewer.answers && viewer.owner)
      review = sheetPath(viewer.cleared ? exchange.id : viewer.connectionId);
    return {
      id: exchange.id,
      question: exchange.question,
      asker,
      state: exchange.state === "held" && !viewer.answers ? "waiting" : exchange.state,
      ...(exchange.holdReason && viewer.answers ? { holdReason: exchange.holdReason } : {}),
      ...(exchange.reply !== undefined ? { reply: exchange.reply } : {}),
      ...(exchange.failedReason !== undefined && !viewer.answers ? { unannounced: true as const } : {}),
      createdAt: exchange.createdAt,
      review,
      mine: samePerson(exchange.asker, viewer.principalId),
    };
  }

  return {
    async botConnections(tenant, principalId, sessionId, earlier) {
      const room = connections ? await roomSeenBy(principalId, sessionId) : null;
      if (!connections || !room) return null;
      const owner = ownsRoom(room, principalId);
      const found = (await connections.store.connectionsOf(tenant, [room.root.id])).filter(
        (connection) =>
          (!earlier || connection.id === earlier.connectionId) &&
          (connection.state === "proposed"
            ? connection.sourceRootId === room.root.id && samePerson(connection.requestedBy, principalId)
            : owner || connection.state === "active" || connection.state === "paused"),
      );
      const answers = (connection: BotConnection): boolean => connection.targetRootId === room.root.id;
      const [exchanges, others] = await Promise.all([
        connections.store.exchangesOf(
          tenant,
          found.map((connection) => connection.id),
          earlier?.before,
        ),
        roomsOf(found.map((connection) => (answers(connection) ? connection.sourceRootId : connection.targetRootId))),
      ]);
      const names = await app.directoryMembersFor([
        ...new Set([...exchanges.map((exchange) => exchange.asker), ...[...others.values()].flatMap(ownerOf)]),
      ]);
      const nameIn = (principal: string): string => names.get(principal)?.displayName ?? "Someone";
      const linked = new Set(
        found
          .filter((connection) => !answers(connection) && !startsConnection(connection.state))
          .map((connection) => connection.targetRootId),
      );
      const nearby = owner && !earlier ? await sameReaderRooms(tenant, principalId, room) : [];
      const views = found.flatMap((connection): BotConnectionView[] => {
        const answering = answers(connection);
        const other = others.get(answering ? connection.sourceRootId : connection.targetRootId);
        if (!other) return [];
        const sameReaders = room.audienceHash === other.audienceHash;
        const stored = answersDirectly(connection);
        const direct = sameReaders && (stored || (!answering && startsConnection(connection.state)));
        const unseen = answering && !owner && (connection.state === "paused" || (stored && !sameReaders));
        const cleared =
          connection.state === "active" &&
          !stored &&
          audienceCleared(connection, answering ? other : room, answering ? room : other);
        const mine = answering && owner;
        const page = exchanges.filter((exchange) => exchange.connectionId === connection.id);
        const asked = unseen ? page.filter((exchange) => exchange.state === "released") : page;
        const last = page[EXCHANGE_PAGE - 1];
        return [
          {
            id: connection.id,
            direction: answering ? "answers" : "asks",
            bot: other.botName,
            team:
              (answering || sameReaders) && other.teamName
                ? `${other.teamName} · ${peopleCount(other.readers.length)}`
                : null,
            owner: other.ownerId ? nameIn(other.ownerId) : null,
            state: connection.state,
            direct,
            earlier: last ? `${last.createdAt}:${last.id}` : null,
            ...(answering
              ? { replyRule: connection.replyRule, pins: connection.pins, stalePins: connection.stalePins }
              : {}),
            review: mine && needsOwner(connection) ? sheetPath(connection.id) : null,
            manage: mine && connection.state === "active" && !stored ? sheetPath(connection.id) : null,
            canEnd: owner && !startsConnection(connection.state),
            exchanges: asked
              .filter((exchange) => exchange.state !== "proposed" || samePerson(exchange.asker, principalId))
              .map((exchange) =>
                exchangeView(exchange, nameIn(exchange.asker), {
                  principalId,
                  answers: answering,
                  owner,
                  cleared,
                  connectionId: connection.id,
                }),
              ),
          },
        ];
      });
      return {
        owner,
        askable: nearby
          .filter((near) => !linked.has(near.root.id))
          .map((near) => ({ roomId: near.root.id, bot: near.botName, team: near.teamName })),
        connections: views,
      };
    },

    async askConnectedBot(tenant, principalId, sessionId, to, question) {
      const source = connections ? await roomSeenBy(principalId, sessionId) : null;
      if (!connections || !source || !(await helpers.mayWriteSession(principalId, source.root))) return UNAVAILABLE;
      const ownerOnly = async (): Promise<BotAsk> => ({
        ok: false,
        reason: "owner_only",
        message: `Only ${source.ownerId ? await nameOf(source.ownerId) : "the owner"} can connect ${source.botName} to another team's Bot.`,
      });
      if (!("connectionId" in to) && !ownsRoom(source, principalId)) return ownerOnly();
      const mine = await connections.store.connectionsOf(tenant, [source.root.id]);
      let target: BotRoom | null = null;
      if ("connectionId" in to) {
        const chosen = mine.find(
          (connection) => connection.id === to.connectionId && connection.sourceRootId === source.root.id,
        );
        target = chosen ? await rooms.of(chosen.targetRootId) : null;
      } else if ("roomId" in to) {
        const nearby = await sameReaderRooms(tenant, principalId, source);
        target = nearby.find((room) => room.root.id === to.roomId) ?? null;
      } else {
        const code = await connections.store.codeTarget(tenant, codeHashOf(to.code));
        const offered = code ? await rooms.of(code.targetRootId) : null;
        target = offered && ownsRoom(offered, code!.createdBy) && offered.root.id !== source.root.id ? offered : null;
      }
      if (!target) return UNAVAILABLE;
      const known = mine.find(
        (connection) => connection.sourceRootId === source.root.id && connection.targetRootId === target.root.id,
      );
      const starts = !known || startsConnection(known.state);
      const direct = source.audienceHash === target.audienceHash && (starts || answersDirectly(known));
      if (starts && !ownsRoom(source, principalId)) return ownerOnly();
      const connection = await connections.store.pair(
        tenant,
        {
          id: `bc_${randomUUID()}`,
          sourceRootId: source.root.id,
          targetRootId: target.root.id,
          state: direct ? "active" : "proposed",
          replyRule: direct ? "direct" : "ask",
          audienceHash: source.audienceHash,
          requestedBy: principalId,
        },
        "code" in to ? codeHashOf(to.code) : undefined,
      );
      if (!connection) return UNAVAILABLE;
      const readers = direct ? await roomsOf([source.root.id, target.root.id]) : new Map<string, BotRoom>();
      const stillSame =
        direct && readers.get(source.root.id)?.audienceHash === readers.get(target.root.id)?.audienceHash;
      const exchangeId = `bx_${randomUUID()}`;
      const opened = await connections.store.locked(tenant, connection.id, async (locked) => {
        if (startsConnection(locked.connection.state) && !ownsRoom(source, principalId)) return null;
        if (stillSame && startsConnection(locked.connection.state))
          await locked.update({
            state: "active",
            replyRule: "direct",
            audienceHash: source.audienceHash,
            requestedBy: principalId,
            approvedBy: null,
            pins: [],
          });
        const sent = stillSame && answersDirectly(locked.connection);
        await locked.open({ id: exchangeId, asker: principalId, question, state: sent ? "waiting" : "proposed" });
        return { sent };
      });
      if (!opened) return UNAVAILABLE;
      if (opened.sent) advanceLater(tenant, [exchangeId]);
      return { ok: true, exchangeId, review: opened.sent ? null : sheetPath(exchangeId) };
    },

    async mintBotConnectCode(tenant, principalId, sessionId) {
      const room = connections ? await roomSeenBy(principalId, sessionId) : null;
      if (!connections || !room || !ownsRoom(room, principalId)) return null;
      const code = randomBytes(18).toString("base64url");
      const expiresAt = Date.now() + SECRET_DROP_TTL_MS;
      await connections.store.mintCode(tenant, {
        codeHash: codeHashOf(code),
        targetRootId: room.root.id,
        createdBy: principalId,
        expiresAt,
      });
      return { code, expiresAt };
    },

    async endBotConnection(tenant, principalId, connectionId) {
      const connection = await connections?.store.connection(tenant, connectionId);
      const sides = connection
        ? await Promise.all([rooms.of(connection.sourceRootId), rooms.of(connection.targetRootId)])
        : [];
      if (!connections || !sides.some((room) => room && ownsRoom(room, principalId))) return false;
      await connections.store.locked(tenant, connectionId, (locked) => locked.end());
      deps.auditLog.record(tenant, {
        at: Date.now(),
        principalId,
        action: "bot_connection.end",
        resource: connectionId,
        scopeLabel: sides.find((room) => room && ownsRoom(room, principalId))!.root.scopeId,
      });
      return true;
    },

    async withdrawBotAsk(tenant, principalId, exchangeId) {
      const exchange = await connections?.store.exchange(tenant, exchangeId);
      if (!connections || !exchange || !samePerson(exchange.asker, principalId)) return false;
      const withdrawn = await deps.advisoryLock.tryWithLock(exchangeLockKey(exchangeId), () =>
        connections.store.locked(
          tenant,
          exchange.connectionId,
          async (locked) =>
            (await locked.drop(exchangeId)) ||
            (await locked.settle(exchangeId, ["waiting", "held"], { state: "cancelled", closedAt: Date.now() })) !==
              null,
        ),
      );
      return withdrawn === true;
    },

    async botConfirmSheet(tenant, principalId, id) {
      return (await confirmations?.sheet(tenant, principalId, id)) ?? null;
    },

    async commitBotConfirmation(tenant, principalId, id, form, binding) {
      if (!connections || !confirmations)
        return { status: "expired", message: "Connected bots are not available here." };
      const { outcome, found } = await confirmations.commit(tenant, principalId, id, form, binding);
      if (outcome.status !== "done" || !found) return outcome;
      deps.auditLog.record(tenant, {
        at: Date.now(),
        principalId,
        action: `bot_connection.${outcome.action}.${outcome.decision}`,
        resource: id,
        scopeLabel: (outcome.action === "send" ? found.source : found.target).root.scopeId,
      });
      if (outcome.asksOwner)
        tellOwner(
          found.target,
          `requested:${id}`,
          `${found.source.botName} wants to connect to ${found.target.botName} and has a question waiting.`,
          found.connection.id,
        );
      if (outcome.advance)
        advanceLater(tenant, found.exchange ? [id] : await connections.store.waitingIn(tenant, found.connection.id));
      return outcome;
    },

    async advanceBotExchange(tenant, exchangeId) {
      await runner?.advance(tenant, exchangeId);
    },

    async botRoomsNeedingOwner(tenant, principalId, roots) {
      const standing = new Set(roots.filter((root) => root.botRootId === root.id).map((root) => root.id));
      if (!connections || !standing.size) return new Set();
      const owed = (await connections.store.connectionsOf(tenant, [...standing]))
        .filter((connection) => standing.has(connection.targetRootId) && needsOwner(connection))
        .map((connection) => connection.targetRootId);
      const answering = await roomsOf(owed);
      return new Set([...answering].filter(([, room]) => ownsRoom(room, principalId)).map(([rootId]) => rootId));
    },
  };
}
