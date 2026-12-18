import type { ResolutionService } from "./resolution-service.ts";
import { rosterAdmits, type CurrentScopeMembers, type ManagedGroupDirectory } from "./scope-membership.ts";
import { orgId } from "../config.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import { stoppableRoot } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { ScopeId, Session } from "../types.ts";
import { externalSlackRequestAllowed, type ExternalSlackPolicies } from "./external-slack.ts";
import { conversationScope } from "./resolution-service.ts";

export const ambientActorId = () => `system:ambient:${orgId()}`;

type WakeRequest = Pick<OrchestratorInput, "actor" | "conversation" | "surfaceOrigin" | "surface">;

export function withAmbientWakes(
  canWriteScope: (principalId: string, scope: ScopeId) => Promise<boolean>,
  policies: ExternalSlackPolicies = {},
) {
  return async (request: WakeRequest, scope: ScopeId): Promise<boolean> =>
    (request.actor.id === ambientActorId() &&
      request.surfaceOrigin?.audience === "internal" &&
      conversationScope(request.conversation, request.actor.id) === scope &&
      externalSlackRequestAllowed({ ...request, surface: request.surface ?? "" }, policies)) ||
    canWriteScope(request.actor.id, scope);
}

export async function ambientWakeReaches(
  sessions: Pick<SessionStore, "sameScopeAncestors">,
  request: WakeRequest,
  target: Session,
  from: Session,
): Promise<boolean> {
  if (request.actor.id !== ambientActorId() || target.id === from.id) return true;
  const root = async (session: Session) => {
    const found = session.parentSessionId ? await stoppableRoot(sessions, session) : session;
    if (!found) throw new Error(`session ${session.id} has no root in its scope (a parent cycle or a missing root)`);
    return found;
  };
  const [a, b] = await Promise.all([root(target), root(from)]);
  return a.id === b.id;
}

export function sessionRequestBatch({
  canWriteScope,
  policies,
  resolution,
  managedGroups,
  currentScopeMembers,
}: {
  canWriteScope: Parameters<typeof withAmbientWakes>[0];
  policies: ExternalSlackPolicies | undefined;
  resolution: Pick<ResolutionService, "scopeFor">;
  managedGroups: Pick<ManagedGroupDirectory, "version" | "recognizes">;
  currentScopeMembers: CurrentScopeMembers;
}) {
  const checks = new Map<string, Promise<boolean>>();
  const audiences = new Map<ScopeId, ReturnType<typeof currentScopeMembers>>();
  const versions = new Map<string, ReturnType<typeof managedGroups.version>>();
  const allowed = withAmbientWakes((actor, scope) => {
    const key = JSON.stringify([actor, scope]);
    if (!checks.has(key)) checks.set(key, canWriteScope(actor, scope));
    return checks.get(key)!;
  }, policies);
  return async (request: OrchestratorInput) => {
    const scope = resolution.scopeFor(request.conversation, request.actor);
    if (!(await allowed(request, scope))) throw new Error("session actor no longer has scope access");
    const ref = request.conversation.channelRef;
    if (request.conversation.kind !== "group" || !ref || !managedGroups.recognizes(ref)) return request;
    if (!versions.has(ref)) versions.set(ref, managedGroups.version(ref));
    const version = await versions.get(ref);
    if (!audiences.has(scope)) audiences.set(scope, currentScopeMembers(scope));
    const audience = await audiences.get(scope);
    if (
      !version ||
      !audience ||
      !rosterAdmits(
        audience.map((p) => p.id),
        request.actor.id,
        scope,
      )
    )
      throw new Error("session owner is no longer a member of this shared chat");
    return {
      ...request,
      scopeVersion: version,
      sessionParticipantIds: audience.map((p) => p.id),
      conversation: { ...request.conversation, audience, publishMembers: audience },
    };
  };
}
