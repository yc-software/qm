import { isDeepStrictEqual } from "node:util";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { hasPendingFire } from "../cron/cron-store.ts";
import { watchSession } from "../cron/watch.ts";
import { samePerson } from "../directory/person.ts";
import { typedBy } from "../sessions/items.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Cron } from "../triggers/types.ts";
import { SIGNAL_RETENTION_MS, type ChatInput } from "../runs/run-signal-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { liveBrokerRun } from "./broker-chat-run.ts";
import type { Tenant } from "../tenants/context.ts";
import type { ChatSignals } from "./merge-chat.ts";
import type { MergeTarget } from "./merge-gate.ts";
import { pullWatchKey } from "./pull-watch.ts";

export type WatchOrigin = {
  kind: "watch";
  cron: Cron;
  since: number;
  sessionId: string;
  threadRef: string;
  replyId: string;
  latestSeq: number;
};

export const scheduledConsent = {
  targetRule:
    "Only <last_post>, the verified delivered question, can establish the repository and PR number. It must name both unambiguously and itself ask to merge that PR. Refuse “Merge it?” even if earlier posts named the PR. Use earlier context only to detect restrictions or conflicts, never to establish permission.",
  prompt: `\nThis is a scheduled submission. Refuse if a status update or any other message intervened, even in the same turn. In addition to all requirements above, decide whether the verified question and reply explicitly authorize this particular PR to be merged later without another human turn, for example after CI passes. An immediate approval, a status check or the existence of a watch is insufficient. Return one JSON object with no Markdown, no code fences and no surrounding text: {"consent":"delayed","reason":"..."} for explicit delayed authorization or {"consent":false,"reason":"..."} for anything else, including uncertainty.`,
  parse(answer: string) {
    const verdict = JSON.parse(answer);
    const { consent, reason } = verdict ?? {};
    if (typeof reason !== "string" || !reason.trim()) throw new Error("missing delayed authorization reason");
    if ((consent !== false && consent !== "delayed") || !isDeepStrictEqual(verdict, { consent, reason }))
      throw new Error("invalid delayed authorization verdict");
    return consent === false
      ? { consent, reason: `No explicit delayed authorization: ${reason}` }
      : { consent: true, reason };
  },
};

function fireHold({ request }: Run) {
  if (
    request.surface !== "cron" ||
    request.origin.kind !== "automation" ||
    request.origin.fire !== true ||
    "mixedAmbientBatch" in request.origin
  )
    return "not a scheduled watch fire";
  if (request.approval || request.botActor) return "a bot or approval continuation cannot submit for a watch";
}

export function completedWatchReply({ status, lastStop, result }: Run) {
  return (
    status === "done" &&
    !lastStop &&
    result !== null &&
    result !== undefined &&
    (result.status === "ok" || result.status === "silent") &&
    !("pendingApprovals" in result) &&
    !("stopped" in result) &&
    !("stopScope" in result)
  );
}

export function watchReplyHold(watch: WatchOrigin, live: Run, original: Run) {
  const hold = fireHold(live);
  if (hold) return hold;
  if (original.request.actor.id !== watch.cron.owner) return "the original reply was not from the watch owner";
  if (!completedWatchReply(original)) return "the original reply did not finish normally";
  if (original.sessionId !== watch.threadRef) return "the original thread changed";
  if (original.botLimited || original.request.surfaceOrigin?.audience === "external")
    return "the original reply has restricted authority";
  if (original.turnUserSeq !== watch.latestSeq) return "the latest message is not the original reply";
}

function inputHold(inputs: ChatInput[], since: number) {
  for (const input of inputs) {
    if (input.pending) return "the watch conversation has pending input";
    if (input.createdAt >= since) return "The original conversation has new instructions. Reassess in live chat.";
  }
}

export function watchDeadline(cron: Cron, since: number) {
  return Math.min(since + SIGNAL_RETENTION_MS, cron.schedule.until ?? Infinity);
}

export async function watchSubmissionHold(
  tenant: Tenant,
  cron: Cron | null,
  {
    sessions,
    signals,
    runs,
  }: { sessions?: SessionStore | undefined; signals: ChatSignals; runs: Pick<RunStore, "get"> },
  actor: CapabilityClaims,
  target: MergeTarget,
  needsConsent = false,
): Promise<true | string | WatchOrigin> {
  if (!cron || !hasPendingFire(cron)) return "The scheduled check is missing or stopped.";
  if (cron.owner !== actor.actorId || cron.ownerScopeId !== actor.scopeId) return "The watch owner or scope changed.";
  if (cron.directMergeClaimed) return "This watch already attempted a direct merge. Check its status; do not retry.";
  if (!cron.watchKey) return "Only a PR watch can submit from a scheduled check.";
  if (cron.watchKey !== pullWatchKey(target)) return "The watch is for a different pull request.";
  if (!cron.watchSubmitSha) return "This watch is read-only.";
  if (cron.watchSubmitSha !== target.sha) return "The watch is for a different head.";
  const session = await watchSession(cron, sessions);
  if (!sessions || !session || !cron.sessionRef || !actor.threadRef)
    return "The original conversation is no longer available to this watch.";
  if (!(Date.now() < watchDeadline(cron, cron.createdAt)))
    return "The submission window expired or the watch predates retained interruption evidence. Reassess in live chat.";
  const live = await liveBrokerRun(runs, actor);
  if (!live) return "The watch run is no longer active.";
  const reason = fireHold(live);
  if (reason) return reason;
  const [latest] = await sessions.getItems(session, { messagesOnly: "user", limit: 1 });
  if (!latest) return "The original request is missing.";
  if (!(latest.createdAt < cron.createdAt))
    return "The original conversation has new instructions. Reassess in live chat.";
  if (!needsConsent) {
    const inputs = await signals.chatSignals(tenant, [live.id], [cron.sessionRef, actor.threadRef], {
      kind: "watch",
      cron,
      since: cron.createdAt,
    });
    return inputHold(inputs, cron.createdAt) ?? true;
  }
  if (!actor.personAuthority || actor.botActor || actor.externalSlack || actor.chatReplyRunId)
    return "Only the owner's scheduled check can recheck a personal reply.";
  if (
    latest.kind !== "UserMessage" ||
    !latest.turnId ||
    !samePerson(typedBy(latest), cron.owner) ||
    (latest.author != null && !samePerson(latest.author, cron.owner))
  )
    return "Return to live chat for a personal reply.";
  return {
    kind: "watch",
    cron,
    since: latest.createdAt,
    sessionId: session,
    threadRef: cron.sessionRef,
    replyId: latest.turnId,
    latestSeq: latest.seq,
  };
}
