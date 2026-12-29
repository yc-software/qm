import type { CapabilityClaims } from "../auth/capability-token.ts";
import { hasPendingFire } from "../cron/cron-store.ts";
import { advanceNextFireAt } from "../cron/schedule.ts";
import { watchSession, type WatchWrite } from "../cron/watch.ts";
import type { RunSignalStore } from "../runs/run-signal-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Cron } from "../triggers/types.ts";
import { NO_UP_FRONT_REQUEST, type chatMergeConsent } from "./merge-consent.ts";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import { pullWatchKey } from "./pull-watch.ts";

export async function watchSubmissionHold(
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

export async function scheduledMergeHold(
  tenant: Tenant,
  deps: Parameters<typeof conversationChanged>[1],
  cron: Cron | null,
  actor: CapabilityClaims,
  target: ReviewedTarget,
  mode: WatchWrite,
  approve?: () => ReturnType<typeof chatMergeConsent>,
): Promise<true | string> {
  const hold = await watchSubmissionHold(cron, deps.sessions, actor, target, mode);
  if (hold !== true) return hold;
  const decision = await approve?.();
  if (decision && !("refusal" in decision && decision.refusal.error === NO_UP_FRONT_REQUEST)) {
    const approved = "consent" in decision ? await decision.consent(target) : decision;
    return approved === true || (approved.refusal.reason ?? approved.refusal.message);
  }
  const changed = await conversationChanged(tenant, deps, cron!);
  return changed ? [changed, decision?.refusal.message].filter(Boolean).join(" ") : true;
}

export async function conversationChanged(
  tenant: Tenant,
  { sessions, signals }: { sessions: SessionStore; signals: Pick<RunSignalStore, "chatSignals"> },
  cron: Cron,
) {
  const session = await watchSession(cron, sessions);
  const [latest] = session ? await sessions.getItems(session, { messagesOnly: "user", limit: 1 }) : [];
  if (!latest) return "The original request is missing.";
  const turn = latest.turnId ?? "";
  const inputs = await signals.chatSignals(tenant, [turn, turn], [cron.sessionRef!, cron.sessionRef!]);
  if ([latest, ...inputs].some((said) => said.createdAt >= cron.createdAt))
    return "The original conversation has new instructions. Reassess in live chat.";
}
