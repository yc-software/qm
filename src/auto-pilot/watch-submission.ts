import type { ServerDeps } from "../api/deps.ts";
import type { Tenant } from "../tenants/context.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { hasPendingFire } from "../cron/cron-store.ts";
import { watchSession, watchWriteHold, type WatchWrite } from "../cron/watch.ts";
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
  const closed = watchWriteHold(cron, mode, Date.now());
  if (closed) return closed;
  const [latest] = await sessions.getItems(session, { messagesOnly: "user", limit: 1 });
  if (!latest) return "The original request is missing.";
  if (latest.createdAt >= cron.createdAt)
    return "The original conversation has new instructions. Reassess in live chat.";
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
  const check = () => watchHold(cron, sessions, actor, target, mode);
  const hold = await check();
  if (hold !== true || !approve) return hold;
  const approval = await approve({ threadRef: cron!.sessionRef, check });
  if (approval === true) return true;
  return "refusal" in approval ? (approval.refusal.reason ?? approval.refusal.message) : check();
}

export async function admitWatchedMerge(
  tenant: Tenant,
  { crons, sessions, mergeQuestions }: Pick<ServerDeps, "crons" | "sessions" | "mergeQuestions">,
  watch: Cron | null,
  actor: CapabilityClaims,
  target: MergeTarget,
  mode: WatchWrite,
  approve?: SubmissionApproval,
): Promise<true | string> {
  const hold = await watchSubmissionHold(watch, sessions, actor, target, mode, approve);
  if (hold !== true) return hold;
  if (await crons.admitWatchWrite(watch!, mode)) return true;
  if (approve && actor.runId) await mergeQuestions?.release(tenant, actor.runId, target);
  return "Watch changed, already attempted, or lacks queue follow-up. Check status; do not retry.";
}
