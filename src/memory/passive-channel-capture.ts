import type { ModelUtilities } from "../agent/agent.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import { foldPrincipalId } from "../directory/person.ts";
import { withModelRequestContext } from "../model/request-context.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { resolveMentions } from "../slack/mrkdwn.ts";
import type { CachedMessage, MemoryClaimTarget, PassiveMemoryBatch, SurfaceCache } from "../surface-cache/types.ts";
import { GENERIC_CHAT, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { scopeActor, scopeId, type ScopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";
import type { MemoryService } from "./memory-service.ts";
import { extractChannelMessages, formatChannelMessages } from "./strategies/per-turn.ts";
import type { MemoryChannelMessage } from "./strategy.ts";

const DEFAULT_BATCH_LIMIT = 50;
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
    "claimPassiveMemoryTenants" | "readPendingPassiveMemoryBatches" | "markMemoryClaimed"
  >;
  directory: Pick<DirectoryStore, "list">;
  leaderLease: LeaderLease;
  quietMs: number;
  batchLimit?: number;
  onError?: (error: unknown, scopeId?: ScopeId) => void;
  now?: () => number;
}

type RoomEligibility = { status: "eligible"; scope: ScopeId } | { status: "ineligible" } | { status: "defer" };

function claimTargetsOf(batch: PassiveMemoryBatch): MemoryClaimTarget[] {
  return batch.messages.map((message) => ({
    surface: batch.surface,
    account: batch.account,
    container: batch.container,
    ts: message.ts,
    ...(message.editedAt !== undefined ? { editedAt: message.editedAt } : {}),
  }));
}

function roomEligibility(batch: PassiveMemoryBatch): RoomEligibility {
  if (batch.kind === "dm") return { status: "ineligible" };
  if (batch.surface === "slack") {
    if (batch.rosterCoversAudience === true && batch.slackRoomKind) {
      return { status: "eligible", scope: scopeId(batch.slackRoomKind, batch.container) };
    }
    if (batch.rosterCoversAudience === false) return { status: "ineligible" };
    return { status: "defer" };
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
  const batchLimit = Math.max(1, deps.batchLimit ?? DEFAULT_BATCH_LIMIT);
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
  ): Promise<boolean> {
    const { messages } = batch;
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
        ts: message.ts,
      });
    }

    if (extractable.length) {
      const extracted = await withModelRequestContext({ scopeId: scope }, () =>
        extractChannelMessages(deps.agent, scope, extractable),
      );
      if (signal.aborted) return false;
      if (extracted.length) {
        const maxEdit = messages.reduce((max, m) => Math.max(max, m.editedAt ?? 0), 0);
        const idempotencyKey = `passive:${batch.surface}:${batch.account}:${batch.container}:${messages[0]!.ts}:${messages[messages.length - 1]!.ts}:${maxEdit}`;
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
          },
        );
      }
    }

    if (signal.aborted) return false;
    const claimed = await deps.surfaceCache.markMemoryClaimed(tenant, claimTargetsOf(batch));
    return claimed.length > 0 && messages.length === batchLimit;
  }

  async function sweepTenant(tenant: Tenant, signal: AbortSignal): Promise<void> {
    let lookup: ReturnType<typeof buildMemberLookup> | undefined;
    while (!signal.aborted) {
      const batches = await deps.surfaceCache.readPendingPassiveMemoryBatches(tenant, { batchLimit });
      if (!batches.length || signal.aborted) return;
      const ineligibleTargets: MemoryClaimTarget[] = [];
      let moreIneligible = false;
      const ready: Array<{ batch: PassiveMemoryBatch; scope: ScopeId }> = [];

      for (const batch of batches) {
        const eligibility = roomEligibility(batch);
        if (eligibility.status === "defer") continue;
        if (eligibility.status === "ineligible") {
          ineligibleTargets.push(...claimTargetsOf(batch));
          if (batch.messages.length === batchLimit) moreIneligible = true;
          continue;
        }
        const latestAt = batch.messages.reduce((max, m) => Math.max(max, m.editedAt ?? m.createdAt), 0);
        if (batch.messages.length < batchLimit && deps.quietMs > 0 && clock() - latestAt < deps.quietMs) continue;
        ready.push({ batch, scope: eligibility.scope });
      }

      let hasMore = false;
      if (ineligibleTargets.length) {
        const claimed = await deps.surfaceCache.markMemoryClaimed(tenant, ineligibleTargets);
        if (moreIneligible && claimed.length > 0) hasMore = true;
      }

      if (ready.length && !signal.aborted) {
        lookup ??= buildMemberLookup(await deps.directory.list());
        for (const { batch, scope } of ready) {
          if (signal.aborted) return;
          try {
            if (await processBatch(tenant, batch, scope, lookup, signal)) hasMore = true;
          } catch (error) {
            if (signal.aborted) return;
            onError(error, scope);
          }
        }
      }

      if (!hasMore) return;
    }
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
        for (const { tenantId } of [...claimed.slice(start), ...claimed.slice(0, start)]) {
          if (controller.signal.aborted) return;
          await inTenant(tenantId, (tenant) => sweepTenant(tenant, controller.signal)).catch((error) => {
            if (!controller.signal.aborted) onError(error);
          });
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
