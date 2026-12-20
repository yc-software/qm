import type { CapabilityClaims } from "../auth/capability-token.ts";
import { answersPersonInChat } from "../core/turn-origin.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { delegatedAuthorization, isSubagentThreadRef } from "../sessions/session-syscalls.ts";

export async function liveBrokerRun(
  runs: Pick<RunStore, "get">,
  claims: Pick<CapabilityClaims, "actorId" | "runId" | "runLeaseToken" | "threadRef">,
) {
  const run = claims.runId ? await runs.get(claims.runId) : undefined;
  return run &&
    run.request.actor.id === claims.actorId &&
    run.sessionId === claims.threadRef &&
    run.status === "running" &&
    run.leaseToken &&
    run.leaseToken === claims.runLeaseToken &&
    (run.leaseExpiresAt ?? 0) > Date.now()
    ? run
    : undefined;
}

type BrokerChatDeps = {
  runs: Pick<RunStore, "get">;
  sessions: Pick<SessionStore, "get" | "getByThread">;
};

export async function delegatedChatRun(deps: BrokerChatDeps, live: Run, replyId?: string) {
  if (!isSubagentThreadRef(live.sessionId)) return;
  if (live.request.approval) return null;
  const delegation = await delegatedAuthorization(live.request, deps);
  if (delegation && !delegation.readOnly && !delegation.chatReplyRunId && !replyId) return null;
  if (
    !delegation?.chatReplyRunId ||
    delegation.readOnly ||
    (replyId !== undefined && delegation.chatReplyRunId !== replyId)
  )
    return;
  return originalChatReply(deps.runs, live, delegation.chatReplyRunId);
}

export async function brokerChatRun(deps: BrokerChatDeps, live: Run, replyId: string) {
  if (live.request.approval) return;
  if (live.id === replyId) return originalChatReply(deps.runs, live, replyId);
  return delegatedChatRun(deps, live, replyId);
}

export async function originalChatReply(runs: Pick<RunStore, "get">, live: Run, replyId: string) {
  const run = live.id === replyId ? live : await runs.get(replyId);
  if (
    run?.id === replyId &&
    run.request.actor.id === live.request.actor.id &&
    answersPersonInChat(run.request, run.request.conversation.kind)
  )
    return run;
}
