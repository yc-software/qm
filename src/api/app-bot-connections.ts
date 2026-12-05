import { randomBytes, randomUUID } from "node:crypto";
import {
  type BotConnection,
  type BotConnectionStore,
  type BotExchange,
  type ConnectionState,
  type DrivePin,
  type ExchangeState,
  type HoldReason,
  type ReplyRule,
} from "../bot-connections/connection-store.ts";
import { createConfirmations, sha256Hex } from "../bot-connections/confirmations.ts";
import { createExchangeRunner, type RoomWake } from "../bot-connections/exchange-runner.ts";
import type { ComposeModel } from "../bot-connections/reply-composer.ts";
import { createBotRooms, ownsRoom, peopleCount, type BotRoom } from "../bot-connections/rooms.ts";
import { samePerson } from "../directory/person.ts";
import { principalDestination } from "../reach/reach.ts";
import type { Tenant } from "../tenants/context.ts";
import type { TriggerOutcome } from "../triggers/run-trigger.ts";
import type { ScopeId } from "../types.ts";
import { reportFailureAs } from "../util/errors.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { App, AppDeps } from "./app-types.ts";

const CONNECT_CODE_TTL_MS = 24 * 60 * 60_000;
const RECENT_EXCHANGES = 20;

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
  replyRule?: ReplyRule;
  pins?: DrivePin[];
  stalePins?: string[];
  review: string | null;
  manage: string | null;
  canEnd: boolean;
  exchanges: BotExchangeView[];
}

export type BotAskTarget = { connectionId: string } | { personaId: string; scopeId: ScopeId } | { code: string };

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

const sheetPath = (id: string): string => `/confirm/${id}`;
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

  async function roomSeenBy(principalId: string, sessionId: string): Promise<BotRoom | null> {
    const session = await helpers.sessionForViewer(sessionId, principalId);
    return session?.botRootId ? rooms.of(session.botRootId) : null;
  }

  async function needsOwner(tenant: Tenant, found: readonly BotConnection[]): Promise<Set<string>> {
    const held = await connections!.store.heldIn(
      tenant,
      found.map((connection) => connection.id),
    );
    return new Set(
      found
        .filter(
          (connection) =>
            connection.state === "requested" ||
            connection.state === "paused" ||
            (connection.state === "active" && (held.has(connection.id) || connection.stalePins.length > 0)),
        )
        .map((connection) => connection.id),
    );
  }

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
      createdAt: exchange.createdAt,
      review,
      mine: samePerson(exchange.asker, viewer.principalId),
    };
  }

  return {
    async botConnections(tenant, principalId, sessionId) {
      const room = connections ? await roomSeenBy(principalId, sessionId) : null;
      if (!connections || !room) return null;
      const owner = ownsRoom(room, principalId);
      const found = (await connections.store.connectionsOf(tenant, [room.root.id])).filter((connection) =>
        connection.state === "proposed"
          ? connection.sourceRootId === room.root.id && samePerson(connection.requestedBy, principalId)
          : owner || connection.state === "active" || connection.state === "paused",
      );
      const [exchanges, needing] = await Promise.all([
        connections.store.exchangesOf(
          tenant,
          found.map((connection) => connection.id),
          RECENT_EXCHANGES,
        ),
        needsOwner(tenant, found),
      ]);
      const names = await app.directoryMembersFor([...new Set(exchanges.map((exchange) => exchange.asker))]);
      const views: BotConnectionView[] = [];
      for (const connection of found) {
        const answers = connection.targetRootId === room.root.id;
        const other = await rooms.of(answers ? connection.sourceRootId : connection.targetRootId);
        if (!other) continue;
        const cleared = connection.state === "active" && connection.approvedBy !== undefined;
        views.push({
          id: connection.id,
          direction: answers ? "answers" : "asks",
          bot: other.botName,
          team: answers && other.teamName ? `${other.teamName} · ${peopleCount(other.readers.length)}` : null,
          owner: other.ownerId ? await nameOf(other.ownerId) : null,
          state: connection.state,
          ...(answers
            ? { replyRule: connection.replyRule, pins: connection.pins, stalePins: connection.stalePins }
            : {}),
          review: answers && owner && needing.has(connection.id) ? sheetPath(connection.id) : null,
          manage: answers && owner && connection.state === "active" ? sheetPath(connection.id) : null,
          canEnd: owner && connection.state !== "ended" && connection.state !== "proposed",
          exchanges: exchanges
            .filter(
              (exchange) =>
                exchange.connectionId === connection.id &&
                (exchange.state !== "proposed" || samePerson(exchange.asker, principalId)),
            )
            .map((exchange) =>
              exchangeView(exchange, names.get(exchange.asker)?.displayName ?? "Someone", {
                principalId,
                answers,
                owner,
                cleared,
                connectionId: connection.id,
              }),
            ),
        });
      }
      return { owner, connections: views };
    },

    async askConnectedBot(tenant, principalId, sessionId, to, question) {
      const source = connections ? await roomSeenBy(principalId, sessionId) : null;
      if (!connections || !source || !(await helpers.mayWriteSession(principalId, source.root))) return UNAVAILABLE;
      const ownerOnly = async (): Promise<BotAsk> => ({
        ok: false,
        reason: "owner_only",
        message: `Only ${source.ownerId ? await nameOf(source.ownerId) : "the owner"} can connect ${source.botName} to another team's Bot.`,
      });
      if ("code" in to && !ownsRoom(source, principalId)) return ownerOnly();
      const mine = await connections.store.connectionsOf(tenant, [source.root.id]);
      let targetRootId: string | null | undefined;
      if ("connectionId" in to)
        targetRootId = mine.find(
          (connection) => connection.id === to.connectionId && connection.sourceRootId === source.root.id,
        )?.targetRootId;
      else if ("code" in to) {
        const code = await connections.store.redeemCode(tenant, sha256Hex(to.code.trim()));
        const offered = code ? await rooms.of(code.targetRootId) : null;
        targetRootId = offered && ownsRoom(offered, code!.createdBy) ? offered.root.id : null;
      } else targetRootId = (await app.standingBotSession(tenant, principalId, { ...to, existing: true }))?.id;
      const target = targetRootId && targetRootId !== source.root.id ? await rooms.of(targetRootId) : null;
      if (!target) return UNAVAILABLE;
      const known = mine.find(
        (connection) => connection.sourceRootId === source.root.id && connection.targetRootId === target.root.id,
      );
      const direct = source.audienceHash === target.audienceHash && (!known || known.state === "active");
      const starts = !known || known.state === "proposed" || known.state === "ended";
      if (!direct && starts && !ownsRoom(source, principalId)) return ownerOnly();
      const connection = await connections.store.pair(tenant, {
        id: `bc_${randomUUID()}`,
        sourceRootId: source.root.id,
        targetRootId: target.root.id,
        state: direct ? "active" : "proposed",
        audienceHash: source.audienceHash,
        requestedBy: principalId,
      });
      const exchangeId = `bx_${randomUUID()}`;
      const sent = await connections.store.locked(tenant, connection.id, async (locked) => {
        const [asking, answering] = await Promise.all([rooms.of(source.root.id), rooms.of(target.root.id)]);
        const now =
          direct &&
          locked.connection.state === "active" &&
          asking !== null &&
          asking.audienceHash === answering?.audienceHash;
        await locked.open({ id: exchangeId, asker: principalId, question, state: now ? "waiting" : "proposed" });
        return now;
      });
      if (sent) advanceLater(tenant, [exchangeId]);
      return { ok: true, exchangeId, review: sent ? null : sheetPath(exchangeId) };
    },

    async mintBotConnectCode(tenant, principalId, sessionId) {
      const room = connections ? await roomSeenBy(principalId, sessionId) : null;
      if (!connections || !room || !ownsRoom(room, principalId)) return null;
      const code = randomBytes(18).toString("base64url");
      const expiresAt = Date.now() + CONNECT_CODE_TTL_MS;
      await connections.store.mintCode(tenant, {
        codeHash: sha256Hex(code),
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
      await connections.store.locked(tenant, connectionId, async (locked) => {
        await locked.update({ state: "ended", approvedBy: null, pins: [] });
        await locked.cancelOpen();
      });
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
      const withdrawn = await connections.store.locked(
        tenant,
        exchange.connectionId,
        async (locked) =>
          (await locked.drop(exchangeId)) ||
          (await locked.settle(exchangeId, ["waiting", "held"], { state: "cancelled", closedAt: Date.now() })) !== null,
      );
      return withdrawn === true;
    },

    async botConfirmSheet(tenant, principalId, id) {
      return (await confirmations?.sheet(tenant, principalId, id)) ?? null;
    },

    async commitBotConfirmation(tenant, principalId, id, form) {
      if (!connections || !confirmations)
        return { status: "expired", message: "Connected bots are not available here." };
      const outcome = await confirmations.commit(tenant, principalId, id, form);
      if (outcome.status !== "done") return outcome;
      const exchange = id.startsWith("bx_") ? await connections.store.exchange(tenant, id) : null;
      const connection = await connections.store.connection(tenant, exchange?.connectionId ?? id);
      if (!connection) return outcome;
      const target = await rooms.of(connection.targetRootId);
      deps.auditLog.record(tenant, {
        at: Date.now(),
        principalId,
        action: `bot_connection.${outcome.action}.${outcome.decision}`,
        resource: id,
        scopeLabel: target?.root.scopeId ?? (`personal:${principalId}` as ScopeId),
      });
      if (!outcome.advance) return outcome;
      if (outcome.action === "send" && connection.state === "requested" && target) {
        const source = await rooms.of(connection.sourceRootId);
        tellOwner(
          target,
          `requested:${connection.id}:${connection.version}`,
          `${source?.botName ?? "Another Bot"} wants to connect to ${target.botName} and has a question waiting.`,
          connection.id,
        );
      }
      const waiting = exchange
        ? [exchange]
        : (await connections.store.exchangesOf(tenant, [connection.id], RECENT_EXCHANGES)).filter(
            (asked) => asked.state === "waiting",
          );
      advanceLater(
        tenant,
        waiting.map((asked) => asked.id),
      );
      return outcome;
    },

    async advanceBotExchange(tenant, exchangeId) {
      await runner?.advance(tenant, exchangeId);
    },

    async botRoomsNeedingOwner(tenant, principalId, roots) {
      const standing = roots.filter((root) => root.botRootId === root.id);
      if (!connections || !standing.length) return new Set();
      const answered = (
        await connections.store.connectionsOf(
          tenant,
          standing.map((root) => root.id),
        )
      ).filter((connection) => standing.some((root) => root.id === connection.targetRootId));
      const needing = answered.length ? await needsOwner(tenant, answered) : new Set<string>();
      const owned = new Set<string>();
      for (const rootId of new Set(answered.filter(({ id }) => needing.has(id)).map((c) => c.targetRootId))) {
        const room = await rooms.of(rootId);
        if (room && ownsRoom(room, principalId)) owned.add(rootId);
      }
      return owned;
    },
  };
}
