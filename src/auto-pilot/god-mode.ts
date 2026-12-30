import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import type { SessionOrigin } from "../sessions/session-store.ts";
import { personalScope } from "../types.ts";

export const GOD_MODE_NOTE =
  "God mode asks nobody for approval, and it never releases content the security screen blocked. Continue without that content.";

const GOD_MODE_ORIGINS: ReadonlySet<SessionOrigin | undefined> = new Set(["conversation", "cron", "monitor"]);

export const godModeEnabled = (flags: Pick<FeatureFlagStore, "enabled">, actorId: string): Promise<boolean> =>
  flags.enabled("auto_pilot_god_mode", personalScope(actorId));

export function godModeTurn(turn: {
  enabled: boolean;
  personAuthority: boolean;
  readOnly: boolean;
  posture: string;
  scopeId: string;
  actorId: string;
  origin: SessionOrigin | undefined;
}): boolean {
  return (
    turn.enabled &&
    turn.personAuthority &&
    !turn.readOnly &&
    turn.posture !== "strict" &&
    turn.scopeId === personalScope(turn.actorId) &&
    GOD_MODE_ORIGINS.has(turn.origin)
  );
}

export const godModeCall = async (
  flags: Pick<FeatureFlagStore, "enabled">,
  claims: Pick<CapabilityClaims, "godMode" | "actorId"> | null | undefined,
): Promise<boolean> => claims?.godMode === true && (await godModeEnabled(flags, claims.actorId));
