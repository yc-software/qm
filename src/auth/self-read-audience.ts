import { ownPrivateConversation, samePerson } from "../directory/person.ts";
import { isSystemActor, parseScopeId, scopeId, type ScopeId } from "../types.ts";
import type { CapabilityClaims } from "./capability-token.ts";

export interface SelfReadAudience {
  inOwnPrivate: boolean;
  roomScope?: ScopeId;
  internalRoom: boolean;
}

export function deliveredToRoomMember(
  capability: Pick<CapabilityClaims, "scopeId" | "audienceScopeId" | "destination" | "members">,
) {
  const home = parseScopeId(capability.scopeId).kind;
  const { kind, ref } = parseScopeId(capability.audienceScopeId ?? capability.destination?.audienceScopeId ?? "");
  return (
    (home === "channel" || home === "group") &&
    kind === "personal" &&
    capability.members?.some((member) => samePerson(member.id, ref)) === true
  );
}

function internalDeliveryAudience(capability: CapabilityClaims): boolean {
  return (
    capability.internalAudience === true &&
    (capability.audienceScopeId === capability.scopeId || deliveredToRoomMember(capability)) &&
    !capability.members?.some((member) => member.type !== "internal")
  );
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
  if (internal && deliveredToRoomMember(capability)) {
    return { inOwnPrivate: false, roomScope: capability.scopeId, internalRoom: true };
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
