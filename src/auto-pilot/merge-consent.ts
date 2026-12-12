import { readFileSync } from "node:fs";
import type { MergeTarget } from "./merge-gate.ts";
import { endingJson } from "./review.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { isHidden, isOverheard, isUserItem, type Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import type { IdempotencyStore } from "../idempotency/idempotency-store.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { answersPersonInChat } from "../core/turn-origin.ts";
import { APPROVAL_LIFETIME_MS } from "../types.ts";

const MERGE_CONSENT_PROMPT = readFileSync(new URL("./merge-consent.md", import.meta.url), "utf8");

export function describeMerge(target: MergeTarget): string {
  return `${target.owner}/${target.repo}#${target.number} at ${target.sha}`;
}

async function judgeMergeConsent(
  ask: AskReviewer,
  target: MergeTarget,
  chat: string | undefined,
  reply: string,
): Promise<{ consent: boolean; reason: string }> {
  const prompt = [
    `<merge>${describeMerge(target)}</merge>`,
    `<chat_before>\n${chat || "(nothing)"}\n</chat_before>`,
    `<reply>\n${reply}\n</reply>`,
  ].join("\n");
  const judged = await ask(MERGE_CONSENT_PROMPT, prompt);
  if (!judged) return { consent: false, reason: "no model is available to read the reply" };
  let verdict: Record<string, unknown>;
  try {
    verdict = endingJson(judged.answer, "consent");
  } catch {
    return { consent: false, reason: `QM could not read the judge's answer: ${judged.answer.slice(0, 300)}` };
  }
  const { consent, reason } = verdict;
  return { consent: consent === true, reason: typeof reason === "string" ? reason : "the judge gave no reason" };
}

const CHAT_PAGE = 50;

const spoke = (item: Item): boolean => isUserItem(item) && !isHidden(item) && !isOverheard(item);

async function chatBefore(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  threadRef: string,
  runId: string,
): Promise<{ text: string; questionRunId: string | undefined } | undefined> {
  const session = await sessions.getByThread(threadRef);
  if (!session) return undefined;
  const turn = await sessions.getItems(session.id, { turnId: runId, messagesOnly: true });
  const reply = turn.find(spoke);
  if (!reply) return undefined;
  const later = await sessions.getItems(session.id, { sinceSeq: reply.seq, messagesOnly: true });
  if (later.some((item) => spoke(item) && item.seq > reply.seq)) return undefined;
  const items: Item[] = [];
  for (let beforeSeq = reply.seq; ;) {
    const page = await sessions.getItems(session.id, { beforeSeq, limit: CHAT_PAGE });
    items.unshift(...page);
    if (page.length < CHAT_PAGE || visibleMessages(items).some((message) => message.role === "assistant")) break;
    beforeSeq = page[0]!.seq;
  }
  const shown = visibleMessages(items);
  const asked = shown.findLastIndex((message) => message.role === "assistant");
  const text = shown
    .slice(Math.max(asked, 0))
    .map((message) => `${message.role === "assistant" ? "QM" : "Person"}: ${message.text}`)
    .join("\n\n");
  return { text, questionRunId: shown[asked]?.turnId };
}

export async function chatMergeConsent(
  deps: {
    idempotency: IdempotencyStore;
    runs: Pick<RunStore, "get">;
    sessions: Pick<SessionStore, "getByThread" | "getItems">;
    ask?: AskReviewer;
  },
  claims: Pick<CapabilityClaims, "actorId" | "chatReplyRunId" | "runId" | "runLeaseToken" | "threadRef">,
  target: MergeTarget,
): Promise<{ consent: true } | { refusal: Record<string, string> }> {
  const refuse = (reason?: string) => ({
    refusal: {
      error: "merge_consent_required",
      pullRequest: describeMerge(target),
      ...(reason ? { reason } : {}),
      message: `Ask the person in plain words whether to merge ${describeMerge(target)} and end your turn. They can answer in plain words; on that turn, send this same request again.`,
    },
  });
  const run = claims.runId ? await deps.runs.get(claims.runId) : undefined;
  if (
    !run ||
    run.request.actor.id !== claims.actorId ||
    run.sessionId !== claims.threadRef ||
    run.status !== "running" ||
    !run.leaseToken ||
    run.leaseToken !== claims.runLeaseToken ||
    (run.leaseExpiresAt ?? 0) <= Date.now()
  )
    return refuse("this turn's run is no longer live");
  const questionKey = (id: string) => `chat-merge-question:${id}`;
  const binding = (thread: string) =>
    JSON.stringify([
      thread,
      claims.actorId,
      target.owner.toLowerCase(),
      target.repo.toLowerCase(),
      target.number,
      target.sha,
    ]);
  const askAgain = async (reason: string) => {
    const key = questionKey(run.id);
    const question = binding(run.sessionId);
    if (
      !(await deps.idempotency.once(key, async () => {}, question)) &&
      !(await deps.idempotency.committed(key, question))
    )
      return {
        refusal: {
          ...refuse(reason).refusal,
          message: "Another merge question is pending this turn. Leave this pull request open.",
        },
      };
    return refuse(reason);
  };
  if (!claims.chatReplyRunId) return askAgain("this turn does not answer the person's own message");
  if (!deps.ask) return refuse("no model is configured to read the reply");
  const replied = claims.chatReplyRunId === run.id ? run : await deps.runs.get(claims.chatReplyRunId);
  if (!replied || replied.request.actor.id !== run.request.actor.id)
    return refuse("the reply this turn answers belongs to someone else or is gone");
  if (!answersPersonInChat(replied.request, replied.request.conversation.kind))
    return refuse("the original turn does not answer the person's own message");
  if (
    run.request.approval &&
    (!run.request.approval.approved ||
      replied.sessionId !== run.sessionId ||
      !(replied.createdAt >= Date.now() - APPROVAL_LIFETIME_MS))
  )
    return askAgain("the original reply is no longer valid for this continuation");
  const chat = await chatBefore(deps.sessions, replied.sessionId, replied.id);
  if (chat === undefined) return askAgain("the person has written again since, or their reply is not in the chat");
  const reply = replied.request.text;
  const key = chat.questionRunId && questionKey(chat.questionRunId);
  if (!key || !(await deps.idempotency.committed(key, binding(replied.sessionId))))
    return askAgain(
      "the original merge question was not recorded for this conversation, person, pull request and reviewed head",
    );
  const judged = await judgeMergeConsent(deps.ask, target, chat.text, reply);
  return judged.consent ? { consent: true } : askAgain(judged.reason);
}
