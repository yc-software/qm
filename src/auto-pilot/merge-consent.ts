import { readFileSync } from "node:fs";
import type { MergeTarget } from "./merge-gate.ts";
import { endingJson } from "./review.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Item } from "../sessions/items.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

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

const CHAT_PAGE = 20;

async function chatBefore(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  threadRef: string,
  runId: string,
): Promise<string | undefined> {
  const session = await sessions.getByThread(threadRef);
  if (!session) return undefined;
  const turn = await sessions.getItems(session.id, { turnId: runId, messagesOnly: true });
  const reply = turn.find((item) => item.kind === "UserMessage");
  if (!reply) return undefined;
  const later = await sessions.getItems(session.id, { sinceSeq: reply.seq, messagesOnly: true });
  if (later.some((item) => item.kind === "UserMessage" && item.seq > reply.seq)) return undefined;
  const since: Item[] = [];
  for (let beforeSeq = reply.seq; ;) {
    const page = await sessions.getItems(session.id, { beforeSeq, messagesOnly: true, limit: CHAT_PAGE });
    const asked = page.findLastIndex((item) => item.kind === "AgentMessage");
    since.unshift(...page.slice(Math.max(asked, 0)));
    if (asked >= 0 || page.length < CHAT_PAGE) break;
    beforeSeq = page[0]!.seq;
  }
  return since.map((item) => `${item.kind === "AgentMessage" ? "QM" : "Person"}: ${item.text ?? ""}`).join("\n\n");
}

export async function chatMergeConsent(
  deps: {
    runs: Pick<RunStore, "get">;
    sessions: Pick<SessionStore, "getByThread" | "getItems">;
    ask?: AskReviewer;
  },
  claims: Pick<CapabilityClaims, "chatReplyRunId" | "runId" | "runLeaseToken" | "threadRef">,
  target: MergeTarget,
): Promise<{ consent: true } | { refusal: Record<string, string> }> {
  const refuse = (reason?: string) => ({
    refusal: {
      error: "merge_consent_required",
      pullRequest: describeMerge(target),
      ...(reason ? { reason } : {}),
      message: `Ask the person in plain words whether to merge ${target.owner}/${target.repo}#${target.number}, naming it, and end your turn. Their next message in this chat decides; on that turn, send this same request again.`,
    },
  });
  if (!claims.chatReplyRunId) return refuse("this turn does not answer the person's own message");
  if (!deps.ask) return refuse("no model is configured to read the reply");
  const run = claims.runId ? await deps.runs.get(claims.runId) : undefined;
  if (
    !run ||
    run.sessionId !== claims.threadRef ||
    run.status !== "running" ||
    !run.leaseToken ||
    run.leaseToken !== claims.runLeaseToken ||
    (run.leaseExpiresAt ?? 0) <= Date.now()
  )
    return refuse("this turn's run is no longer live");
  const replied = claims.chatReplyRunId === run.id ? run : await deps.runs.get(claims.chatReplyRunId);
  if (!replied || replied.request.actor.id !== run.request.actor.id)
    return refuse("the reply this turn answers belongs to someone else or is gone");
  const chat = await chatBefore(deps.sessions, replied.sessionId, replied.id);
  if (chat === undefined) return refuse("the person has written again since, or their reply is not in the chat");
  const judged = await judgeMergeConsent(deps.ask, target, chat, replied.request.text);
  return judged.consent ? { consent: true } : refuse(judged.reason);
}
