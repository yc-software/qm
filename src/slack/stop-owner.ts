import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { isTerminal } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { sameScopeTree } from "../sessions/session-syscalls.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Conversation, ScopeId, Session } from "../types.ts";
import { liveTurnOf, type LiveTurn } from "../wake/route-incoming.ts";
import { parseSlackThreadRef } from "./message-gating.ts";

export interface TreeDeps {
  sessions: Pick<SessionStore, "descendantsOf">;
  runs: Pick<RunStore, "inFlightForThreads">;
  runsVisibleTo: (runs: readonly Run[], viewer: string) => Promise<Run[]>;
}

export async function usableTree(deps: TreeDeps, root: Session, viewer?: string) {
  const sessions = await sameScopeTree(deps.sessions, root);
  const runs = await deps.runs.inFlightForThreads(sessions.map((session) => session.threadRef));
  if (viewer && (await deps.runsVisibleTo(runs, viewer)).length !== runs.length) return undefined;
  return { sessions, runs };
}

export async function stopOwner(
  deps: { deliveries: Pick<DeliveryStore, "posted">; sessions: Pick<SessionStore, "get"> },
  tenant: Tenant,
  conversation: Conversation,
  scope: ScopeId,
) {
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

export async function ownerStopCandidates(
  deps: TreeDeps & Parameters<typeof stopOwner>[0],
  tenant: Tenant,
  conversation: Conversation,
  scope: ScopeId,
  viewer: string,
  ambientRef: string | undefined,
): Promise<Array<{ run?: Run; turn: LiveTurn; rootRef: string; viewer: string }>> {
  const owner = await stopOwner(deps, tenant, conversation, scope);
  if (!owner || owner.threadRef === ambientRef) return [];
  const tree = await usableTree(deps, owner, viewer);
  if (!tree?.runs.length) return [];
  const rootRef = owner.threadRef;
  const own = tree.runs.find((run) => run.sessionId === rootRef && !isTerminal(run.status));
  if (own) return [{ run: own, turn: liveTurnOf(own), rootRef, viewer }];
  return [{ rootRef, viewer, turn: { kind: "descendants", actorIds: tree.runs.map((run) => run.request.actor.id) } }];
}
