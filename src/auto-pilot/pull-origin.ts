import type { ServerDeps } from "../api/deps.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { verifiedWatchSession } from "../cron/watch.ts";
import { cronIdOf } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import type { ReviewedTarget } from "./merge-gate.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";

const originKey = (id: string) => `chat-pr-origin:${id}`;

export function recordPullOrigin(
  tenant: Tenant,
  questions: MergeQuestionStore,
  target: ReviewedTarget,
  id: string,
  actorId: string,
  sessionId: string,
) {
  return questions.record(tenant, {
    ...target,
    owner: target.owner.toLowerCase(),
    repo: target.repo.toLowerCase(),
    key: originKey(id),
    actorId,
    threadRef: sessionId,
  });
}

export async function createdInConversation(
  tenant: Tenant,
  deps: Pick<ServerDeps, "crons" | "sessions" | "mergeQuestions">,
  claims: CapabilityClaims,
  target: ReviewedTarget,
  id: string,
) {
  if (!deps.mergeQuestions || !claims.threadRef) return false;
  const cron = cronIdOf(claims.threadRef);
  const sessionRef = cron ? (await deps.crons.get(cron))?.sessionRef : claims.threadRef;
  const origin = { sessionRef, ownerScopeId: claims.scopeId, owner: claims.actorId };
  const session = await verifiedWatchSession(origin, deps.sessions);
  if (!session) return false;
  const receipt = await deps.mergeQuestions.matches(
    tenant,
    { ...target, key: originKey(id), actorId: claims.actorId, threadRef: session },
    Date.now(),
  );
  if (typeof receipt === "string") {
    swallow("auto-pilot: PR origin mismatch", receipt);
    return false;
  }
  return receipt !== null;
}
