import type { ModelUtilities } from "../agent/agent.ts";
import { ProviderTurnError } from "../core/turn-error.ts";
import {
  rosterCoverageKey,
  type DirectoryMember,
  type DirectoryStore,
  type RosterCoverageResult,
  type RosterCoverageRoom,
} from "../directory/directory-store.ts";
import { withModelRequestContext } from "../model/request-context.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { mentionedUserIds, resolveMentions } from "../slack/mrkdwn.ts";
import type {
  CachedMessage,
  MemoryClaimTarget,
  PassiveMemoryBatch,
  PassiveMemoryCursor,
  PassiveMemoryRoom,
  SurfaceCache,
} from "../surface-cache/types.ts";
import { GENERIC_CHAT, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { scopeActor, scopeId, type ScopeId } from "../types.ts";
import { forEachConcurrent } from "../util/async.ts";
import { reportFailure } from "../util/errors.ts";
import type { MemoryService } from "./memory-service.ts";
import { MalformedExtractionError, extractChannelMessages, formatChannelMessages } from "./strategies/per-turn.ts";
import type { MemoryChannelMessage } from "./strategy.ts";

const PASSIVE_PAGE_SIZE = 100;
const ROOM_CAPTURE_CONCURRENCY = 4;
const LEADER_LEASE_KEY = "memory:passive-channel-capture";

export interface PassiveChannelCapture {
  tick(): Promise<void>;
  stop(): Promise<void>;
}

export interface PassiveChannelCaptureDeps {
  agent: ModelUtilities;
  memory: MemoryService;
  surfaceCache: Pick<
    SurfaceCache,
    | "claimPassiveMemoryTenants"
    | "readPendingPassiveMemoryRooms"
    | "readPendingPassiveMemoryMessages"
    | "claimPendingMemoryRooms"
    | "claimMemoryBatch"
  >;
  directory: Pick<DirectoryStore, "getMany" | "getBySlackIds" | "rosterCoverage">;
  leaderLease: LeaderLease;
  quietMs: number;
  onError?: (error: unknown, scopeId?: ScopeId) => void;
  now?: () => number;
}

type RoomEligibility = { status: "eligible"; scope: ScopeId } | { status: "ineligible" } | { status: "defer" };

interface TenantSweepState {
  tenantId: string;
  cursor?: PassiveMemoryCursor;
}

interface TenantMemberCache {
  bySlackId: Map<string, DirectoryMember | null>;
  byPrincipalId: Map<string, DirectoryMember | null>;
  namesBySlackId: Map<string, string>;
}

function claimTargetsOf(
  room: Pick<PassiveMemoryCursor, "surface" | "account" | "container">,
  messages: readonly CachedMessage[],
): MemoryClaimTarget[] {
  return messages.map((message) => ({
    surface: room.surface,
    account: room.account,
    container: room.container,
    ts: message.ts,
    ...(message.editedAt !== undefined ? { editedAt: message.editedAt } : {}),
  }));
}

const TERMINAL_PROVIDER_CODES = new Set(["bad_request", "context_too_long", "refusal"]);
const TERMINAL_HTTP_STATUSES = new Set([400, 413, 422]);

function isContextTooLongError(error: unknown): boolean {
  if (error instanceof ProviderTurnError) return error.code === "context_too_long";
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; statusCode?: unknown };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  return status === 413;
}

function isTerminalExtractionError(error: unknown): boolean {
  if (error instanceof MalformedExtractionError) return true;
  if (error instanceof ProviderTurnError) return TERMINAL_PROVIDER_CODES.has(error.code);
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; statusCode?: unknown };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  return typeof status === "number" && TERMINAL_HTTP_STATUSES.has(status);
}

function roomKey(room: PassiveMemoryCursor): string {
  return `${room.surface}\0${room.account}\0${room.container}`;
}

function slackSyncCovers(kind: PassiveMemoryRoom["kind"], latestAt: number, coverage: RosterCoverageResult): boolean {
  const channelsSynced = coverage.channelsSyncedAt !== undefined && coverage.channelsSyncedAt > latestAt;
  const groupsSynced = coverage.groupsSyncedAt !== undefined && coverage.groupsSyncedAt > latestAt;
  if (kind === "channel") return channelsSynced;
  if (kind === "group") return groupsSynced;
  return channelsSynced && groupsSynced;
}

function roomEligibility(room: PassiveMemoryRoom, coverage: RosterCoverageResult): RoomEligibility {
  if (room.kind === "dm") return { status: "ineligible" };
  if (room.surface === "slack") {
    if (room.container.startsWith("D")) return { status: "ineligible" };
    const info = coverage.rooms.get(rosterCoverageKey("slack", room.container));
    if (!info) {
      return slackSyncCovers(room.kind, room.latestAt, coverage) ? { status: "ineligible" } : { status: "defer" };
    }
    if (info.covers) return { status: "eligible", scope: scopeId(info.kind, room.container) };
    if (!info.isExternal && !info.observed) return { status: "defer" };
    return { status: "ineligible" };
  }
  if (room.surface === GENERIC_CHAT) {
    const parsed = parseGenericChatRef(room.container);
    if (!parsed || parsed.kind !== "group" || parsed.thread !== undefined) return { status: "ineligible" };
    const info = coverage.rooms.get(rosterCoverageKey(GENERIC_CHAT, room.container));
    if (!info || !info.covers) return { status: "ineligible" };
    return { status: "eligible", scope: scopeId("group", room.container) };
  }
  return { status: "ineligible" };
}

function emptyMemberCache(): TenantMemberCache {
  return { bySlackId: new Map(), byPrincipalId: new Map(), namesBySlackId: new Map() };
}

async function hydratePageMembers(
  ready: ReadonlyArray<{ batch: PassiveMemoryBatch; scope: ScopeId }>,
  directory: Pick<DirectoryStore, "getMany" | "getBySlackIds">,
  cache: TenantMemberCache,
): Promise<void> {
  const missingSlack = new Set<string>();
  const missingPrincipal = new Set<string>();
  for (const { batch } of ready) {
    for (const message of batch.messages) {
      if (batch.surface === "slack") {
        if (message.authorId) {
          if (message.authorId.includes("@")) {
            if (!cache.byPrincipalId.has(message.authorId)) missingPrincipal.add(message.authorId);
          } else if (!cache.bySlackId.has(message.authorId)) {
            missingSlack.add(message.authorId);
          }
        }
        if (message.text.includes("<@")) {
          for (const id of mentionedUserIds(message.text)) {
            if (!message.mentions?.[id] && !cache.bySlackId.has(id)) missingSlack.add(id);
          }
        }
      } else if (message.authorId && !cache.byPrincipalId.has(message.authorId)) {
        missingPrincipal.add(message.authorId);
      }
    }
  }
  const [slackMembers, principalMembers] = await Promise.all([
    missingSlack.size
      ? directory.getBySlackIds([...missingSlack])
      : Promise.resolve(new Map<string, DirectoryMember>()),
    missingPrincipal.size
      ? directory.getMany([...missingPrincipal])
      : Promise.resolve(new Map<string, DirectoryMember>()),
  ]);
  for (const id of missingSlack) {
    const member = slackMembers.get(id) ?? null;
    cache.bySlackId.set(id, member);
    if (member?.displayName) cache.namesBySlackId.set(id, member.displayName);
  }
  for (const id of missingPrincipal) {
    const member = principalMembers.get(id) ?? null;
    cache.byPrincipalId.set(id, member);
    if (member?.slackId && member.displayName) cache.namesBySlackId.set(member.slackId, member.displayName);
  }
}

function memberForMessage(
  surface: string,
  authorId: string | undefined,
  cache: TenantMemberCache,
): DirectoryMember | undefined {
  if (!authorId) return undefined;
  if (surface === "slack" && !authorId.includes("@")) {
    return cache.bySlackId.get(authorId) ?? undefined;
  }
  return cache.byPrincipalId.get(authorId) ?? undefined;
}

function formatMessageText(
  message: CachedMessage,
  surface: string,
  namesBySlackId: ReadonlyMap<string, string>,
): string {
  if (surface !== "slack" || !message.text.includes("<@")) return message.text;
  const local = message.mentions;
  if (!local) return namesBySlackId.size ? resolveMentions(message.text, namesBySlackId) : message.text;
  return resolveMentions(message.text, { get: (id) => local[id] || namesBySlackId.get(id) });
}

export function createPassiveChannelCapture(deps: PassiveChannelCaptureDeps): PassiveChannelCapture {
  const clock = deps.now ?? Date.now;
  const onError = deps.onError ?? ((error: unknown) => reportFailure("passive channel memory capture", error));
  let running: Promise<void> | undefined;
  let active: AbortController | undefined;
  let rotation = 0;
  const unconfiguredTenants = new Set<string>();

  interface ReadyRoomWork {
    tenantId: string;
    batch: PassiveMemoryBatch;
    scope: ScopeId;
    cache: TenantMemberCache;
    memory: MemoryService;
  }

  async function processBatch(
    tenant: Tenant,
    batch: PassiveMemoryBatch,
    scope: ScopeId,
    cache: TenantMemberCache,
    memory: MemoryService,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || unconfiguredTenants.has(tenant.id)) return;
    const entries: Array<{ message: CachedMessage; item?: MemoryChannelMessage }> = [];
    for (const message of batch.messages) {
      const member = memberForMessage(batch.surface, message.authorId, cache);
      const skipped =
        batch.surface === "slack"
          ? !member || member.isBot || member.type !== "internal"
          : Boolean(member && (member.isBot || member.type !== "internal"));
      if (skipped) {
        entries.push({ message });
        continue;
      }
      const rawText = formatMessageText(message, batch.surface, cache.namesBySlackId).trim();
      if (!rawText) {
        entries.push({ message });
        continue;
      }
      const author = message.authorName || member?.displayName || message.authorId || "someone";
      entries.push({ message, item: { author, text: rawText.toWellFormed() } });
    }

    let end = entries.length;
    let processed: CachedMessage[];
    let extractable: MemoryChannelMessage[];
    let targets: MemoryClaimTarget[];
    let extracted: Awaited<ReturnType<typeof extractChannelMessages>>;

    for (;;) {
      const slice = entries.slice(0, end);
      processed = slice.map((entry) => entry.message);
      extractable = slice.flatMap((entry) => (entry.item ? [entry.item] : []));
      targets = claimTargetsOf(batch, processed);
      if (!extractable.length) {
        if (!signal.aborted && targets.length) await deps.surfaceCache.claimMemoryBatch(tenant, targets);
        return;
      }
      try {
        extracted = await withModelRequestContext({ scopeId: scope }, () =>
          extractChannelMessages(deps.agent, scope, extractable, signal),
        );
        break;
      } catch (error) {
        if (signal.aborted) return;
        if (isContextTooLongError(error) && extractable.length > 1) {
          const keep = Math.floor(extractable.length / 2);
          let seen = 0;
          end = slice.findIndex((entry) => entry.item !== undefined && ++seen === keep) + 1;
          continue;
        }
        if (isTerminalExtractionError(error)) {
          onError(error, scope);
          await deps.surfaceCache.claimMemoryBatch(tenant, targets, { allOrNothing: true });
          return;
        }
        throw error;
      }
    }
    if (signal.aborted) return;
    if (extracted === undefined) {
      if (!unconfiguredTenants.has(tenant.id)) {
        unconfiguredTenants.add(tenant.id);
        onError(new Error("passive channel capture skipped: no utility model route configured"), scope);
      }
      return;
    }

    if (!extracted.length) {
      await deps.surfaceCache.claimMemoryBatch(tenant, targets, { allOrNothing: true });
      return;
    }

    const maxEdit = processed.reduce((max, m) => Math.max(max, m.editedAt ?? 0), 0);
    const idempotencyKey = `passive:${batch.surface}:${batch.account}:${batch.container}:${processed[0]!.ts}:${processed[processed.length - 1]!.ts}:${maxEdit}`;
    let beforeCommitRan = false;
    await memory.capture(
      scope,
      extracted.map((fact) => fact.text),
      clock(),
      { actorId: scopeActor(scope), context: "maintenance" },
      {
        mode: "automatic",
        audienceScopeId: scope,
        conversationScopeId: scope,
        input: formatChannelMessages(extractable),
        idempotencyKey,
        sensitivities: extracted.map((fact) => fact.sensitivity),
        beforeCommit: async (client) => {
          beforeCommitRan = true;
          if (signal.aborted) return false;
          const claimed = await deps.surfaceCache.claimMemoryBatch(tenant, targets, {
            client,
            allOrNothing: true,
          });
          return claimed.length === targets.length;
        },
      },
    );
    if (!beforeCommitRan) {
      throw new Error("passive channel capture requires transactional notebook memory");
    }
  }

  async function discoverTenantPage(
    tenant: Tenant,
    cursor: PassiveMemoryCursor | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<{ nextCursor?: PassiveMemoryCursor; work: ReadyRoomWork[] }> {
    const rooms = await deps.surfaceCache.readPendingPassiveMemoryRooms(tenant, {
      ...(cursor ? { after: cursor } : {}),
      limit,
    });
    if (!rooms.length || signal.aborted) return { work: [] };

    const coverageRooms: RosterCoverageRoom[] = [];
    for (const r of rooms) {
      if (r.kind === "dm") continue;
      if (r.surface === "slack" && !r.container.startsWith("D")) {
        coverageRooms.push({
          surface: "slack",
          id: r.container,
          ...(r.kind === "channel" || r.kind === "group" ? { kind: r.kind } : {}),
        });
      } else if (r.surface === GENERIC_CHAT) {
        const parsed = parseGenericChatRef(r.container);
        if (parsed && parsed.kind === "group" && parsed.thread === undefined) {
          coverageRooms.push({ surface: GENERIC_CHAT, id: r.container, kind: "group" });
        }
      }
    }
    const coverage: RosterCoverageResult = coverageRooms.length
      ? await deps.directory.rosterCoverage(tenant, coverageRooms)
      : { rooms: new Map() };

    const ineligibleRooms: PassiveMemoryCursor[] = [];
    const quietCandidates: Array<{ room: PassiveMemoryRoom; scope: ScopeId }> = [];
    const readyRooms: Array<{ room: PassiveMemoryRoom; scope: ScopeId }> = [];

    for (const room of rooms) {
      const quietElapsed = deps.quietMs <= 0 || clock() - room.latestAt >= deps.quietMs;
      const eligibility = roomEligibility(room, coverage);
      if (eligibility.status === "defer") continue;
      if (eligibility.status === "ineligible") {
        ineligibleRooms.push(room);
        continue;
      }
      if (!quietElapsed) continue;
      quietCandidates.push({ room, scope: eligibility.scope });
    }

    const tenantMemory = quietCandidates.length ? ((await deps.memory.snapshot?.()) ?? deps.memory) : deps.memory;
    const allowedScopes =
      quietCandidates.length && tenantMemory.allowsAutomaticNotebookCapture
        ? await tenantMemory.allowsAutomaticNotebookCapture([...new Set(quietCandidates.map((c) => c.scope))])
        : undefined;
    for (const candidate of quietCandidates) {
      if (allowedScopes && !allowedScopes.has(candidate.scope)) {
        ineligibleRooms.push(candidate.room);
        continue;
      }
      readyRooms.push(candidate);
    }

    if (ineligibleRooms.length) {
      await deps.surfaceCache.claimPendingMemoryRooms(tenant, ineligibleRooms);
    }

    const work: ReadyRoomWork[] = [];
    if (readyRooms.length && !signal.aborted) {
      const byRoom = await deps.surfaceCache.readPendingPassiveMemoryMessages(
        tenant,
        readyRooms.map((r) => r.room),
      );
      const ready: Array<{ batch: PassiveMemoryBatch; scope: ScopeId }> = [];
      for (const { room, scope } of readyRooms) {
        const messages = byRoom.get(roomKey(room));
        if (messages?.length) ready.push({ batch: { ...room, messages }, scope });
      }
      if (ready.length && !signal.aborted) {
        const cache = emptyMemberCache();
        await hydratePageMembers(ready, deps.directory, cache);
        for (const { batch, scope } of ready) {
          work.push({ tenantId: tenant.id, batch, scope, cache, memory: tenantMemory });
        }
      }
    }

    if (rooms.length === limit) {
      const last = rooms[rooms.length - 1]!;
      return {
        nextCursor: {
          surface: last.surface,
          account: last.account,
          container: last.container,
        },
        work,
      };
    }
    return { work };
  }

  async function drainWork(items: ReadyRoomWork[], signal: AbortSignal): Promise<void> {
    if (!items.length || signal.aborted) return;
    await forEachConcurrent([...items].reverse(), ROOM_CAPTURE_CONCURRENCY, async (item) => {
      if (signal.aborted) return;
      await inTenant(item.tenantId, async (tenant) => {
        try {
          await processBatch(tenant, item.batch, item.scope, item.cache, item.memory, signal);
        } catch (error) {
          if (!signal.aborted) onError(error, item.scope);
        }
      }).catch((error) => {
        if (!signal.aborted) onError(error, item.scope);
      });
    });
  }

  async function run(): Promise<void> {
    if (!deps.agent.oneShot) return;
    unconfiguredTenants.clear();
    const controller = (active = new AbortController());
    try {
      await deps.leaderLease.hold(LEADER_LEASE_KEY, async (lost) => {
        void lost.then(() => controller.abort());
        if (controller.signal.aborted) return;
        const claimed = await deps.surfaceCache.claimPassiveMemoryTenants();
        if (!claimed.length || controller.signal.aborted) return;
        const start = rotation++ % claimed.length;
        const ordered = [...claimed.slice(start), ...claimed.slice(0, start)];
        let activeTenants: TenantSweepState[] = ordered.map(({ tenantId }) => ({ tenantId }));
        while (activeTenants.length && !controller.signal.aborted) {
          const nextRound: TenantSweepState[] = [];
          const roundWork: ReadyRoomWork[] = [];
          for (const state of activeTenants) {
            if (controller.signal.aborted) return;
            if (unconfiguredTenants.has(state.tenantId)) continue;
            const page = await inTenant(state.tenantId, async (tenant) => {
              try {
                return await discoverTenantPage(tenant, state.cursor, PASSIVE_PAGE_SIZE, controller.signal);
              } catch (error) {
                if (!controller.signal.aborted) onError(error);
                return { nextCursor: undefined as PassiveMemoryCursor | undefined, work: [] as ReadyRoomWork[] };
              }
            }).catch((error) => {
              if (!controller.signal.aborted) onError(error);
              return { nextCursor: undefined as PassiveMemoryCursor | undefined, work: [] as ReadyRoomWork[] };
            });
            if (page.nextCursor && !unconfiguredTenants.has(state.tenantId)) {
              nextRound.push({ tenantId: state.tenantId, cursor: page.nextCursor });
            }
            if (page.work.length) roundWork.push(...page.work);
            if (roundWork.length >= PASSIVE_PAGE_SIZE) {
              await drainWork(roundWork.splice(0), controller.signal);
            }
          }
          await drainWork(roundWork, controller.signal);
          activeTenants = nextRound.filter((state) => !unconfiguredTenants.has(state.tenantId));
        }
      });
    } catch (error) {
      if (!controller.signal.aborted) onError(error);
    } finally {
      if (active === controller) active = undefined;
    }
  }

  return {
    tick() {
      return (running ??= run().finally(() => {
        running = undefined;
      }));
    },
    async stop() {
      active?.abort();
      await running;
    },
  };
}
