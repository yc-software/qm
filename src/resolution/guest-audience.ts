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
  request: Pick<TurnRequest, "surfaceOrigin" | "surface"> & {
    conversation: Pick<TurnRequest["conversation"], "kind" | "channelRef" | "threadRef">;
  },
): boolean {
  const origin = request.surfaceOrigin;
  if (origin?.audience !== "external" || !origin.guests) return false;
  const { companyDomains, companyTeamIds, serviceCredentials } = origin.access;
  const own = guestRef(`${origin.author.surface}:${origin.author.account}:`);
  const { kind, channelRef, threadRef } = request.conversation;
  return (
    kind !== "dm" &&
    origin.workspace === origin.author.account &&
    !companyDomains.length &&
    !companyTeamIds.length &&
    !serviceCredentials.length &&
    (!channelRef || channelRef.startsWith(own)) &&
    (threadRef.startsWith(own) ||
      (request.surface === "cron" && kind === "group" && !!channelRef && threadRef.startsWith("cron:")))
  );
}
