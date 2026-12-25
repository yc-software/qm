import type { CapabilityClaims } from "../auth/capability-token.ts";
import { answersPersonInChat } from "../core/turn-origin.ts";
import { CONFIG_DEFAULTS } from "../config.ts";
import { withAbort } from "../util/async.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { delegatedAuthorization, type DelegationMemo, isSubagentThreadRef } from "../sessions/session-syscalls.ts";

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
  delegationMemo?: DelegationMemo;
  deadline?: number;
  signal?: AbortSignal;
  runs: Pick<RunStore, "get">;
  sessions: Pick<SessionStore, "get" | "getByThread">;
};

export async function delegatedChatRun(deps: BrokerChatDeps, live: Run, replyId?: string) {
  if (!isSubagentThreadRef(live.sessionId)) return;
  return delegationReply(deps, live, replyId);
}

async function delegationReply(deps: BrokerChatDeps, live: Run, replyId?: string) {
  if (live.request.approval) return null;
  const delegation = await delegatedAuthorization(live.request, deps, deps.deadline, deps.signal, deps.delegationMemo);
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

type DelegationStores = {
  runs: Pick<RunStore, "delegationRuns">;
  sessions: Pick<SessionStore, "getMany">;
};

function lookup<T>(rows: T[], key: (row: T) => string) {
  const byId = new Map(rows.map((row) => [key(row), row]));
  return async (id: string) => byId.get(id) ?? null;
}

export async function delegationBatch(
  tenant: Tenant,
  deps: DelegationStores,
  ids: string[],
  expires = Infinity,
  disconnect?: AbortSignal,
) {
  const started = Date.now();
  const deadline = Math.min(expires, started + CONFIG_DEFAULTS.leaseTtlMs);
  if (!Number.isSafeInteger(deadline) || deadline <= started) throw new Error("delegation evidence deadline elapsed");
  const timeout = AbortSignal.timeout(deadline - started);
  const signal = disconnect ? AbortSignal.any([disconnect, timeout]) : timeout;
  const chain = await deps.runs.delegationRuns(tenant, ids, deadline, signal);
  const sessions = await withAbort(
    () =>
      deps.sessions.getMany(
        {
          ids: [...new Set(chain.flatMap(({ request }) => (request.sessionSenderId ? [request.sessionSenderId] : [])))],
          threadRefs: [...new Set(chain.map(({ request }) => request.conversation.threadRef))],
        },
        tenant,
      ),
    signal,
  );
  const prior: BrokerChatDeps = {
    delegationMemo: new WeakMap(),
    deadline,
    signal,
    runs: { get: lookup(chain, (run) => run.id) },
    sessions: { get: lookup(sessions, (s) => s.id), getByThread: lookup(sessions, (s) => s.threadRef) },
  };
  return {
    chain,
    evidence: (run: Run, replyId?: string) =>
      run.request.conversation.threadRef === run.sessionId ? delegationReply(prior, run, replyId) : undefined,
    submission: (run: Run, replyId: string) =>
      run.request.conversation.threadRef === run.sessionId ? brokerChatRun(prior, run, replyId) : undefined,
  };
}
