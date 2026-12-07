import type { ModelUtilities } from "../agent/agent.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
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
import { extractChannelMessages, formatChannelMessages } from "./strategies/per-turn.ts";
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

function claimTargetsOf(batch: PassiveMemoryBatch): MemoryClaimTarget[] {
  return batch.messages.map((message) => ({
    surface: batch.surface,
    account: batch.account,
    container: batch.container,
    ts: message.ts,
    ...(message.editedAt !== undefined ? { editedAt: message.editedAt } : {}),
  }));
}

function roomKey(room: PassiveMemoryCursor): string {
  return `${room.surface}\0${room.account}\0${room.container}`;
}

function roomEligibility(
  room: PassiveMemoryRoom,
  coverage: ReadonlyMap<string, { kind: "channel" | "group"; covers: boolean }>,
): RoomEligibility {
  if (room.kind === "dm") return { status: "ineligible" };
  if (room.surface === "slack") {
    const info = coverage.get(room.container);
    if (!info) return { status: "defer" };
    return info.covers ? { status: "eligible", scope: scopeId(info.kind, room.container) } : { status: "ineligible" };
  }
  if (room.surface === GENERIC_CHAT) {
    const parsed = parseGenericChatRef(room.container);
    if (!parsed || parsed.kind !== "group") return { status: "ineligible" };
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
    const { messages } = batch;
    const targets = claimTargetsOf(batch);
    const extractable: MemoryChannelMessage[] = [];
    for (const message of messages) {
      const member = memberForMessage(batch.surface, message.authorId, cache);
      if (batch.surface === "slack") {
        if (!member || member.isBot || member.type !== "internal") continue;
      } else if (member && (member.isBot || member.type !== "internal")) {
        continue;
      }
      const text = formatMessageText(message, batch.surface, cache.namesBySlackId).trim();
      if (!text) continue;
      extractable.push({
        author: message.authorName || member?.displayName || message.authorId || "someone",
        text,
      });
    }

    if (!extractable.length) {
      if (!signal.aborted) await deps.surfaceCache.claimMemoryBatch(tenant, targets);
      return;
    }

    const extracted = await withModelRequestContext({ scopeId: scope }, () =>
      extractChannelMessages(deps.agent, scope, extractable),
    );
    if (signal.aborted) return;

    if (!extracted.length) {
      await deps.surfaceCache.claimMemoryBatch(tenant, targets, { allOrNothing: true });
      return;
    }

    const maxEdit = messages.reduce((max, m) => Math.max(max, m.editedAt ?? 0), 0);
    const idempotencyKey = `passive:${batch.surface}:${batch.account}:${batch.container}:${messages[0]!.ts}:${messages[messages.length - 1]!.ts}:${maxEdit}`;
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
    memberCaches: Map<string, TenantMemberCache>,
    signal: AbortSignal,
  ): Promise<{ nextCursor?: PassiveMemoryCursor; work: ReadyRoomWork[] }> {
    const rooms = await deps.surfaceCache.readPendingPassiveMemoryRooms(tenant, cursor ? { after: cursor } : undefined);
    if (!rooms.length || signal.aborted) return { work: [] };

    const slackRooms = rooms
      .filter((r) => r.surface === "slack" && r.kind !== "dm")
      .map((r) => ({
        id: r.container,
        ...(r.kind === "channel" || r.kind === "group" ? { kind: r.kind } : {}),
      }));
    const coverage = slackRooms.length
      ? await deps.directory.rosterCoverage(tenant, slackRooms)
      : new Map<string, { kind: "channel" | "group"; covers: boolean }>();

    const ineligibleRooms: PassiveMemoryCursor[] = [];
    const quietCandidates: Array<{ room: PassiveMemoryRoom; scope: ScopeId }> = [];
    const readyRooms: Array<{ room: PassiveMemoryRoom; scope: ScopeId }> = [];

    for (const room of rooms) {
      const eligibility = roomEligibility(room, coverage);
      if (eligibility.status === "defer") continue;
      if (eligibility.status === "ineligible") {
        ineligibleRooms.push(room);
        continue;
      }
      if (deps.quietMs > 0 && clock() - room.latestAt < deps.quietMs) continue;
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
        let cache = memberCaches.get(tenant.id);
        if (!cache) {
          cache = emptyMemberCache();
          memberCaches.set(tenant.id, cache);
        }
        await hydratePageMembers(ready, deps.directory, cache);
        for (const { batch, scope } of ready) {
          work.push({ tenantId: tenant.id, batch, scope, cache, memory: tenantMemory });
        }
      }
    }

    if (rooms.length === PASSIVE_PAGE_SIZE) {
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
      await inTenant(item.tenantId, (tenant) =>
        processBatch(tenant, item.batch, item.scope, item.cache, item.memory, signal),
      ).catch((error) => {
        if (!signal.aborted) onError(error, item.scope);
      });
    });
  }

  async function run(): Promise<void> {
    if (!deps.agent.oneShot) return;
    const controller = (active = new AbortController());
    try {
      await deps.leaderLease.hold(LEADER_LEASE_KEY, async (lost) => {
        void lost.then(() => controller.abort());
        if (controller.signal.aborted) return;
        const claimed = await deps.surfaceCache.claimPassiveMemoryTenants();
        if (!claimed.length || controller.signal.aborted) return;
        const start = rotation++ % claimed.length;
        const ordered = [...claimed.slice(start), ...claimed.slice(0, start)];
        const memberCaches = new Map<string, TenantMemberCache>();
        let activeTenants: TenantSweepState[] = ordered.map(({ tenantId }) => ({ tenantId }));
        while (activeTenants.length && !controller.signal.aborted) {
          const nextRound: TenantSweepState[] = [];
          const roundWork: ReadyRoomWork[] = [];
          for (const state of activeTenants) {
            if (controller.signal.aborted) return;
            const page = await inTenant(state.tenantId, (tenant) =>
              discoverTenantPage(tenant, state.cursor, memberCaches, controller.signal),
            ).catch((error) => {
              if (!controller.signal.aborted) onError(error);
              return { nextCursor: undefined as PassiveMemoryCursor | undefined, work: [] as ReadyRoomWork[] };
            });
            if (page.nextCursor) nextRound.push({ tenantId: state.tenantId, cursor: page.nextCursor });
            if (page.work.length) roundWork.push(...page.work);
            if (roundWork.length >= PASSIVE_PAGE_SIZE) {
              await drainWork(roundWork.splice(0), controller.signal);
            }
          }
          await drainWork(roundWork, controller.signal);
          activeTenants = nextRound;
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
