import { meetingIdOf } from "../api/meeting-header.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { isSessionTurn } from "../core/turn-origin.ts";
import { ownerCronContext, type CronStore } from "../cron/cron-store.ts";
import { personKey, samePerson } from "../directory/person.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import type { OpeningChain, RunStore } from "../runs/run-store.ts";
import { cronIdOf, sessionOrigin, type SessionStore } from "../sessions/session-store.ts";
import { delegatedAuthorization } from "../sessions/session-syscalls.ts";
import { uiStateId, type UiStateStore } from "../surfaces/ui-state.ts";
import type { Tenant } from "../tenants/context.ts";
import { personalScope, type Session } from "../types.ts";
import { liveBrokerRun } from "./broker-chat-run.ts";

export const FULL_AUTONOMY_NOTE =
  "Full autonomy mode asks nobody for approval, and it never releases content the security screen blocked. Continue without that content.";

interface ModeDeps {
  featureFlags: Pick<FeatureFlagStore, "enabled">;
  uiState: Pick<UiStateStore, "get">;
}

export const fullAutonomyKey = (actorId: string): string => uiStateId(personKey(actorId), "auto-pilot:full-autonomy");

export async function autoPilotMode(deps: ModeDeps, actorId: string): Promise<"off" | "reviewed" | "full"> {
  if (!(await deps.featureFlags.enabled("auto_pilot", personalScope(actorId)))) return "off";
  return (await deps.uiState.get(fullAutonomyKey(actorId)))?.value === true ? "full" : "reviewed";
}

const carriesOthersWords = (threadRef: string): boolean =>
  meetingIdOf(threadRef) !== undefined || threadRef.startsWith("slack-account:");

function rootsOf(chain: Session[], known: Map<string, Session>) {
  const roots: Session[] = [];
  for (const session of chain) {
    const seen = new Set<string>();
    let root: Session | undefined = session;
    while (root?.parentSessionId && !seen.has(root.id)) {
      seen.add(root.id);
      root = known.get(root.parentSessionId);
    }
    if (!root || root.parentSessionId) return;
    roots.push(root);
  }
  return roots;
}

export async function fullAutonomyTurn(
  tenant: Tenant,
  turn: {
    personAuthority: boolean;
    automated: boolean;
    readOnly: boolean;
    posture: string;
    actorId: string;
    session: Session;
    startedBy: Session[];
  },
  deps: {
    sessions: Pick<SessionStore, "sameScopeAncestors">;
    runs: Pick<RunStore, "openingChain">;
    crons?: Pick<CronStore, "list">;
  },
): Promise<boolean> {
  if (!turn.personAuthority || turn.readOnly || turn.posture === "strict") return false;
  const cronIds = new Set<string>();
  const visited = new Set<string>();
  const chain = [turn.session, ...turn.startedBy];
  if (chain.some((session) => session.scopeId !== personalScope(turn.actorId))) return false;
  const children = chain.filter((session) => session.parentSessionId).map((session) => session.threadRef);
  const ancestors = children.length ? await deps.sessions.sameScopeAncestors([...new Set(children)]) : [];
  let roots = rootsOf(chain, new Map([...chain, ...ancestors].map((session) => [session.id, session])));
  let automated = turn.automated;
  let history: OpeningChain | undefined;
  for (;;) {
    if (!roots?.length) return false;
    for (const root of roots) {
      const origin = root.spawnMeta?.origin;
      if (origin?.kind === "automation" && origin.requireCronApprovals) return false;
      const cronId = cronIdOf(root.threadRef);
      if (cronId) cronIds.add(cronId);
      else if (sessionOrigin(root.threadRef) !== "conversation" || carriesOthersWords(root.threadRef)) return false;
    }
    const starter = roots.at(-1)!;
    if (!automated || cronIdOf(starter.threadRef)) break;
    if (visited.has(starter.id)) return false;
    visited.add(starter.id);
    const snapshot = (history ??= await deps.runs.openingChain(tenant, starter));
    const first = snapshot.openings.get(starter.threadRef);
    if (!first || first.actor.id !== turn.actorId) return false;
    if (!isSessionTurn(first)) break;
    const opening = await delegatedAuthorization(first, {
      runs: { get: async (id) => snapshot.runs.get(id) ?? null },
      sessions: {
        get: async (id) => snapshot.sessions.get(id) ?? null,
        getByThread: async (ref) => [...snapshot.sessions.values()].find((s) => s.threadRef === ref) ?? null,
      },
    });
    if (!opening || opening.readOnly || opening.startedBy.some((s) => s.scopeId !== personalScope(turn.actorId)))
      return false;
    roots = rootsOf(opening.startedBy, snapshot.sessions);
    automated = opening.origin.kind === "automation";
  }
  if (!cronIds.size) return true;
  const marked = (await deps.crons?.list([...cronIds]))?.filter(
    (cron) => cron.fullAutonomy === true && samePerson(turn.actorId, cron.owner) && ownerCronContext(cron),
  );
  return marked?.length === cronIds.size;
}

export const fullAutonomyCall = async (
  deps: ModeDeps & { runs?: Pick<RunStore, "get"> },
  claims: CapabilityClaims | null | undefined,
): Promise<boolean> =>
  claims?.fullAutonomy === true &&
  deps.runs !== undefined &&
  (await autoPilotMode(deps, claims.actorId)) === "full" &&
  (await liveBrokerRun(deps.runs, claims)) !== undefined;
