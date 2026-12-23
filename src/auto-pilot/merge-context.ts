import { marked, type Token } from "marked";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { isDeepStrictEqual } from "node:util";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { brokerChatRun, liveBrokerRun } from "./broker-chat-run.ts";
import type { Run } from "../runs/run-store.ts";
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
  return isDeepStrictEqual(requestedPulls(original.requests), requestedPulls(fresh.requests))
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

export async function requestEvidence(
  tenant: Tenant,
  questions: MergeQuestionStore,
  chat: Extract<Awaited<ReturnType<typeof chatBefore>>, { posts: unknown }>,
  statusRunId: string,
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
  const ref = pullRef(target).toLowerCase();
  const post = chat.posts.findLast((m) => linkedPulls(marked.lexer(m.text)).some((link) => link.ref === ref));
  if (!post || !(post.createdAt <= replied.createdAt)) return "no visible status for this PR";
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

function linkedPulls(tokens: Token[]) {
  const links: { ref: string; label: string }[] = [];
  marked.walkTokens(tokens, (token) => {
    if (token.type !== "link" || !token.text.trim()) return;
    const url = URL.parse(token.href);
    if (url?.origin !== "https://github.com") return;
    const [, owner, repo, kind, number, extra] = url.pathname.toLowerCase().split("/");
    if (owner && repo && kind === "pull" && number && extra === undefined)
      links.push({ ref: `${owner}/${repo}#${number}`, label: token.text.trim().toLowerCase() });
  });
  return links;
}

export function proposedPull(text: string) {
  const question = marked.lexer(text.trim()).at(-1);
  if (question?.type !== "paragraph") return;
  const [link, other] = linkedPulls([question]);
  if (link && !other && link.label === link.ref) return link.ref;
}
