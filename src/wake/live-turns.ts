import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { isTerminal } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { readSessionTree, sessionTreeRuns } from "../sessions/session-syscalls.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Conversation, ScopeId, Session } from "../types.ts";
import {
  liveTurnOf,
  routeIncoming,
  stopsLiveWork,
  type Incoming,
  type IncomingPrefs,
  type LiveTurn,
} from "./route-incoming.ts";
import { parseSlackThreadRef } from "../slack/message-gating.ts";

interface TreeDeps {
  sessions: Pick<SessionStore, "descendantsOf" | "getByThread" | "get">;
  runs: Pick<RunStore, "inFlightForThreads" | "activeForThread">;
  deliveries: Pick<DeliveryStore, "posted">;
  runsVisibleTo: (runs: readonly Run[], viewer: string) => Promise<Run[]>;
}

export async function usableTree(deps: TreeDeps, root: Session, viewer?: string) {
  const tree = await readSessionTree(deps, root);
  if (viewer && (await deps.runsVisibleTo(tree.runs, viewer)).length !== tree.runs.length) return undefined;
  return tree;
}

async function stopOwner(deps: TreeDeps, tenant: Tenant, conversation: Conversation, scope: ScopeId) {
  const thread = parseSlackThreadRef(conversation.threadRef);
  if (!thread?.root || thread.container !== conversation.channelRef) return;
  const post = await deps.deliveries.posted(tenant, thread.container, thread.root);
  if (post?.destination.type !== "slack" || post.destination.target !== thread.container) return;
  const source = post.provenance;
  if (!source?.sourceSessionId || source.sourceScopeId !== scope || source.sourceThreadRef === conversation.threadRef)
    return;
  const owner = await deps.sessions.get(source.sourceSessionId);
  if (owner?.scopeId === scope && owner.threadRef === source.sourceThreadRef) return owner;
}

async function ownerStopCandidate(
  deps: TreeDeps,
  tenant: Tenant,
  conversation: Conversation,
  scope: ScopeId,
  viewer: string,
  ambientRef: string | undefined,
): Promise<{ run?: Run; turn: LiveTurn; rootRef: string; viewer: string } | "hidden" | undefined> {
  const owner = await stopOwner(deps, tenant, conversation, scope);
  if (!owner || owner.threadRef === ambientRef) return;
  const tree = await usableTree(deps, owner, viewer);
  if (!tree) return "hidden";
  if (!tree.runs.length) return;
  const rootRef = owner.threadRef;
  const own = tree.runs.find((run) => run.sessionId === rootRef && !isTerminal(run.status));
  if (own) return { run: own, turn: liveTurnOf(own), rootRef, viewer };
  return { rootRef, viewer, turn: { kind: "descendants", actorIds: tree.runs.map((run) => run.request.actor.id) } };
}

export async function liveRoutesFor(
  deps: TreeDeps,
  conversation: Conversation,
  incoming: Incoming,
  prefs: IncomingPrefs,
  ambientRef: string | undefined,
  slackTenant: Tenant | undefined,
  redeliveryKey: string | undefined,
) {
  const { threadRef } = conversation;
  const live: Array<{ run?: Run; turn: LiveTurn; rootRef?: string; viewer?: string }> = [];
  const own = await deps.runs.activeForThread(threadRef);
  if (own && !isTerminal(own.status)) live.push({ run: own, turn: liveTurnOf(own) });
  if (ambientRef && (await deps.sessions.getByThread(ambientRef))) {
    const worker = await deps.runs.activeForThread(ambientRef);
    if (worker && !isTerminal(worker.status)) live.push({ run: worker, turn: liveTurnOf(worker, true) });
  }
  if (stopsLiveWork(incoming, true)) {
    if (!live.length) {
      const root = await deps.sessions.getByThread(threadRef);
      const descendants = root ? await sessionTreeRuns(deps.sessions, deps.runs, root) : [];
      if (descendants.length)
        live.push({ turn: { kind: "descendants", actorIds: descendants.map((run) => run.request.actor.id) } });
    }
    if (slackTenant) {
      const owner = await ownerStopCandidate(
        deps,
        slackTenant,
        conversation,
        conversationScope(conversation, incoming.actorId),
        incoming.actorId,
        ambientRef,
      );
      if (owner === "hidden") {
        console.info("[stop] skipped post owner: not all runs visible to requester");
        if (!live.length) return;
      } else if (owner) live.push(owner);
    }
  }
  if (redeliveryKey && live.some(({ run }) => run?.dedupKey === redeliveryKey)) return;
  return live
    .map((candidate) => ({ ...candidate, route: routeIncoming(incoming, candidate.turn, prefs) }))
    .filter(({ viewer, route }) => !viewer || route.kind === "abort");
}
