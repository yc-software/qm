import { readFileSync } from "node:fs";
import { SIGNAL_RETENTION_MS } from "../runs/run-signal-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import type { Tenant } from "../tenants/context.ts";
import { errorCategory, swallow } from "../util/errors.ts";
import { untrustedText } from "../util/text.ts";
import { chatBefore, chatBetween, everyPage, ownWordsBefore, type ChatSignals } from "./merge-chat.ts";
import { personalRequest } from "./merge-context.ts";
import type { MergeTarget, PullOrigin, ReviewedTarget } from "./merge-gate.ts";
import { chatJudge } from "./merge-judge.ts";
import { openedKey, type MergeQuestionStore } from "./merge-questions.ts";
import { endingJson } from "./review.ts";
import { ReviewTooLarge, type AskReviewer } from "./service.ts";

const MERGE_NOTES_PROMPT = readFileSync(new URL("./merge-notes.md", import.meta.url), "utf8");

const sameCase = (target: ReviewedTarget) => ({
  ...target,
  owner: target.owner.toLowerCase(),
  repo: target.repo.toLowerCase(),
});

type Repo = Pick<MergeTarget, "owner" | "repo">;

function openingKey({ owner, repo }: Repo, head: string) {
  const colon = head.indexOf(":");
  const account = colon < 0 ? owner : head.slice(0, colon);
  return `chat-pr-opening:${`${owner}/${repo}:${account}`.toLowerCase()}:${head.slice(colon + 1)}`;
}

export type RecordedOpening = Awaited<ReturnType<typeof recordOpening>>;

export async function recordOpening(tenant: Tenant, questions: MergeQuestionStore, run: Run, repo: Repo, head: string) {
  const { id: replyRunId, sessionId: threadRef, request } = run;
  const key = openingKey(repo, head);
  const attempt = await questions.open(tenant, key, { threadRef, actorId: request.actor.id, replyRunId });
  return {
    link: (target: ReviewedTarget) => questions.link(tenant, key, sameCase(target), { attempt }),
    forget: () => questions.forget(tenant, key, attempt),
  };
}

export const adoptOpening = (
  tenant: Tenant,
  questions: MergeQuestionStore,
  target: ReviewedTarget,
  origin: PullOrigin,
) => questions.link(tenant, openingKey(target, origin.head), sameCase(target), origin);

async function mergeNotes(
  tenant: Tenant,
  { questions, sessions, ask }: Pick<UpFrontDeps, "questions" | "sessions" | "ask">,
  sessionId: string,
  beforeSeq: number,
) {
  let { through, noted } = await questions.notes(tenant, sessionId);
  const unread =
    through < beforeSeq
      ? visibleMessages(await chatBetween(sessions, sessionId, { sinceSeq: through, beforeSeq }))
      : [];
  if (!unread.length) return noted.filter((seq) => seq < beforeSeq);
  const line = ({ seq, role, text }: (typeof unread)[number]) => [seq, role === "assistant" ? "QM" : "person", text];
  const quoted = (tag: string, lines: unknown[]) => `<${tag}>\n${untrustedText(JSON.stringify(lines))}\n</${tag}>`;
  const selected = visibleMessages(await chatBetween(sessions, sessionId, { seqs: noted })).map(line);
  const parts = [unread];
  for (let part = parts.shift(); part; part = parts.shift()) {
    const lines = part.map(line);
    let found: unknown;
    try {
      const judged = await ask(MERGE_NOTES_PROMPT, `${quoted("selected", selected)}\n${quoted("chat", lines)}`);
      found = judged && endingJson(judged.answer, "noted").noted;
    } catch (error) {
      if (!(error instanceof ReviewTooLarge) || part.length === 1) {
        swallow("auto-pilot: unread merge notes", errorCategory(error));
        return;
      }
      const half = Math.ceil(part.length / 2);
      parts.unshift(part.slice(0, half), part.slice(half));
      continue;
    }
    const seqs = new Set(part.map(({ seq }) => seq));
    if (!Array.isArray(found) || !found.every((seq) => seqs.has(seq))) {
      swallow("auto-pilot: unread merge notes", "invalid selection");
      return;
    }
    noted = [...noted, ...found];
    selected.push(...lines.filter(([seq]) => found.includes(seq)));
    through = parts[0]?.[0]!.seq ?? beforeSeq;
    await questions.saveNotes(tenant, sessionId, { through, noted });
  }
  return noted.filter((seq) => seq < beforeSeq);
}

export type NoUpFrontApproval = { why: string; absent?: true; unread?: true; disclosure?: string | undefined };

type UpFrontDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  runs: Pick<RunStore, "get">;
  sessions: Parameters<typeof chatBefore>[0];
  ask: AskReviewer;
  lenient?: boolean | undefined;
};

export async function upFrontRequest(
  tenant: Tenant,
  deps: UpFrontDeps,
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
  const decide = async (items: Item[], worked = items) => {
    const { text, turns, dropped } = await ownWordsBefore(tenant, deps.signals, items, asked, worked);
    const chat = { ...before, text, turns, askedAt: text ? items[0]!.createdAt : replied.createdAt };
    const judgeOf = (read: typeof chat) => chatJudge(tenant, questions, deps.ask, target, read, replied, null, true);
    const judge = judgeOf(chat);
    const { consent, reason, unread } = await judge("");
    if (consent === true) return { recorded, replied, chat, judge };
    const why = dropped ? `${reason}; earlier messages were not counted because ${dropped.why}` : reason;
    if (unread) return no(why, { unread });
    if (dropped) {
      const whole = await judgeOf({ ...chat, text: dropped.text })("");
      if (whole.unread) return no(whole.reason, { unread: true });
      if (whole.consent) {
        if (dropped.stopped === undefined) return no(why);
        const reason = "the work was stopped after this merge was asked for";
        if (dropped.stopped) await questions.withdraw(tenant, replied.id, recorded, { reason });
        return no(reason);
      }
    }
    return no(why, consent === "ask" ? {} : { absent: true });
  };
  const settle = async (items: Item[], worked = items) => {
    const whole = await decide(items, worked);
    const traceable = items.filter(({ createdAt }) => createdAt > Date.now() - SIGNAL_RETENTION_MS);
    if ("why" in whole || traceable.length === items.length || !("why" in (await decide(traceable)))) return whole;
    return no("this merge was asked for too long ago to tell whether the work was stopped since");
  };
  const recent = await settle(before.items);
  if (!("why" in recent) || !recent.absent || !before.unreadBefore) return recent;
  const noted = await mergeNotes(tenant, deps, before.sessionId, before.unreadBefore);
  if (!noted) return no("QM could not check the older messages for a merge request", { unread: true });
  const read = new Set(before.items.map(({ seq }) => seq));
  const seqs = noted.filter((seq) => !read.has(seq));
  if (!seqs.length) return recent;
  const older = await chatBetween(deps.sessions, before.sessionId, { seqs });
  const between = await everyPage(deps.sessions, before.sessionId, {
    sinceSeq: Math.min(...seqs),
    beforeSeq: before.unreadBefore,
    messagesOnly: "user",
  });
  return settle([...older, ...before.items], [...between, ...before.items]);
}
