import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { CronStore } from "../cron/cron-store.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { cronIdOf, sessionOrigin, type SessionStore } from "../sessions/session-store.ts";
import { stoppableRoot } from "../sessions/session-syscalls.ts";
import { personalScope, type Session } from "../types.ts";

export const GOD_MODE_NOTE =
  "God mode asks nobody for approval, and it never releases content the security screen blocked. Continue without that content.";

type Flags = Pick<FeatureFlagStore, "enabledFor">;

export async function autoPilotMode(flags: Flags, actorId: string): Promise<"off" | "reviewed" | "god"> {
  const enabled = await flags.enabledFor(personalScope(actorId));
  if (enabled.has("auto_pilot_god_mode")) return "god";
  return enabled.has("auto_pilot") ? "reviewed" : "off";
}

export async function godModeTurn(
  turn: {
    personAuthority: boolean;
    readOnly: boolean;
    posture: string;
    actorId: string;
    session: Session;
    startedBy?: string;
  },
  deps: {
    sessions: Pick<SessionStore, "getByThread" | "sameScopeAncestors">;
    crons?: Pick<CronStore, "get">;
  },
): Promise<boolean> {
  if (!turn.personAuthority || turn.readOnly || turn.posture === "strict") return false;
  const startedInGodMode = async (session: Session | null) => {
    if (session?.scopeId !== personalScope(turn.actorId)) return false;
    const root = session.parentSessionId ? await stoppableRoot(deps.sessions, session) : session;
    if (!root) return false;
    const cronId = cronIdOf(root.threadRef);
    if (cronId) return (await deps.crons?.get(cronId))?.godMode === true;
    return sessionOrigin(root.threadRef) === "conversation";
  };
  return (
    (await startedInGodMode(turn.session)) &&
    (!turn.startedBy || (await startedInGodMode(await deps.sessions.getByThread(turn.startedBy))))
  );
}

export const godModeCall = async (
  flags: Flags,
  claims: Pick<CapabilityClaims, "godMode" | "actorId"> | null | undefined,
): Promise<boolean> => claims?.godMode === true && (await autoPilotMode(flags, claims.actorId)) === "god";
