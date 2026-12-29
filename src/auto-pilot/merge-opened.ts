import type { Run, RunStore } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { chatBefore, ownWordsBefore, type ChatSignals } from "./merge-chat.ts";
import { personalRequest, pullIdentity } from "./merge-context.ts";
import type { MergeTarget, PullOrigin, ReviewedTarget } from "./merge-gate.ts";
import { chatJudge } from "./merge-judge.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import type { AskReviewer } from "./service.ts";

const sameCase = (target: ReviewedTarget) => ({
  ...target,
  owner: target.owner.toLowerCase(),
  repo: target.repo.toLowerCase(),
});
const openedKey = (threadRef: string, target: MergeTarget) => `chat-pr-opened:${threadRef}:${pullIdentity(target)}`;

type Repo = Pick<MergeTarget, "owner" | "repo">;

function openingKey({ owner, repo }: Repo, head: string) {
  const colon = head.indexOf(":");
  const account = colon < 0 ? owner : head.slice(0, colon);
  return `chat-pr-opening:${`${owner}/${repo}:${account}`.toLowerCase()}:${head.slice(colon + 1)}`;
}

export async function recordOpening(tenant: Tenant, questions: MergeQuestionStore, run: Run, repo: Repo, head: string) {
  const { id: replyRunId, sessionId: threadRef, request } = run;
  return questions.open(tenant, openingKey(repo, head), { threadRef, actorId: request.actor.id, replyRunId });
}

export const adoptOpening = (
  tenant: Tenant,
  questions: MergeQuestionStore,
  target: ReviewedTarget,
  { head, createdAt }: PullOrigin,
) =>
  questions.adopt(tenant, openingKey(target, head), sameCase(target), createdAt, (threadRef) =>
    openedKey(threadRef, target),
  );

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

export type NoUpFrontApproval = { why: string; absent?: true; unread?: true; disclosure?: string | undefined };

export async function upFrontRequest(
  tenant: Tenant,
  deps: {
    questions: MergeQuestionStore;
    signals: ChatSignals;
    runs: Pick<RunStore, "get">;
    sessions: Parameters<typeof chatBefore>[0];
    ask: AskReviewer;
    lenient?: boolean | undefined;
  },
  threadRef: string,
  actorId: string,
  target: ReviewedTarget,
) {
  const no = (why: string, more: Omit<NoUpFrontApproval, "why"> = {}): NoUpFrontApproval => ({ why, ...more });
  const { questions, lenient } = deps;
  const key = openedKey(threadRef, target);
  const recorded = await questions.matches(tenant, { ...sameCase(target), key, threadRef }, Date.now());
  if (typeof recorded === "string") return no(recorded);
  if (!recorded?.replyRunId) return no("no request is recorded as opening this PR", { absent: true });
  const replied = await deps.runs.get(recorded.replyRunId);
  if (replied?.sessionId !== threadRef || (!lenient && replied.request.actor.id !== actorId))
    return no("the request that opened this PR is unavailable");
  const before = await chatBefore(deps.sessions, replied);
  if (before.why !== undefined) return no(before.why, replied.request.origin.kind === "human" ? {} : { absent: true });
  if (!lenient && !personalRequest(replied, before.reply))
    return no("the request that opened this PR is not a plain personal message");
  const spent = await questions.spent(tenant, replied.id, recorded);
  if (spent) return no(spent, { disclosure: spent });
  const asked = { actor: replied.request.actor, threadRef };
  const { text, turns, dropped, stopped, stoppedByPerson } = await ownWordsBefore(
    tenant,
    deps.signals,
    before.items,
    asked,
  );
  const chat = { ...before, text, turns, askedAt: text ? before.items[0]!.createdAt : replied.createdAt };
  const judge = chatJudge(tenant, questions, deps.ask, target, chat, replied, null, true);
  const { consent, reason, unread } = await judge("");
  if (consent === true) return { recorded, replied, chat, judge };
  const why = dropped ? `${reason}; earlier messages were not counted because ${dropped}` : reason;
  if (unread) return no(why, { unread });
  if (stopped) {
    const whole = await chatJudge(
      tenant,
      questions,
      deps.ask,
      target,
      { ...chat, text: stopped },
      replied,
      null,
      true,
    )("");
    if (whole.unread) return no(whole.reason, { unread: true });
    if (whole.consent) {
      const reason = "the work was stopped after this merge was asked for";
      if (stoppedByPerson) await questions.withdraw(tenant, replied.id, recorded, { reason });
      return no(reason);
    }
  }
  return no(why, consent === "ask" ? {} : { absent: true });
}
