import type { CapabilityClaims } from "../auth/capability-token.ts";
import { hasPendingFire } from "../cron/cron-store.ts";
import { advanceNextFireAt } from "../cron/schedule.ts";
import { watchSession, type WatchWrite } from "../cron/watch.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Cron } from "../triggers/types.ts";
import type { SubmissionApproval } from "./merge-submission.ts";
import type { MergeTarget } from "./merge-gate.ts";
import { pullWatchKey } from "./pull-watch.ts";

export async function watchHold(
  cron: Cron | null,
  sessions: SessionStore | undefined,
  actor: CapabilityClaims,
  target: MergeTarget,
  mode?: WatchWrite,
): Promise<true | string> {
  if (!cron || !hasPendingFire(cron)) return "The scheduled check is missing or stopped.";
  if (cron.owner !== actor.actorId || cron.ownerScopeId !== actor.scopeId) return "The watch owner or scope changed.";
  if (cron.directMergeClaimed) return "This watch already attempted a direct merge. Check its status; do not retry.";
  if (!cron.watchKey) return "Only a PR watch can submit from a scheduled check.";
  if (cron.watchKey !== pullWatchKey(target)) return "The watch is for a different pull request.";
  if (!cron.watchSubmitSha) return "This watch is read-only.";
  if (cron.watchSubmitSha !== target.sha) return "The watch is for a different head.";
  const session = await watchSession(cron, sessions);
  if (!sessions || !session) return "The original conversation is no longer available to this watch.";
  if (cron.schedule.until !== undefined && Date.now() > cron.schedule.until) return "The submission window expired.";
  if (mode === "queue" && advanceNextFireAt(cron.schedule, Date.now()) === undefined)
    return "This is the watch's last run, so nothing could follow the merge queue.";
  return true;
}

export async function watchSubmissionHold(
  cron: Cron | null,
  sessions: SessionStore | undefined,
  actor: CapabilityClaims,
  target: MergeTarget,
  mode?: WatchWrite,
  approve?: SubmissionApproval,
): Promise<true | string> {
  const hold = await watchHold(cron, sessions, actor, target, mode);
  if (hold !== true) return hold;
  const newer = async () => {
    const session = await watchSession(cron!, sessions);
    const [latest] = session ? await sessions!.getItems(session, { messagesOnly: "user", limit: 1 }) : [];
    if (!latest) return "The original request is missing.";
    if (latest.createdAt >= cron!.createdAt)
      return "The original conversation has new instructions. Reassess in live chat.";
  };
  const changed = approve?.asked ? await newer() : undefined;
  if (changed) return changed;
  const approval = await approve?.check({ threadRef: cron!.sessionRef });
  if (approval && approval !== true && "refusal" in approval)
    return approval.refusal.reason ?? approval.refusal.message;
  if (approval === true && !approve!.asked) return true;
  const since = await newer();
  if (!since) return true;
  return approval && approval !== true ? `${since} ${approval.absent}` : since;
}
