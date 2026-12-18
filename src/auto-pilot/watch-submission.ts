import type { CapabilityClaims } from "../auth/capability-token.ts";
import { hasPendingFire } from "../cron/cron-store.ts";
import { watchSession } from "../cron/watch.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Cron } from "../triggers/types.ts";
import type { MergeTarget } from "./merge-gate.ts";

export type WatchOrigin = { sessionId: string; replyId: string; latestSeq: number };

export async function watchSubmissionHold(
  cron: Cron | null,
  sessions: SessionStore | undefined,
  actor: CapabilityClaims,
  target: MergeTarget,
  needsConsent = false,
): Promise<true | string | WatchOrigin> {
  if (!cron || !hasPendingFire(cron)) return "The scheduled check is missing or stopped.";
  if (cron.owner !== actor.actorId || cron.ownerScopeId !== actor.scopeId) return "The watch owner or scope changed.";
  if (!cron.watchKey) return "Only a PR watch can submit from a scheduled check.";
  if (cron.watchKey !== `github.com/${target.owner}/${target.repo}#${target.number}`.toLowerCase())
    return "The watch is for a different pull request.";
  if (!cron.watchSubmitSha) return "This watch is read-only.";
  if (cron.watchSubmitSha !== target.sha) return "The watch is for a different head.";
  const session = await watchSession(cron, sessions);
  if (!sessions || !session) return "The original conversation is no longer available to this watch.";
  const [latest] = await sessions.getItems(session, { messagesOnly: "user", limit: 1 });
  if (!latest) return "The original request is missing.";
  if (cron.schedule.until !== undefined && Date.now() > cron.schedule.until) return "The submission window expired.";
  if (!(latest.createdAt < cron.createdAt))
    return "The original conversation has new instructions. Reassess in live chat.";
  if (!needsConsent) return true;
  if (!actor.personAuthority || actor.botActor || actor.externalSlack || actor.chatReplyRunId)
    return "Only the owner's scheduled check can recheck a personal reply.";
  if (latest.kind !== "UserMessage" || !latest.turnId) return "Return to live chat for a personal reply.";
  return { sessionId: session, replyId: latest.turnId, latestSeq: latest.seq };
}
