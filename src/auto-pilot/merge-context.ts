import DataLoader from "dataloader";
import { marked } from "marked";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { isDeepStrictEqual } from "node:util";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { brokerChatRun, liveBrokerRun } from "./broker-chat-run.ts";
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
    return live && (await brokerChatRun(deps, live, chatReplyRunId));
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

function batched<T>(fetch: (keys: readonly string[]) => Promise<T[]>, key: (row: T) => string) {
  const loader = new DataLoader<string, T | null>(async (keys) => {
    const rows = new Map((await fetch(keys)).map((row) => [key(row), row]));
    return keys.map((id) => rows.get(id) ?? null);
  });
  return (id: string) => loader.load(id);
}

export async function visibleEvidence(
  tenant: Tenant,
  deps: {
    runs: Pick<RunStore, "getMany" | "requestSources">;
    sessions: Pick<SessionStore, "getMany">;
    questions: MergeQuestionStore;
  },
  chat: Exchange,
  replied: Run,
) {
  const party = { actorId: replied.request.actor.id, threadRef: replied.sessionId };
  const sources = await deps.runs.requestSources(
    tenant,
    chat.posts.flatMap((m) => (m.turnId ? [m.turnId] : [])),
  );
  const prior = {
    runs: {
      get: batched(
        (ids) => deps.runs.getMany(tenant, ids),
        (r) => r.id,
      ),
    },
    sessions: {
      get: batched(
        (ids) => deps.sessions.getMany({ ids, threadRefs: [] }),
        (s) => s.id,
      ),
      getByThread: batched(
        (threadRefs) => deps.sessions.getMany({ ids: [], threadRefs }),
        (s) => s.threadRef,
      ),
    },
  };
  const origins = new Map<string, string>();
  await Promise.all(
    [...sources].map(async ([id, source]) => {
      if (!source.delegatingRunId || source.actorId !== party.actorId) return;
      const handback = await prior.runs.get(id);
      if (handback?.sessionId !== party.threadRef || handback.request.actor.id !== party.actorId) return;
      const parent = await delegatedAuthorization(handback.request, prior);
      if (parent?.chatReplyRunId && !parent.readOnly) origins.set(id, parent.chatReplyRunId);
    }),
  );
  const posts = chat.posts.flatMap(({ text, turnId, createdAt }) => {
    if (!turnId || !(createdAt <= replied.createdAt)) return [];
    const origin = origins.get(turnId);
    return (origin ? [turnId, origin] : [turnId]).map((id) => ({ id, text, createdAt }));
  });
  const proposals = await deps.questions.bindings(
    tenant,
    new Map(posts.map((m) => [questionKey(m.id), m.createdAt])),
    party,
  );
  if (typeof proposals === "string") return proposals;
  return { proposals, posts };
}

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  chat: Exchange,
  posts: { id: string; text: string; createdAt: number }[],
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
    posts.filter((m) => citesPull(m.text, target)).map((m) => [contextKey(m.id, target), m.createdAt]),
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
  if (statuses.some((s) => s.sha !== recorded.sha || s.from !== recorded.from))
    return "conflicting reviewed revisions in the status report";
  const { at: _at, ...binding } = recorded;
  const request = { ...binding, key: `chat-pr-request:${replied.id}:${pullRef(target).toLowerCase()}` };
  if (resumeAt !== undefined) {
    const receipt = await questions.matches(tenant, request, resumeAt);
    if (!receipt || typeof receipt === "string")
      return receipt ?? "the original turn did not record a request for this PR";
    if (receipt.sha !== recorded.sha || receipt.from !== recorded.from)
      return "the verified PR changed since the request";
  }
  return { recorded, save: async () => resumeAt !== undefined || questions.record(tenant, request) };
}

function citesPull(text: string, target: MergeTarget) {
  const path = `/${target.owner}/${target.repo}/pull/${target.number}`.toLowerCase();
  let cited = false;
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin === "https://github.com" && url.pathname.toLowerCase() === path) cited = true;
  });
  return cited;
}
