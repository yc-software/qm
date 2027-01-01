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

type Work = Pick<OrchestratorInput, "origin" | "surface" | "approval" | "continuesRunId">;

interface AutonomyTurn {
  personAuthority: boolean;
  readOnly: boolean;
  posture: string;
  actorId: string;
  session: Session;
  request: Work & Pick<OrchestratorInput, "delegatingRunId" | "requireApprovals">;
  delegated?:
    Pick<NonNullable<Awaited<ReturnType<typeof delegatedAuthorization>>>, "request" | "startedBy"> | undefined;
}

interface AutonomyDeps {
  sessions: Pick<SessionStore, "getMany" | "sameScopeAncestors">;
  runs: Pick<RunStore, "lineage">;
  crons?: Pick<CronStore, "list">;
}

const startsWork = ({ origin, surface, approval, continuesRunId }: Work): boolean =>
  surface === "cron" || (origin.kind === "human" && !approval && !continuesRunId);

async function workHistory(tenant: Tenant, runIds: readonly string[], deps: AutonomyDeps) {
  const lineage = await deps.runs.lineage(tenant, runIds);
  const sessions = await deps.sessions.getMany({
    ids: lineage.flatMap((run) => run.request.sessionSenderId ?? []),
    threadRefs: lineage.map((run) => run.sessionId),
  });
  const runs = new Map(lineage.map((run) => [run.id, run]));
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const byThread = new Map(sessions.map((session) => [session.threadRef, session]));
  return {
    requireApprovals: lineage.some((run) => run.request.requireApprovals),
    runs: { get: async (id: string) => runs.get(id) ?? null },
    sessions: {
      get: async (id: string) => byId.get(id) ?? null,
      getByThread: async (ref: string) => byThread.get(ref) ?? null,
    },
  };
}

async function traceWork(
  actorId: string,
  work: Work,
  history: Awaited<ReturnType<typeof workHistory>> | undefined,
): Promise<Session[] | undefined> {
  const sessions: Session[] = [];
  const seen = new Set<string>();
  let request = work;
  for (;;) {
    if (request.origin.kind === "automation" && request.origin.requireCronApprovals) return;
    if (startsWork(request)) return sessions;
    if (!history || !request.continuesRunId || seen.has(request.continuesRunId)) return;
    seen.add(request.continuesRunId);
    const run = await history.runs.get(request.continuesRunId);
    const session = run && (await history.sessions.getByThread(run.sessionId));
    if (!session || !samePerson(run.request.actor.id, actorId)) return;
    if (run.request.readOnly || run.request.botActor) return;
    sessions.push(session);
    request = run.request;
    if (!isSessionTurn(run.request)) continue;
    const delegated = await delegatedAuthorization(run.request, history);
    if (!delegated || delegated.readOnly) return;
    sessions.push(...delegated.startedBy);
    request = delegated.request;
  }
}

async function ownWork(
  tenant: Tenant,
  actorId: string,
  work: readonly Work[],
  cameFrom: readonly (string | undefined)[],
  startedBy: readonly Session[],
  deps: AutonomyDeps,
): Promise<boolean> {
  const runIds = cameFrom.flatMap((runId) => runId ?? []);
  const history = runIds.length ? await workHistory(tenant, runIds, deps) : undefined;
  if (history?.requireApprovals) return false;
  const chain = [...startedBy];
  for (const item of work) {
    const traced = await traceWork(actorId, item, history);
    if (!traced) return false;
    chain.push(...traced);
  }
  if (chain.some((session) => session.scopeId !== personalScope(actorId))) return false;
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
    (cron) => cron.fullAutonomy === true && samePerson(actorId, cron.owner) && ownerCronContext(cron),
  );
  return marked?.length === cronIds.size;
}

export async function fullAutonomyTurn(tenant: Tenant, turn: AutonomyTurn, deps: AutonomyDeps): Promise<boolean> {
  const { request, delegated } = turn;
  if (!turn.personAuthority || turn.readOnly || turn.posture === "strict" || request.requireApprovals) return false;
  const cameFrom = [request.continuesRunId, request.delegatingRunId];
  const startedBy = [turn.session, ...(delegated?.startedBy ?? [])];
  return ownWork(tenant, turn.actorId, [delegated?.request ?? request], cameFrom, startedBy, deps);
}

export function createTurnAutonomy(
  tenant: Tenant,
  turn: {
    on: boolean;
    actorId: string;
    scopeId: string;
    input: Pick<OrchestratorInput, "requireApprovals" | "runId" | "runLeaseToken">;
    readMode: () => Promise<string>;
  },
  deps: AutonomyDeps & { runs: Pick<RunStore, "rehome"> },
) {
  const live = { on: turn.on };
  return {
    live,
    async refresh(): Promise<string | undefined> {
      const mode = await turn.readMode();
      live.on = mode === "full" && !turn.input.requireApprovals;
      return live.on ? FULL_AUTONOMY_NOTE : undefined;
    },
    async takeIn(senderRunIds: readonly (string | undefined)[]): Promise<void> {
      if (turn.input.requireApprovals || !senderRunIds.length || turn.scopeId !== personalScope(turn.actorId)) return;
      const work = senderRunIds.map((continuesRunId): Work => ({ origin: { kind: "automation" }, continuesRunId }));
      if (await ownWork(tenant, turn.actorId, work, senderRunIds, [], deps)) return;
      const { runId, runLeaseToken } = turn.input;
      if (runId && !(await deps.runs.rehome(tenant, runId, runLeaseToken ?? "", { requireApprovals: true })))
        throw new Error("this run no longer holds its lease, so the message was not taken in");
      turn.input.requireApprovals = true;
      live.on = false;
    },
  };
}

export const fullAutonomyCall = async (
  deps: ModeDeps & { runs?: Pick<RunStore, "get"> },
  claims: CapabilityClaims | null | undefined,
): Promise<boolean> => {
  if (claims?.fullAutonomy !== true || !deps.runs || (await autoPilotMode(deps, claims.actorId)) !== "full")
    return false;
  const run = await liveBrokerRun(deps.runs, claims);
  return run !== undefined && !run.request.requireApprovals;
};

export const schedulesFullAutonomy = async (
  runs: Pick<RunStore, "get">,
  claims: Pick<CapabilityClaims, "runId">,
): Promise<boolean> => {
  const run = claims.runId ? await runs.get(claims.runId) : null;
  return !!run && !run.request.requireApprovals;
};
