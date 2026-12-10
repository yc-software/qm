import { readFileSync } from "node:fs";
import type { MergeTarget } from "./merge-gate.ts";
import { endingJson } from "./review.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";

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
  const { consent, reason } = endingJson(judged.answer, "consent");
  return { consent: consent === true, reason: typeof reason === "string" ? reason : "" };
}

const ENQUEUE = `mutation($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
}`;

export function needsMergeQueue(status: number, body: string): boolean {
  return status === 405 && /merge queue/i.test(body);
}

export function enqueueRequest(pullRequestId: string, sha: string): string {
  return JSON.stringify({ query: ENQUEUE, variables: { input: { pullRequestId, expectedHeadOid: sha } } });
}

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
  const before = await sessions.getItems(session.id, { beforeSeq: reply.seq, messagesOnly: true, limit: 6 });
  return before.map((item) => `${item.kind === "AgentMessage" ? "QM" : "Person"}: ${item.text ?? ""}`).join("\n\n");
}

export async function judgeChatReply(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  ask: AskReviewer,
  threadRef: string,
  runId: string,
  target: MergeTarget,
  reply: string,
): Promise<{ consent: boolean; reason: string }> {
  return judgeMergeConsent(ask, target, await chatBefore(sessions, threadRef, runId), reply);
}
