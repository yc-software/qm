import { meetingIdOf } from "../api/meeting-header.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import { isSessionTurn } from "../core/turn-origin.ts";
import { ownerCronContext, type CronStore } from "../cron/cron-store.ts";
import { personKey, samePerson } from "../directory/person.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import type { RunStore } from "../runs/run-store.ts";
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

interface AutonomyTurn {
  personAuthority: boolean;
  readOnly: boolean;
  posture: string;
  actorId: string;
  session: Session;
  request: Pick<OrchestratorInput, "origin" | "surface" | "approval" | "continuesRunId">;
  delegated?:
    Pick<NonNullable<Awaited<ReturnType<typeof delegatedAuthorization>>>, "request" | "startedBy"> | undefined;
}

interface AutonomyDeps {
  sessions: Pick<SessionStore, "getMany" | "sameScopeAncestors">;
  runs: Pick<RunStore, "lineage">;
  crons?: Pick<CronStore, "list">;
}

const startsWork = ({ origin, surface, approval, continuesRunId }: AutonomyTurn["request"]): boolean =>
  surface === "cron" || (origin.kind === "human" && !approval && !continuesRunId);

async function workHistory(tenant: Tenant, runId: string, deps: AutonomyDeps) {
  const lineage = await deps.runs.lineage(tenant, runId);
  const sessions = await deps.sessions.getMany({
    ids: lineage.flatMap((run) => run.request.sessionSenderId ?? []),
    threadRefs: lineage.map((run) => run.sessionId),
  });
  const runs = new Map(lineage.map((run) => [run.id, run]));
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const byThread = new Map(sessions.map((session) => [session.threadRef, session]));
  return {
    runs: { get: async (id: string) => runs.get(id) ?? null },
    sessions: {
      get: async (id: string) => byId.get(id) ?? null,
      getByThread: async (ref: string) => byThread.get(ref) ?? null,
    },
  };
}

async function startingSessions(
  tenant: Tenant,
  turn: AutonomyTurn,
  deps: AutonomyDeps,
): Promise<Session[] | undefined> {
  const chain = [turn.session, ...(turn.delegated?.startedBy ?? [])];
  const seen = new Set<string>();
  let request = turn.delegated?.request ?? turn.request;
  let history: Awaited<ReturnType<typeof workHistory>> | undefined;
  for (;;) {
    if (request.origin.kind === "automation" && request.origin.requireCronApprovals) return;
    if (startsWork(request)) return chain;
    if (!request.continuesRunId || seen.has(request.continuesRunId)) return;
    seen.add(request.continuesRunId);
    history ??= await workHistory(tenant, request.continuesRunId, deps);
    const run = await history.runs.get(request.continuesRunId);
    const session = run && (await history.sessions.getByThread(run.sessionId));
    if (!session || !samePerson(run.request.actor.id, turn.actorId)) return;
    if (run.request.readOnly || run.request.botActor) return;
    chain.push(session);
    request = run.request;
    if (!isSessionTurn(run.request)) continue;
    const delegated = await delegatedAuthorization(run.request, history);
    if (!delegated || delegated.readOnly) return;
    chain.push(...delegated.startedBy);
    request = delegated.request;
  }
}

export async function fullAutonomyTurn(tenant: Tenant, turn: AutonomyTurn, deps: AutonomyDeps): Promise<boolean> {
  if (!turn.personAuthority || turn.readOnly || turn.posture === "strict") return false;
  const chain = await startingSessions(tenant, turn, deps);
  if (!chain || chain.some((session) => session.scopeId !== personalScope(turn.actorId))) return false;
  const children = chain.filter((session) => session.parentSessionId).map((session) => session.threadRef);
  const ancestors = children.length ? await deps.sessions.sameScopeAncestors([...new Set(children)]) : [];
  const known = new Map([...chain, ...ancestors].map((session) => [session.id, session]));
  const cronIds = new Set<string>();
  for (const session of chain) {
    const seen = new Set<string>();
    let root: Session | undefined = session;
    while (root?.parentSessionId && !seen.has(root.id)) {
      seen.add(root.id);
      root = known.get(root.parentSessionId);
    }
    if (!root || root.parentSessionId) return false;
    const origin = root.spawnMeta?.origin;
    if (origin?.kind === "automation" && origin.requireCronApprovals) return false;
    const cronId = cronIdOf(root.threadRef);
    if (cronId) cronIds.add(cronId);
    else if (sessionOrigin(root.threadRef) !== "conversation" || carriesOthersWords(root.threadRef)) return false;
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
