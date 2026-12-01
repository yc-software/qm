import { candidateDestination, type Destination } from "../types.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

export function resolveCapabilityDestination(
  cap: CapabilityClaims,
  destinationKey: string | undefined,
): { ok: true; destination: Destination | undefined } | { ok: false } {
  if (destinationKey !== undefined) {
    const chosen = cap.destinations?.find((d) => d.key === destinationKey);
    return chosen ? { ok: true, destination: candidateDestination(chosen) } : { ok: false };
  }
  const def = cap.destinations?.find((d) => d.key === cap.defaultDestinationKey);
  if (def) return { ok: true, destination: candidateDestination(def) };
  if (!cap.destination) return { ok: true, destination: undefined };
  const { persona: _worn, project: _from, ...stored } = cap.destination;
  return { ok: true, destination: stored };
}
