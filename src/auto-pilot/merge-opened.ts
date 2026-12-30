import { SIGNAL_RETENTION_MS } from "../runs/run-signal-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { Item } from "../sessions/items.ts";
import type { Tenant } from "../tenants/context.ts";
import { chatBefore, CHAT_PAGE, earlierWords, olderChat, stopIn, type ChatSignals } from "./merge-chat.ts";
import { personalRequest } from "./merge-context.ts";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import { chatJudge } from "./merge-judge.ts";
import { openedKey, type ApprovalRule, type MergeQuestionStore } from "./merge-questions.ts";
import { ReviewTooLarge, type AskReviewer } from "./service.ts";

const sameCase = (target: ReviewedTarget) => ({
  ...target,
  owner: target.owner.toLowerCase(),
  repo: target.repo.toLowerCase(),
});

type Repo = Pick<MergeTarget, "owner" | "repo">;

function openingKey(threadRef: string, { owner, repo }: Repo, head: string) {
  const colon = head.indexOf(":");
  const account = colon < 0 ? owner : head.slice(0, colon);
  return `chat-pr-opening:${threadRef}:${`${owner}/${repo}:${account}`.toLowerCase()}:${head.slice(colon + 1)}`;
}

export type RecordedOpening = Awaited<ReturnType<typeof recordOpening>>;

export async function recordOpening(tenant: Tenant, questions: MergeQuestionStore, run: Run, repo: Repo, head: string) {
  const { id: replyRunId, sessionId: threadRef, request } = run;
  const key = openingKey(threadRef, repo, head);
  const attempt = await questions.open(tenant, key);
  return {
    link: (target: ReviewedTarget) => {
      const opened = { ...sameCase(target), key: openedKey(threadRef, target), threadRef };
      return questions.link(tenant, key, attempt, { ...opened, actorId: request.actor.id, replyRunId });
    },
    forget: () => questions.forget(tenant, key, attempt),
  };
}

export type NoUpFrontApproval = { why: string; absent?: true; unread?: true; disclosure?: string | undefined };

type UpFrontDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  runs: Pick<RunStore, "get">;
  sessions: Parameters<typeof chatBefore>[0];
  ask: AskReviewer;
  rule: ApprovalRule;
  headBranch?: string | undefined;
};

export async function upFrontRequest(
  tenant: Tenant,
  deps: UpFrontDeps,
  threadRef: string,
  actorId: string,
  target: ReviewedTarget,
) {
  const no = (why: string, more: Omit<NoUpFrontApproval, "why"> = {}): NoUpFrontApproval => ({ why, ...more });
  const { questions, rule, headBranch } = deps;
  const key = openedKey(threadRef, target);
  const recorded = await questions.matches(tenant, { ...sameCase(target), key, threadRef }, Date.now());
  if (typeof recorded === "string") return no(recorded);
  if (!recorded?.replyRunId) {
    if (headBranch && (await questions.unlinked(tenant, openingKey(threadRef, target, headBranch))))
      return no("this conversation opened a PR from this branch, but which one was not recorded");
    return no("no request is recorded as opening this PR", { absent: true });
  }
  const replied = await deps.runs.get(recorded.replyRunId);
  if (replied?.sessionId !== threadRef || (rule.live && replied.request.actor.id !== actorId))
    return no("the request that opened this PR is unavailable");
  const before = await chatBefore(deps.sessions, replied);
  if (before.why !== undefined) return no(before.why, replied.request.origin.kind === "human" ? {} : { absent: true });
  if (rule.live && !personalRequest(replied, before.reply))
    return no("the request that opened this PR is not a plain personal message");
  const spent = await questions.spent(tenant, replied.id, recorded);
  if (spent) return no(spent, { disclosure: spent });
  const decide = async (items: Item[]) => {
    const { text: earlier, turns, flaw } = earlierWords(items, replied.request.actor.id);
    const read = async (text: string, worked = turns) => {
      const chat = { ...before, text, turns: worked, askedAt: text ? items[0]!.createdAt : replied.createdAt };
      const judge = chatJudge(tenant, questions, deps.ask, target, chat, replied, null, true);
      return { ...(await judge("")), approval: { recorded, replied, chat, judge } };
    };
    const stop = async () => {
      const [first, ...rest] = turns;
      return first && stopIn(await deps.signals.chatSignals(tenant, [first, first, ...rest], [threadRef, threadRef]));
    };
    const stopped = async ({ stopped: byPerson }: NonNullable<ReturnType<typeof stopIn>>) => {
      const reason = "the work was stopped after this merge was asked for";
      if (byPerson) await questions.withdraw(tenant, replied.id, recorded, { reason });
      return no(reason);
    };
    const asked = await read(flaw ? "" : earlier);
    if (asked.unread) return no(asked.reason, { unread: true });
    if (asked.consent === true) {
      const halt = await stop();
      if (!halt) return asked.approval;
      const alone = await read("", []);
      if (alone.unread) return no(alone.reason, { unread: true });
      return alone.consent === true ? alone.approval : stopped(halt);
    }
    if (flaw) {
      const whole = await read(earlier);
      if (whole.unread) return no(whole.reason, { unread: true });
      const halt = whole.consent && (await stop());
      if (halt) return stopped(halt);
      if (whole.consent) return no(`${asked.reason}; earlier messages were not counted because ${flaw}`);
    }
    return no(asked.reason, asked.consent === "ask" ? {} : { absent: true });
  };
  const settle = async (items: Item[]) => {
    const all = await decide(items);
    const traceable = items.filter(({ createdAt }) => createdAt > Date.now() - SIGNAL_RETENTION_MS);
    if ("why" in all || traceable.length === items.length || !("why" in (await decide(traceable)))) return all;
    return no("this merge was asked for too long ago to tell whether the work was stopped since");
  };
  let items: Item[] = [];
  for (let limit = CHAT_PAGE; ; limit *= 4) {
    const older = await olderChat(deps.sessions, before.reply, items, limit);
    items = older.items;
    const settled = await settle(items).catch((error: unknown) => {
      if (error instanceof ReviewTooLarge)
        return no("the conversation is too long to check for a merge request", { unread: true });
      throw error;
    });
    if (older.whole || !("why" in settled) || !settled.absent) return settled;
  }
}
