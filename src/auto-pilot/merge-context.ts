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
type Bound = Exclude<Awaited<ReturnType<MergeQuestionStore["bindings"]>>, string>;
type ExchangeStores = Parameters<typeof delegationBatch>[1];

export const questionKey = (id: string) => `chat-pr-question:${id}`;

function contextKey(runId: string, ref: string) {
  return `chat-pr-context:${runId}:${ref.toLowerCase()}`;
}

export async function recordMergeContext(
  tenant: Tenant,
  questions: MergeQuestionStore,
  deps: ExchangeStores & { runs: Parameters<typeof liveBrokerRun>[0] },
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
  if (!target || (typeof context === "function" && (await source())?.sessionId !== original.sessionId)) return;
  const key = contextKey(original.id, pullRef(target));
  if (!(await questions.record(tenant, { key, actorId, threadRef: original.sessionId, ...target })))
    swallow("auto-pilot: conflicting PR context", key);
}

export async function readExchange(
  tenant: Tenant,
  deps: ExchangeStores & { sessions: Parameters<typeof chatBefore>[0] },
  questions: MergeQuestionStore,
  ask: MergeReviewers,
  replied: Run,
  deadline: number,
) {
  const budget = await ask.historyBudget();
  if (!budget)
    return {
      ok: false,
      clarify: false,
      why: "no verification history budget is available for the policy model",
    } as const;
  const chat = await chatBefore(deps.sessions, replied, { budget, deadline });
  if (chat.why) return { ok: false, why: chat.why, clarify: "clarify" in chat } as const;
  const evidence = await visibleEvidence(tenant, deps, questions, chat, replied);
  if (typeof evidence === "string") return { ok: false, clarify: false, why: evidence } as const;
  return {
    ok: true,
    chat,
    evidence,
    intent: mergeIntent(tenant, questions, ask.policy, replied, chat, evidence),
  } as const;
}

async function visibleEvidence(
  tenant: Tenant,
  deps: ExchangeStores,
  questions: MergeQuestionStore,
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
  const at = new Map<string, number>();
  const reports = new Map<string, number>();
  const subjects = new Map<string, string>();
  for (const { text, turnId, createdAt, report } of chat.posts) {
    if (!turnId || !(createdAt <= replied.createdAt)) continue;
    const origin = origins.get(turnId);
    const links = linkedPulls(text);
    for (const id of origin ? [turnId, origin] : [turnId]) {
      at.set(questionKey(id), createdAt);
      reports.set(questionKey(id), report);
      for (const ref of links) {
        const key = contextKey(id, ref);
        subjects.set(key, ref);
        at.set(key, createdAt);
        reports.set(key, report);
      }
    }
  }
  const all = await questions.bindings(tenant, at, party);
  if (typeof all === "string") return all;
  const latest = new Map<string, number>();
  for (const record of all) {
    const ref = subjects.get(record.key);
    if (ref !== undefined && ref !== pullRef(record).toLowerCase())
      return "the registered status belongs to a different PR";
    const key = ref ?? "proposal";
    latest.set(key, Math.max(latest.get(key) ?? 0, reports.get(record.key)!));
  }
  const active = all.filter(
    (q) => q.disclosure || reports.get(q.key) === latest.get(subjects.get(q.key) ?? "proposal"),
  );
  const proposals = active.filter((q) => !subjects.has(q.key));
  const statuses = active.filter((q) => subjects.has(q.key));
  const ranges = new Map(active.map((q) => [pullRef(q).toLowerCase(), `${q.from}..${q.sha}`]));
  return { proposals, statuses, ranges };
}

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  statuses: Bound,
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
