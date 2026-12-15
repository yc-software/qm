import { ownPrivateConversation } from "../directory/person.ts";
import { isSystemActor, parseScopeId, scopeId, type Destination, type ScopeId } from "../types.ts";
import type { CapabilityClaims } from "./capability-token.ts";

export interface SelfReadAudience {
  inOwnPrivate: boolean;
  roomScope?: ScopeId;
  internalRoom: boolean;
}

function internalDeliveryAudience(capability: CapabilityClaims): boolean {
  return (
    capability.internalAudience === true &&
    capability.audienceScopeId === capability.scopeId &&
    !capability.members?.some((member) => member.type !== "internal")
  );
}

export function automationAudienceScope(
  actorId: string,
  scope: ScopeId,
  destination: Destination | undefined,
): ScopeId | undefined {
  return !destination ||
    destination.audienceScopeId === scope ||
    ownPrivateConversation(actorId, scope, destination.audienceScopeId)
    ? scope
    : undefined;
}

export function audienceMismatch(
  actorId: string,
  scope: ScopeId,
  destination: Destination | undefined,
): string | undefined {
  if (!destination || automationAudienceScope(actorId, scope, destination)) return undefined;
  return `delivers to ${destination.type}:${destination.target} but lives in ${scope}`;
}

export function internalAudienceRefusal(operation: string, mismatch: string | undefined): string {
  const refusal = `${operation} requires an all-internal conversation`;
  return mismatch
    ? `${refusal}, and this run ${mismatch}, so it has none. Pointing its delivery at the conversation it lives in, or starting it from the conversation it delivers to, gives it one.`
    : refusal;
}

export function selfReadAudience(
  capability: CapabilityClaims | null | undefined,
  principalId: string,
): SelfReadAudience {
  if (!capability) return { inOwnPrivate: true, internalRoom: false };
  const internal = internalDeliveryAudience(capability);
  const audience = capability.audienceScopeId ?? capability.destination?.audienceScopeId;
  if (internal && ownPrivateConversation(principalId, capability.scopeId, audience)) {
    return { inOwnPrivate: true, internalRoom: false };
  }
  const ownSystemScope = internal && isSystemActor(principalId) && audience === scopeId("personal", principalId);
  const isRoom = audience !== undefined && parseScopeId(audience).kind !== "personal";
  const roomScope = isRoom || ownSystemScope ? audience : undefined;
  return {
    inOwnPrivate: false,
    ...(roomScope ? { roomScope } : {}),
    internalRoom: internal && isRoom,
  };
}
