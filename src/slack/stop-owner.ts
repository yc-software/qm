import type { AppDeps } from "../api/app-types.ts";
import type { AppHelpers } from "../api/app-helpers.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { sessionTreeRuns } from "../sessions/session-syscalls.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Conversation, Session } from "../types.ts";
import { liveTurnOf, routeIncoming, type Incoming } from "../wake/route-incoming.ts";
import { parseSlackThreadRef } from "./message-gating.ts";

export async function stopOwner(
  deps: Pick<AppDeps, "deliveries" | "runs" | "sessions">,
  tenant: Tenant,
  conversation: Conversation,
  incoming: Incoming,
  visible: AppHelpers["runsVisibleTo"],
) {
  const thread = parseSlackThreadRef(conversation.threadRef);
  if (!thread?.root || thread.container !== conversation.channelRef) return;
  const post = await deps.deliveries.posted(tenant, thread.container, thread.root);
  if (post?.destination.type !== "slack" || post.destination.target !== thread.container) return;
  const source = post.provenance;
  if (
    !source?.sourceRunId ||
    !source.sourceSessionId ||
    !source.sourceThreadRef ||
    source.sourceThreadRef === conversation.threadRef ||
    source.sourceScopeId !== conversationScope(conversation, incoming.actorId)
  )
    return;
  const allows = async (session: Session) => {
    if (session.id !== source.sourceSessionId || session.scopeId !== source.sourceScopeId) return false;
    const runs = await sessionTreeRuns(deps.sessions, deps.runs, session);
    if (!runs.length || (await visible(runs, incoming.actorId)).length !== runs.length) return false;
    const paths = runs
      .filter((run) => run.id !== source.sourceRunId)
      .map((run) => ({ parent: run.request.delegatingRunId, seen: new Set([run.id]) }));
    while (true) {
      const pending = paths.filter((p) => p.parent !== source.sourceRunId);
      if (!pending.length) break;
      for (const path of pending) {
        if (!path.parent || path.seen.has(path.parent)) return false;
        path.seen.add(path.parent);
      }
      const ids = pending.map((p) => p.parent!);
      const sources = await deps.runs.requestSources(tenant, ids);
      for (const path of pending) path.parent = sources.get(path.parent!)?.delegatingRunId;
    }
    const root = runs.find((run) => run.sessionId === session.threadRef);
    const actorIds = runs.map((run) => run.request.actor.id);
    const turn = root ? liveTurnOf(root) : { kind: "descendants" as const, actorIds };
    return routeIncoming(incoming, turn, {}).kind === "abort";
  };
  return { threadRef: source.sourceThreadRef, allows };
}
