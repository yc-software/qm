import { samePerson } from "../directory/person.ts";
import { DEFAULT_RETENTION_MS } from "../idempotency/idempotency-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { followUps, recordedMessage, requestChat, unverifiedSender, type ChatSignals } from "./merge-chat.ts";
import { personalRequest } from "./merge-context.ts";
import type { ReviewedTarget } from "./merge-gate.ts";
import { chatJudge } from "./merge-judge.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import type { AskReviewer } from "./service.ts";

type UpFrontDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  runs: Pick<RunStore, "get">;
  sessions: Pick<SessionStore, "getByThread" | "getItems">;
  ask: AskReviewer;
};

export async function upFrontRequest(
  tenant: Tenant,
  deps: UpFrontDeps,
  run: Run,
  asker: { threadRef: string; actorId: string },
  target: ReviewedTarget,
  deadline: number,
) {
  const no = (why: string, disclosure?: string) => ({ why, disclosure });
  const recorded = await deps.questions.openedBy(tenant, target);
  if (!recorded) return;
  if (recorded.ambiguous) return no("more than one request may have asked for this PR");
  if (recorded.threadRef !== asker.threadRef || !samePerson(recorded.actorId, asker.actorId))
    return no("another person or conversation asked for this PR");
  const replied = await deps.runs.get(recorded.replyRunId);
  if (replied?.sessionId !== recorded.threadRef || !samePerson(replied.request.actor.id, asker.actorId))
    return no("the request that opened this PR is unavailable");
  const stopsKeptUntil = replied.createdAt + DEFAULT_RETENTION_MS;
  if (stopsKeptUntil < deadline) return no("this PR was asked for too long ago to check whether it was stopped since");
  const spent = await deps.questions.spent(tenant, replied.id, recorded);
  if (spent) return no(spent.withdrawn ?? "the request that opened this PR already approved a merge", spent.withdrawn);
  const room = await deps.ask.room?.();
  if (room === undefined) return no("the model that reads the request does not report how much it can read");
  const message = await recordedMessage(deps.sessions, replied);
  if (message.why !== undefined) return no(message.why);
  if (!personalRequest(replied, message.reply)) return no("the request that opened this PR is not a plain message");
  const found = await requestChat(deps.sessions, message, room, deadline);
  if (found.why !== undefined) return no(found.why);
  if (await unverifiedSender(tenant, deps.signals, found.unnamed))
    return no("a message before this request has no verified sender");
  const chat = { ...found, askedAt: replied.createdAt };
  const initial = await followUps(tenant, deps, chat, run, replied);
  if ("why" in initial) return { ...no(initial.why), held: initial.stopped };
  const judge = chatJudge(tenant, deps.questions, deps.ask, target, chat, replied, null);
  const { consent, reason } = await judge("");
  if (consent !== true) return no(reason);
  return { recorded, replied, chat, judge, initial };
}
