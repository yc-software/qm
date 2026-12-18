import type { CapabilityClaims } from "../auth/capability-token.ts";
import { watchSession } from "../cron/watch.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Cron } from "../triggers/types.ts";
import type { MergeTarget } from "./merge-gate.ts";

export async function watchSubmissionHold(
  cron: Cron | null,
  sessions: SessionStore | undefined,
  actor: CapabilityClaims,
  target: MergeTarget,
): Promise<true | string> {
  if (!cron || !cron.enabled || cron.archived) return "The scheduled check is missing or stopped.";
  if (cron.owner !== actor.actorId || cron.ownerScopeId !== actor.scopeId) return "The watch owner or scope changed.";
  if (!cron.watchKey) return "Only a PR watch can submit from a scheduled check.";
  if (cron.watchKey !== `github.com/${target.owner}/${target.repo}#${target.number}`.toLowerCase())
    return "The watch is for a different pull request.";
  const session = await watchSession(cron, sessions);
  if (!sessions || !session) return "The original conversation is no longer available to this watch.";
  const [latest] = await sessions.getItems(session, { messagesOnly: "user", limit: 1 });
  if (!latest) return "The original request is missing.";
  return latest.createdAt < cron.createdAt || "The original conversation has new instructions. Reassess in live chat.";
}
