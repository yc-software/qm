import { marked } from "marked";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Run } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { delegationBatch, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { chatBefore } from "./merge-chat.ts";
import { pullRef, sameRange, type ReviewedTarget } from "./merge-gate.ts";
import { mergeIntent } from "./merge-intent.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { isPullKey } from "./pull-watch.ts";
import type { MergeReviewers } from "./service.ts";

type Exchange = Extract<Awaited<ReturnType<typeof chatBefore>>, { posts: unknown }>;
type ExchangeStores = Parameters<typeof delegationBatch>[1] & { sessions: Parameters<typeof chatBefore>[0] };

export const questionKey = (id: string) => `chat-pr-question:${id}`;

function contextKey(runId: string, ref: string) {
  return `chat-pr-context:${runId}:${ref.toLowerCase()}`;
}

export async function readExchange(
  tenant: Tenant,
  deps: ExchangeStores,
  questions: MergeQuestionStore,
  ask: MergeReviewers,
  replied: Run,
  sinceSeq: number | undefined,
  deadline: number,
) {
  const budget = await ask.historyBudget();
  if (!budget)
    return {
      ok: false,
      clarify: false,
      why: "no verification history budget is available for the policy model",
    } as const;
  const chat = await chatBefore(deps.sessions, replied, { sinceSeq, budget, deadline });
  if (chat.why) return { ok: false, why: chat.why, clarify: "clarify" in chat } as const;
  const evidence = await visibleEvidence(
    tenant,
    { runs: deps.runs, sessions: deps.sessions, questions },
    chat,
    replied,
  );
  if (typeof evidence === "string") return { ok: false, clarify: false, why: evidence } as const;
  return {
    ok: true,
    chat,
    evidence,
    intent: mergeIntent(tenant, questions, ask.policy, replied, chat, evidence),
  } as const;
}

export interface PreparedExchange {
  replied: Run;
  opening: number;
  exchange: Extract<Awaited<ReturnType<typeof readExchange>>, { ok: true }>;
}

export async function recordMergeContext(
  tenant: Tenant,
  questions: MergeQuestionStore,
  deps: ExchangeStores & { runs: Parameters<typeof liveBrokerRun>[0]; autoPilotAsk?: MergeReviewers },
  claims: CapabilityClaims,
  context: ReviewedTarget | (() => Promise<ReviewedTarget | undefined>),
) {
  const { chatReplyRunId, actorId } = claims;
  if (!claims.autoPilot || !chatReplyRunId) return;
  const source = async () => {
    const live = await liveBrokerRun(deps.runs, claims);
    if (!live || live.request.approval) return;
    if (live.id === chatReplyRunId) return originalChatReply(deps.runs, live, chatReplyRunId);
    return (await delegationBatch(tenant, deps, [live.id])).evidence(live, chatReplyRunId);
  };
  const original = await source();
  if (!original) return;
  const target = typeof context === "function" ? await context() : context;
  if (!target) return;
  const prior = await questions.exchangeStart(tenant, original, true);
  const start: Pick<Run, "id" | "turnUserSeq"> & { opening?: number } = {
    id: original.id,
    turnUserSeq: original.turnUserSeq,
  };
  let prepared: PreparedExchange | undefined;
  if (prior && prior.turnId !== original.id) {
    if (!deps.autoPilotAsk) return swallow("auto-pilot: cannot link PR reports", "no policy reviewer");
    const previous = await readExchange(tenant, deps, questions, deps.autoPilotAsk, original, prior.seq, claims.exp);
    if (!previous.ok) {
      if (!previous.clarify) return swallow("auto-pilot: cannot link PR reports", previous.why);
    } else {
      const intent = await previous.intent
        .resolve()
        .catch((error: unknown) => swallow("auto-pilot: cannot link PR reports", error));
      if (!intent) return;
      if (intent.source !== "independent") {
        start.opening = prior.opening;
        if (prior.seq === prior.opening) prepared = { replied: original, opening: prior.opening, exchange: previous };
      }
    }
  }
  if ((await source())?.sessionId !== original.sessionId) return;
  const key = contextKey(original.id, pullRef(target));
  if (!(await questions.record(tenant, { key, actorId, threadRef: original.sessionId, ...target }, false, start)))
    return swallow("auto-pilot: conflicting PR context", key);
  return prepared;
}

async function visibleEvidence(
  tenant: Tenant,
  deps: Parameters<typeof delegationBatch>[1] & { questions: MergeQuestionStore },
  chat: Exchange,
  replied: Run,
) {
  const party = { actorId: replied.request.actor.id, threadRef: replied.sessionId };
  const visible = new Set(chat.posts.flatMap((m) => (m.turnId ? [m.turnId] : [])));
  const { chain, evidence } = await delegationBatch(tenant, deps, [...visible]);
  const origins = new Map<string, string>();
  for (const run of chain) {
    if (!visible.has(run.id) || run.sessionId !== party.threadRef || run.request.actor.id !== party.actorId) continue;
    const parent = await evidence(run);
    if (parent) origins.set(run.id, parent.id);
  }
  const posts = chat.posts.flatMap(({ text, turnId, createdAt }) => {
    if (!turnId || !(createdAt <= replied.createdAt)) return [];
    const origin = origins.get(turnId);
    const links = linkedPulls(text);
    return (origin ? [turnId, origin] : [turnId]).map((id) => ({ id, links, createdAt }));
  });
  const at = new Map<string, number>();
  const subjects = new Map<string, string>();
  for (const { id, links, createdAt } of posts) {
    at.set(questionKey(id), createdAt);
    for (const ref of links) {
      const key = contextKey(id, ref);
      subjects.set(key, ref);
      at.set(key, createdAt);
    }
  }
  const all = await deps.questions.bindings(tenant, at, party);
  if (typeof all === "string") return all;
  const proposals = all.filter((q) => !subjects.has(q.key));
  const statuses = all.filter((q) => subjects.has(q.key));
  if (statuses.some((s) => subjects.get(s.key) !== pullRef(s).toLowerCase()))
    return "the registered status belongs to a different PR";
  const ranges = new Map(all.map((q) => [pullRef(q).toLowerCase(), `${q.from}..${q.sha}`]));
  return { proposals, statuses, ranges };
}

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  statuses: Exclude<Awaited<ReturnType<MergeQuestionStore["bindings"]>>, string>,
  resumeAt: number | undefined,
  replied: Run,
  target: ReviewedTarget,
) {
  const recorded = statuses.at(-1);
  if (!recorded) return "no verified status for this person, conversation and PR";
  if (statuses.some((s) => !sameRange(s, recorded))) return "conflicting reviewed revisions in the status report";
  const { at: _at, ...binding } = recorded;
  const request = { ...binding, key: `chat-pr-request:${replied.id}:${pullRef(target).toLowerCase()}` };
  if (resumeAt !== undefined) {
    const receipt = await questions.matches(tenant, request, resumeAt);
    if (!receipt || typeof receipt === "string")
      return receipt ?? "the original turn did not record a request for this PR";
    if (!sameRange(receipt, recorded)) return "the verified PR changed since the request";
  }
  return { recorded, save: async () => resumeAt !== undefined || questions.record(tenant, request) };
}

function linkedPulls(text: string) {
  const links = new Set<string>();
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin !== "https://github.com") return;
    const [, owner, repo, resource, number, extra] = url.pathname.toLowerCase().split("/");
    if (resource !== "pull" || !number || extra !== undefined) return;
    const ref = `${owner}/${repo}#${number}`;
    if (isPullKey(`github.com/${ref}`)) links.add(ref);
  });
  return links;
}
