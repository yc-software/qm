import type { Run, RunStore } from "../runs/run-store.ts";
import { samePerson } from "../directory/person.ts";
import { typedBy, type Item } from "../sessions/items.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { askedMessage, askedSince, CHAT_PAGE, chatLines, olderChat } from "./merge-chat.ts";
import { personalRequest, pullIdentity } from "./merge-context.ts";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import { chatJudge } from "./merge-judge.ts";
import { openedKey, type ApprovalRule, type MergeQuestionStore } from "./merge-questions.ts";
import { ReviewTooLarge, type AskReviewer } from "./service.ts";

const REQUEST_WINDOW_MS = 7 * 24 * 60 * 60_000;

const sameCase = (target: ReviewedTarget) => ({
  ...target,
  owner: target.owner.toLowerCase(),
  repo: target.repo.toLowerCase(),
});

type Repo = Omit<MergeTarget, "sha" | "number">;

const HELD_ELSEWHERE = "the conversation that opened this PR does not clear it to merge";

export function heldElsewhere(target: MergeTarget, by: string, openedBy: string) {
  const held = `auto-pilot: merge held by the conversation that opened the PR run=${openedBy}`;
  swallow(held, new Error(`${pullIdentity(target)}: ${by}`));
  return HELD_ELSEWHERE;
}

function openingKey({ host, owner, repo }: Repo, head: string) {
  const colon = head.indexOf(":");
  const account = colon < 0 ? owner : head.slice(0, colon);
  return `chat-pr-opening:${`${host}/${owner}/${repo}:${account}`.toLowerCase()}:${head.slice(colon + 1)}`;
}

export type RecordedOpening = Awaited<ReturnType<typeof recordOpening>>;

export async function recordOpening(tenant: Tenant, questions: MergeQuestionStore, run: Run, repo: Repo, head: string) {
  const { id: replyRunId, sessionId: threadRef, request } = run;
  const key = openingKey(repo, head);
  const attempt = await questions.open(tenant, key);
  return {
    link: (target: ReviewedTarget) => {
      const opened = { ...sameCase(target), key: openedKey(target), threadRef };
      return questions.link(tenant, key, attempt, { ...opened, actorId: request.actor.id, replyRunId });
    },
    forget: () => questions.forget(tenant, key, attempt),
  };
}

export type NoUpFrontApproval = { why: string; absent?: true; unread?: true; disclosure?: string | undefined };

type UpFrontDeps = {
  questions: MergeQuestionStore;
  runs: Pick<RunStore, "get">;
  sessions: Parameters<typeof askedMessage>[0];
  ask: AskReviewer;
  rule: ApprovalRule;
  headBranch?: string | undefined;
};

export async function upFrontRequest(
  tenant: Tenant,
  deps: UpFrontDeps,
  threadRef: string | null | undefined,
  actorId: string,
  target: ReviewedTarget,
) {
  let elsewhere = false;
  let openedBy = "unknown";
  const no = (why: string, more: Omit<NoUpFrontApproval, "why"> = {}): NoUpFrontApproval =>
    elsewhere && !more.absent ? { why: heldElsewhere(target, "its request", openedBy) } : { why, ...more };
  const { questions, rule, headBranch } = deps;
  const unlinked = !!headBranch && (await questions.unlinked(tenant, openingKey(target, headBranch)));
  const recorded = await questions.matches(tenant, { ...sameCase(target), key: openedKey(target) }, Date.now());
  if (typeof recorded === "string") return no(recorded);
  if (!recorded?.replyRunId) {
    if (unlinked) return no("QM opened a PR from this branch, but which one was not recorded");
    return no("no request is recorded as opening this PR", { absent: true });
  }
  elsewhere = recorded.threadRef !== threadRef;
  openedBy = recorded.replyRunId;
  if (elsewhere && rule.spend) return no("another conversation opened this PR", { absent: true });
  const replied = await deps.runs.get(recorded.replyRunId);
  if (replied?.sessionId !== recorded.threadRef || (rule.live && replied.request.actor.id !== actorId))
    return no("the request that opened this PR is unavailable");
  const before = await askedMessage(deps.sessions, replied);
  if (before.why !== undefined) return no(before.why, replied.request.origin.kind === "human" ? {} : { absent: true });
  if (rule.live && !personalRequest(replied, before.reply))
    return no("the request that opened this PR is not a plain personal message");
  const spent = await questions.spent(tenant, replied.id, recorded);
  if (spent) return no(spent, { disclosure: spent });
  const asker = replied.request.actor.id;
  const decide = async (items: Item[]) => {
    const everyone = chatLines(items, asker);
    const chat = {
      ...before,
      everyone,
      text: JSON.stringify(everyone.map(({ seq, from, text }) => [seq, from, text])),
      askedAt: replied.createdAt,
    };
    const judge = chatJudge(tenant, questions, deps.ask, target, chat, replied, null, true);
    const { consent, reason, unread, asked } = await judge("");
    if (unread) return no(reason, { unread });
    if (consent !== true) return no(reason, consent === "ask" ? {} : { absent: true });
    const start = asked === "reply" ? before.reply : items.find(({ seq }) => seq === asked);
    if (!start || !samePerson(typedBy(start), asker))
      return no("QM could not tell which message asked for this merge", { unread: true });
    if (start.createdAt < Date.now() - REQUEST_WINDOW_MS) return no("this merge was asked for more than 7 days ago");
    const since = askedSince(
      items.filter(({ seq }) => seq >= start.seq),
      asker,
    );
    if ("why" in since) return no(`the messages since this merge was asked for do not count because ${since.why}`);
    const { turns } = since;
    return { elsewhere, recorded, replied, chat: { ...chat, turns, askedAt: start.createdAt }, judge };
  };
  let items: Item[] = [];
  for (let limit = CHAT_PAGE; ; limit *= 4) {
    const older = await olderChat(deps.sessions, before.reply, items, limit);
    items = older.items;
    const decided = await decide(items).catch((error: unknown) => {
      if (error instanceof ReviewTooLarge)
        return no("the conversation is too long to check for a merge request", { unread: true });
      throw error;
    });
    if (older.whole || !("why" in decided) || !decided.absent) return decided;
  }
}
