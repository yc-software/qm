import type { ModelUtilities } from "../agent/agent.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import { foldPrincipalId } from "../directory/person.ts";
import { withModelRequestContext } from "../model/request-context.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { resolveMentions } from "../slack/mrkdwn.ts";
import type {
  CachedMessage,
  MemoryClaimTarget,
  PassiveMemoryBatch,
  PassiveMemoryCursor,
  SurfaceCache,
} from "../surface-cache/types.ts";
import { GENERIC_CHAT, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { scopeActor, scopeId, type ScopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";
import type { MemoryService } from "./memory-service.ts";
import { extractChannelMessages, formatChannelMessages } from "./strategies/per-turn.ts";
import type { MemoryChannelMessage } from "./strategy.ts";

const PASSIVE_PAGE_SIZE = 100;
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
    "claimPassiveMemoryTenants" | "readPendingPassiveMemoryBatches" | "claimMemoryBatch"
  >;
  directory: Pick<DirectoryStore, "list" | "rosterCoverage">;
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

function claimTargetsOf(batch: PassiveMemoryBatch): MemoryClaimTarget[] {
  return batch.messages.map((message) => ({
    surface: batch.surface,
    account: batch.account,
    container: batch.container,
    ts: message.ts,
    ...(message.editedAt !== undefined ? { editedAt: message.editedAt } : {}),
  }));
}

function roomEligibility(
  batch: PassiveMemoryBatch,
  coverage: ReadonlyMap<string, { kind: "channel" | "group"; covers: boolean }>,
): RoomEligibility {
  if (batch.kind === "dm") return { status: "ineligible" };
  if (batch.surface === "slack") {
    const info = coverage.get(batch.container);
    if (!info) return { status: "defer" };
    return info.covers ? { status: "eligible", scope: scopeId(info.kind, batch.container) } : { status: "ineligible" };
  }
  if (batch.surface === GENERIC_CHAT) {
    const parsed = parseGenericChatRef(batch.container);
    if (!parsed || parsed.kind !== "group") return { status: "ineligible" };
    return { status: "eligible", scope: scopeId("group", batch.container) };
  }
  return { status: "ineligible" };
}

function buildMemberLookup(roster: readonly DirectoryMember[]): {
  byId: Map<string, DirectoryMember>;
  namesBySlackId: Map<string, string>;
} {
  const byId = new Map<string, DirectoryMember>();
  const namesBySlackId = new Map<string, string>();
  for (const member of roster) {
    byId.set(member.principalId, member);
    byId.set(foldPrincipalId(member.principalId), member);
    if (member.slackId) {
      byId.set(member.slackId, member);
      if (member.displayName) namesBySlackId.set(member.slackId, member.displayName);
    }
  }
  return { byId, namesBySlackId };
}

function formatMessageText(
  message: CachedMessage,
  surface: string,
  namesBySlackId: ReadonlyMap<string, string>,
): string {
  if (surface !== "slack") return message.text;
  if (!namesBySlackId.size && !message.mentions) return message.text;
  if (!message.mentions) return resolveMentions(message.text, namesBySlackId);
  const combined = new Map(namesBySlackId);
  for (const [id, name] of Object.entries(message.mentions)) {
    if (name) combined.set(id, name);
  }
  return resolveMentions(message.text, combined);
}

export function createPassiveChannelCapture(deps: PassiveChannelCaptureDeps): PassiveChannelCapture {
  const clock = deps.now ?? Date.now;
  const onError = deps.onError ?? ((error: unknown) => reportFailure("passive channel memory capture", error));
  let running: Promise<void> | undefined;
  let active: AbortController | undefined;
  let rotation = 0;

  async function processBatch(
    tenant: Tenant,
    batch: PassiveMemoryBatch,
    scope: ScopeId,
    lookup: ReturnType<typeof buildMemberLookup>,
    signal: AbortSignal,
  ): Promise<void> {
    const { messages } = batch;
    const targets = claimTargetsOf(batch);
    const extractable: MemoryChannelMessage[] = [];
    for (const message of messages) {
      const member = message.authorId
        ? (lookup.byId.get(message.authorId) ?? lookup.byId.get(foldPrincipalId(message.authorId)))
        : undefined;
      if (batch.surface === "slack") {
        if (!member || member.isBot || member.type !== "internal") continue;
      } else if (member && (member.isBot || member.type !== "internal")) {
        continue;
      }
      const text = formatMessageText(message, batch.surface, lookup.namesBySlackId).trim();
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
    let beforeCommitCalled = false;
    await deps.memory.capture(
      scope,
      extracted.map((fact) => fact.text),
      clock(),
      { actorId: scopeActor(scope), context: "conversation" },
      {
        mode: "automatic",
        audienceScopeId: scope,
        conversationScopeId: scope,
        input: formatChannelMessages(extractable),
        idempotencyKey,
        sensitivities: extracted.map((fact) => fact.sensitivity),
        beforeCommit: async (client) => {
          beforeCommitCalled = true;
          if (signal.aborted) return false;
          const claimed = await deps.surfaceCache.claimMemoryBatch(tenant, targets, {
            client,
            allOrNothing: true,
          });
          return claimed.length === targets.length;
        },
      },
    );
    if (!beforeCommitCalled && !signal.aborted) {
      await deps.surfaceCache.claimMemoryBatch(tenant, targets, { allOrNothing: true });
    }
  }

  async function sweepTenantPage(
    tenant: Tenant,
    cursor: PassiveMemoryCursor | undefined,
    lookupCache: Map<string, ReturnType<typeof buildMemberLookup>>,
    signal: AbortSignal,
  ): Promise<PassiveMemoryCursor | undefined> {
    const batches = await deps.surfaceCache.readPendingPassiveMemoryBatches(
      tenant,
      cursor ? { after: cursor } : undefined,
    );
    if (!batches.length || signal.aborted) return undefined;

    const slackRooms = batches
      .filter((b) => b.surface === "slack" && b.kind !== "dm")
      .map((b) => ({
        id: b.container,
        ...(b.kind === "channel" || b.kind === "group" ? { kind: b.kind } : {}),
      }));
    const coverage = slackRooms.length
      ? await deps.directory.rosterCoverage(tenant, slackRooms)
      : new Map<string, { kind: "channel" | "group"; covers: boolean }>();

    const ineligibleTargets: MemoryClaimTarget[] = [];
    const ready: Array<{ batch: PassiveMemoryBatch; scope: ScopeId }> = [];

    for (const batch of batches) {
      const eligibility = roomEligibility(batch, coverage);
      if (eligibility.status === "defer") continue;
      if (eligibility.status === "ineligible") {
        ineligibleTargets.push(...claimTargetsOf(batch));
        continue;
      }
      const latestAt = batch.messages.reduce((max, m) => Math.max(max, m.editedAt ?? m.createdAt), 0);
      if (deps.quietMs > 0 && clock() - latestAt < deps.quietMs) continue;
      ready.push({ batch, scope: eligibility.scope });
    }

    if (ineligibleTargets.length) {
      await deps.surfaceCache.claimMemoryBatch(tenant, ineligibleTargets);
    }

    if (ready.length && !signal.aborted) {
      let lookup = lookupCache.get(tenant.id);
      if (!lookup) {
        lookup = buildMemberLookup(await deps.directory.list());
        lookupCache.set(tenant.id, lookup);
      }
      for (const { batch, scope } of ready) {
        if (signal.aborted) return undefined;
        try {
          await processBatch(tenant, batch, scope, lookup, signal);
        } catch (error) {
          if (signal.aborted) return undefined;
          onError(error, scope);
        }
      }
    }

    if (batches.length === PASSIVE_PAGE_SIZE) {
      const last = batches[batches.length - 1]!;
      return {
        oldestTs: last.oldestTs,
        surface: last.surface,
        account: last.account,
        container: last.container,
      };
    }
    return undefined;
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
        const lookupCache = new Map<string, ReturnType<typeof buildMemberLookup>>();
        let activeTenants: TenantSweepState[] = ordered.map(({ tenantId }) => ({ tenantId }));
        while (activeTenants.length && !controller.signal.aborted) {
          const nextRound: TenantSweepState[] = [];
          for (const state of activeTenants) {
            if (controller.signal.aborted) return;
            const nextCursor = await inTenant(state.tenantId, (tenant) =>
              sweepTenantPage(tenant, state.cursor, lookupCache, controller.signal),
            ).catch((error) => {
              if (!controller.signal.aborted) onError(error);
              return undefined;
            });
            if (nextCursor) nextRound.push({ tenantId: state.tenantId, cursor: nextCursor });
          }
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
