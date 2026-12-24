import { marked } from "marked";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { isDeepStrictEqual } from "node:util";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { brokerChatRun, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { isPullKey } from "./pull-watch.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { delegatedAuthorization } from "../sessions/session-syscalls.ts";
import type { chatBefore } from "./merge-chat.ts";

export function pullRef(target: Pick<MergeTarget, "owner" | "repo" | "number">) {
  return `${target.owner}/${target.repo}#${target.number}`;
}

export function requestedPulls(requests: unknown) {
  if (!Array.isArray(requests) || !requests.every((pr) => typeof pr === "string")) return undefined;
  return new Set(requests.map((pr) => pr.toLowerCase()));
}

export const reassessAfterHours = 24;

export async function reassessScope(
  original: Record<string, unknown>,
  age: number,
  resolve: () => Promise<Record<string, unknown>>,
) {
  if (original.consent !== true || age < reassessAfterHours || original.age === age) return original;
  const fresh = await resolve();
  if (fresh.consent !== true) return fresh;
  return fresh.source === original.source &&
    isDeepStrictEqual(requestedPulls(original.requests), requestedPulls(fresh.requests))
    ? { ...original, age }
    : { consent: "ask", reason: "the requested PR set is no longer clear" };
}

function contextKey(runId: string, target: MergeTarget) {
  return `chat-pr-context:${runId}:${pullRef(target).toLowerCase()}`;
}

export async function recordMergeContext(
  tenant: Tenant,
  questions: MergeQuestionStore,
  deps: Parameters<typeof brokerChatRun>[0],
  claims: CapabilityClaims,
  context: ReviewedTarget | (() => Promise<ReviewedTarget | undefined>),
) {
  const { chatReplyRunId, actorId } = claims;
  if (!claims.autoPilot || !chatReplyRunId) return;
  const source = async () => {
    const live = await liveBrokerRun(deps.runs, claims);
    if (!live || live.request.approval) return;
    const direct = await brokerChatRun(deps, live, chatReplyRunId);
    if (direct) return direct;
    const parent = await delegatedAuthorization(live.request, deps);
    if (parent?.chatReplyRunId !== chatReplyRunId || parent.readOnly) return;
    const original = await originalChatReply(deps.runs, live, chatReplyRunId);
    if (original?.sessionId === live.sessionId) return original;
  };
  const original = await source();
  if (!original) return;
  const target = typeof context === "function" ? await context() : context;
  if (!target || (typeof context === "function" && (await source())?.sessionId !== original.sessionId)) return;
  const { id: runId, sessionId: threadRef } = original;
  const key = contextKey(runId, target);
  if (!(await questions.record(tenant, { key, actorId, threadRef, ...target })))
    swallow("auto-pilot: conflicting PR context", key);
}

type Exchange = Extract<Awaited<ReturnType<typeof chatBefore>>, { posts: unknown }>;

export const questionKey = (id: string) => `chat-pr-question:${id}`;

export const sameRange = (a: ReviewedTarget, b: ReviewedTarget) => a.sha === b.sha && a.from === b.from;

function lookup<T>(rows: T[], key: (row: T) => string) {
  const byId = new Map(rows.map((row) => [key(row), row]));
  return async (id: string) => byId.get(id) ?? null;
}

export async function visibleEvidence(
  tenant: Tenant,
  deps: {
    runs: Pick<RunStore, "delegationRuns">;
    sessions: Pick<SessionStore, "getMany">;
    questions: MergeQuestionStore;
  },
  chat: Exchange,
  replied: Run,
) {
  const party = { actorId: replied.request.actor.id, threadRef: replied.sessionId };
  const visible = new Set(chat.posts.flatMap((m) => (m.turnId ? [m.turnId] : [])));
  const chain = await deps.runs.delegationRuns(tenant, [...visible]);
  const sessions = await deps.sessions.getMany({
    ids: [...new Set(chain.flatMap(({ request }) => (request.sessionSenderId ? [request.sessionSenderId] : [])))],
    threadRefs: [...new Set(chain.map(({ request }) => request.conversation.threadRef))],
  });
  const prior = {
    runs: { get: lookup(chain, (run) => run.id) },
    sessions: { get: lookup(sessions, (s) => s.id), getByThread: lookup(sessions, (s) => s.threadRef) },
  };
  const origins = new Map<string, string>();
  for (const { id, sessionId, request } of chain) {
    if (!visible.has(id) || sessionId !== party.threadRef || request.actor.id !== party.actorId) continue;
    const parent = await delegatedAuthorization(request, prior);
    if (parent?.chatReplyRunId && !parent.readOnly) origins.set(id, parent.chatReplyRunId);
  }
  const posts = chat.posts.flatMap(({ text, turnId, createdAt }) => {
    if (!turnId || !(createdAt <= replied.createdAt)) return [];
    const origin = origins.get(turnId);
    const links = linkedPulls(text);
    return (origin ? [turnId, origin] : [turnId]).map((id) => ({ id, links, createdAt }));
  });
  const proposals = await deps.questions.bindings(
    tenant,
    new Map(posts.map((m) => [questionKey(m.id), m.createdAt])),
    party,
  );
  if (typeof proposals === "string") return proposals;
  const visiblePulls = new Set(posts.flatMap((post) => [...post.links]));
  return { proposals, posts, visiblePulls };
}

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  chat: Exchange,
  posts: { id: string; links: ReadonlySet<string>; createdAt: number }[],
  resumeAt: number | undefined,
  replied: Run,
  target: ReviewedTarget,
) {
  const files = chat.reply.body.attachments;
  if (
    replied.request.origin.kind !== "human" ||
    replied.request.attachments?.length ||
    (files != null && (!Array.isArray(files) || files.length))
  )
    return "no uninterrupted personal merge request";
  const at = new Map(
    posts.filter((m) => m.links.has(pullRef(target).toLowerCase())).map((m) => [contextKey(m.id, target), m.createdAt]),
  );
  if (!at.size) return "no visible status for this PR";
  const statuses = await questions.bindings(tenant, at, {
    ...target,
    actorId: replied.request.actor.id,
    threadRef: replied.sessionId,
  });
  if (typeof statuses === "string") return statuses;
  const [recorded] = statuses;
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
