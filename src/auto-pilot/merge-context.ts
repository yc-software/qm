import { marked } from "marked";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { isDeepStrictEqual } from "node:util";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { isPullKey } from "./pull-watch.ts";
import { brokerChatRun, liveBrokerRun } from "./broker-chat-run.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { chatBefore, hasFiles, ownWordsBefore, type ChatSignals } from "./merge-chat.ts";
import type { Item } from "../sessions/items.ts";

export function pullRef(target: Pick<MergeTarget, "owner" | "repo" | "number">) {
  return `${target.owner}/${target.repo}#${target.number}`;
}

export const pullIdentity = (target: Pick<MergeTarget, "owner" | "repo" | "number">) => pullRef(target).toLowerCase();

export function requestedPulls(requests: unknown) {
  if (!Array.isArray(requests) || !requests.every((pr) => typeof pr === "string" && isPullKey(`github.com/${pr}`)))
    return undefined;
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
  if (original.exactRevision !== fresh.exactRevision)
    return { consent: "ask", reason: "the revision limit on the approval changed" };
  return isDeepStrictEqual(requestedPulls(original.requests), requestedPulls(fresh.requests))
    ? { ...original, age }
    : { consent: "ask", reason: "the requested PR set is no longer clear" };
}

function contextKey(runId: string, target: MergeTarget) {
  return `chat-pr-context:${runId}:${pullIdentity(target)}`;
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

const sameCase = (target: ReviewedTarget) => ({
  ...target,
  owner: target.owner.toLowerCase(),
  repo: target.repo.toLowerCase(),
});
const openedKey = (threadRef: string, target: MergeTarget) => `chat-pr-opened:${threadRef}:${pullIdentity(target)}`;

export async function recordOpenedPull(
  tenant: Tenant,
  questions: MergeQuestionStore,
  { id: replyRunId, sessionId: threadRef, request }: Run,
  target: ReviewedTarget,
) {
  const key = openedKey(threadRef, target);
  if (!(await questions.record(tenant, { ...sameCase(target), key, threadRef, actorId: request.actor.id, replyRunId })))
    swallow("auto-pilot: conflicting opened PR", key);
}

const personalRequest = (replied: Run, reply: Item) =>
  replied.request.origin.kind === "human" && !replied.request.attachments?.length && !hasFiles(reply);

export async function openedRequest(
  tenant: Tenant,
  deps: {
    questions: MergeQuestionStore;
    signals: ChatSignals;
    runs: Pick<RunStore, "get">;
    sessions: Parameters<typeof chatBefore>[0];
  },
  threadRef: string,
  actorId: string,
  target: ReviewedTarget,
) {
  const key = openedKey(threadRef, target);
  const recorded = await deps.questions.matches(tenant, { ...sameCase(target), key, threadRef, actorId }, Date.now());
  if (typeof recorded === "string") return recorded;
  if (!recorded?.replyRunId) return;
  const replied = await deps.runs.get(recorded.replyRunId);
  if (replied?.sessionId !== threadRef || replied.request.actor.id !== actorId)
    return "the request that opened this PR is unavailable";
  const chat = await chatBefore(deps.sessions, replied);
  if (chat.why !== undefined) return chat.why;
  if (!personalRequest(replied, chat.reply)) return "the request that opened this PR is not a plain personal message";
  const asked = { actor: replied.request.actor, threadRef };
  return { recorded, replied, chat: { ...chat, text: await ownWordsBefore(tenant, deps.signals, chat.items, asked) } };
}

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  chat: Extract<Awaited<ReturnType<typeof chatBefore>>, { posts: unknown }>,
  statusRunId: string | undefined,
  resumeAt: number | undefined,
  replied: Run,
  target: ReviewedTarget,
) {
  if (!personalRequest(replied, chat.reply)) return "no uninterrupted personal merge request";
  const post = chat.posts.findLast((m) => citesPull(m.text, target));
  if (!statusRunId || !post || !(post.createdAt <= replied.createdAt)) return "no visible status for this PR";
  const recorded = await questions.matches(
    tenant,
    {
      ...target,
      actorId: replied.request.actor.id,
      threadRef: replied.sessionId,
      key: contextKey(statusRunId, target),
    },
    post.createdAt,
  );
  if (!recorded || typeof recorded === "string")
    return recorded ?? "no verified status for this person, conversation and PR";
  const { at: _at, ...binding } = recorded;
  const request = { ...binding, key: `chat-pr-request:${replied.id}:${pullIdentity(target)}` };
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
