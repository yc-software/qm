import type { CapabilityClaims } from "../auth/capability-token.ts";
import { answersPersonInChat } from "../core/turn-origin.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { delegatedAuthorization, isSubagentThreadRef } from "../sessions/session-syscalls.ts";

type RunClaims = Pick<CapabilityClaims, "actorId" | "runId" | "runLeaseToken" | "threadRef">;

export async function brokerRun(runs: Pick<RunStore, "get">, claims: RunClaims) {
  const run = claims.runId ? await runs.get(claims.runId) : undefined;
  return run?.request.actor.id === claims.actorId && run.sessionId === claims.threadRef ? run : undefined;
}

export async function liveBrokerRun(runs: Pick<RunStore, "get">, claims: RunClaims) {
  const run = await brokerRun(runs, claims);
  return run?.status === "running" &&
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

async function watchChatRun(deps: BrokerChatDeps, live: Run, replyId: string) {
  if (live.id === replyId) return brokerChatRun(deps, live, replyId);
  if (live.request.conversation.threadRef !== live.sessionId) return;
  return delegationReply(deps, live, replyId);
}

export async function openingChatRun(deps: BrokerChatDeps, live: Run, replyId: string) {
  const { approval } = live.request;
  if (!approval) return watchChatRun(deps, live, replyId);
  const answered = await originalChatReply(deps.runs, live, replyId);
  return approval.approved && answered?.sessionId === live.sessionId ? answered : undefined;
}

export async function delegatedChatRun(deps: BrokerChatDeps, live: Run, replyId?: string) {
  if (!isSubagentThreadRef(live.sessionId)) return;
  return delegationReply(deps, live, replyId);
}

async function delegationReply(deps: BrokerChatDeps, live: Run, replyId?: string) {
  if (live.request.approval) return null;
  const delegation = await delegatedAuthorization(live.request, deps);
  if (delegation && !delegation.readOnly && !delegation.chatReplyRunId && !replyId) return null;
  if (
    !delegation?.chatReplyRunId ||
    delegation.readOnly ||
    (replyId !== undefined && delegation.chatReplyRunId !== replyId)
  )
    return;
  const child = isSubagentThreadRef(live.sessionId);
  if (!child && !delegation.fromChild) return;
  const original = await originalChatReply(deps.runs, live, delegation.chatReplyRunId);
  if (child || original?.sessionId === live.sessionId) return original;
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

async function askingRuns(tenant: Tenant, runs: Pick<RunStore, "lineage">, live: Run) {
  const lineage = Map.groupBy(await runs.lineage(tenant, live.id), ({ child }) => child);
  const asking = new Map<string, Run>();
  const seen = new Set([live.id]);
  for (const id of seen)
    for (const { run } of lineage.get(id) ?? []) {
      seen.add(run.id);
      if (answersPersonInChat(run.request, run.request.conversation.kind)) asking.set(run.id, run);
    }
  asking.delete(live.id);
  return [...asking.values()];
}

export async function requestingRun(
  tenant: Tenant,
  deps: BrokerChatDeps & { runs: Pick<RunStore, "lineage"> },
  live: Run,
  replyId?: string,
) {
  const asking = await askingRuns(tenant, deps.runs, live);
  if (replyId) {
    const answered = await openingChatRun(deps, live, replyId);
    return answered && asking.some(({ sessionId }) => sessionId !== answered.sessionId) ? "ambiguous" : answered;
  }
  const asked = asking.sort((a, b) => b.createdAt - a.createdAt);
  const [run] = asked;
  if (!run) return;
  if (!asked.every((other) => other.sessionId === run.sessionId && other.request.actor.id === run.request.actor.id))
    return "ambiguous";
  if (run.request.actor.id === live.request.actor.id || run.sessionId === live.sessionId) return run;
}
