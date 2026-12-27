import type { TurnRequest } from "../types.ts";

const GUEST_PREFIX = "guests:";

export function guestRef(ref: string): string {
  return `${GUEST_PREFIX}${ref}`;
}

export function inGuestNamespace(ref: string | undefined): boolean {
  return ref?.startsWith(GUEST_PREFIX) ?? false;
}

export function withoutGuestNamespace(ref: string): string {
  return inGuestNamespace(ref) ? ref.slice(GUEST_PREFIX.length) : ref;
}

export function guestAudience() {
  return {
    audience: "external" as const,
    guests: true as const,
    access: { companyDomains: [], companyTeamIds: [], serviceCredentials: [] },
  };
}

export function guestRequestAllowed(
  request: Pick<TurnRequest, "surfaceOrigin"> & {
    conversation: Pick<TurnRequest["conversation"], "kind" | "channelRef" | "threadRef">;
  },
): boolean {
  const origin = request.surfaceOrigin;
  if (origin?.audience !== "external" || !origin.guests) return false;
  const { companyDomains, companyTeamIds, serviceCredentials } = origin.access;
  const own = guestRef(`${origin.author.surface}:${origin.author.account}:`);
  return (
    request.conversation.kind !== "dm" &&
    origin.workspace === origin.author.account &&
    !companyDomains.length &&
    !companyTeamIds.length &&
    !serviceCredentials.length &&
    [request.conversation.channelRef, request.conversation.threadRef].every((ref) => !ref || ref.startsWith(own))
  );
}
