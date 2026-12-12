import { readFileSync } from "node:fs";
import type { MergeTarget } from "./merge-gate.ts";
import { endingJson } from "./review.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { isHidden, isOverheard, isUserItem, type Item } from "../sessions/items.ts";
import { visibleMessages } from "../sessions/session-share.ts";
import { explicitTenantId, type Tenant } from "../tenants/context.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { delegatedAuthorization } from "../sessions/session-syscalls.ts";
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

export interface MergeQuestion extends MergeTarget {
  tenantId: string;
  key: string;
  at: number;
  threadRef: string;
  actorId: string;
}

export async function chatMergeConsent(
  tenant: Tenant,
  deps: {
    questions: Pick<DurableMap<MergeQuestion>, "get" | "putIfAbsent">;
    runs: Pick<RunStore, "get">;
    sessions: Pick<SessionStore, "get" | "getByThread" | "getItems">;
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
  const tenantId = explicitTenantId(tenant);
  const questionKey = (id: string) =>
    `chat-merge-question:${tenantId}:${id}:${target.owner}/${target.repo}#${target.number}`;
  const matches = (question: MergeQuestion | null, threadRef: string) =>
    question?.tenantId === tenantId &&
    question.actorId === claims.actorId &&
    question.threadRef === threadRef &&
    question.owner === target.owner &&
    question.repo === target.repo &&
    question.number === target.number &&
    question.sha === target.sha &&
    question.at >= Date.now() - APPROVAL_LIFETIME_MS;
  const askAgain = async (reason: string, source = run) => {
    const key = questionKey(source.id);
    const question = await deps.questions.putIfAbsent(key, {
      key,
      tenantId,
      at: Date.now(),
      threadRef: source.sessionId,
      actorId: claims.actorId,
      ...target,
    });
    if (!matches(question, source.sessionId))
      return {
        refusal: {
          ...refuse(reason).refusal,
          message:
            "The recorded question for this pull request no longer matches. Leave it open and ask again on a fresh turn.",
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
  const source = run.sessionId === replied.sessionId ? run : replied;
  const chat = await chatBefore(deps.sessions, replied.sessionId, replied.id);
  if (chat === undefined)
    return askAgain("the person has written again since, or their reply is not in the chat", source);
  let question = chat.questionRunId ? await deps.questions.get(questionKey(chat.questionRunId)) : null;
  if (!question && chat.questionRunId) {
    const handback = await deps.runs.get(chat.questionRunId);
    if (handback?.sessionId === replied.sessionId && handback.request.actor.id === claims.actorId) {
      const parent = await delegatedAuthorization(handback.request, deps);
      if (parent?.chatReplyRunId && !parent.readOnly)
        question = await deps.questions.get(questionKey(parent.chatReplyRunId));
    }
  }
  if (!question || !(question.at <= replied.createdAt) || !matches(question, replied.sessionId))
    return askAgain(
      "the original merge question was not recorded for this conversation, person, pull request and reviewed head",
      source,
    );
  const judged = await judgeMergeConsent(deps.ask, target, chat.text, replied.request.text);
  return judged.consent ? { consent: true } : askAgain(judged.reason, source);
}
