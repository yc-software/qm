import type { SessionStore } from "./session-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { Session, StopScope } from "../types.ts";
export async function sessionTreeWorking(
  sessions: Pick<SessionStore, "descendantsOf">,
  runs: Pick<RunStore, "activeForThreads">,
  root: Session,
): Promise<boolean> {
  const tree = await sameScopeTree(sessions, root);
  return (await runs.activeForThreads(tree.map((session) => session.threadRef))).size > 0;
}

export const sparesDescendants = (scope: StopScope | undefined): boolean => scope === "run" || scope === "session";

export async function runStopped(runs: Pick<RunStore, "stopLineage">, runId: string | undefined) {
  return runId ? stoppedIn(await runs.stopLineage([runId]), runId) : undefined;
}

export function stoppedIn(
  lineage: Awaited<ReturnType<RunStore["stopLineage"]>>,
  runId: string | undefined,
): "self" | "ancestor" | undefined {
  const seen = new Set<string>();
  let self = false;
  for (let current = runId; current;) {
    if (seen.has(current)) return "ancestor";
    seen.add(current);
    const run = lineage.get(current);
    if (current === runId) self = !run || run.stopped;
    else if (!run || (run.stopped && !sparesDescendants(run.scope))) return "ancestor";
    current = run?.parent ?? undefined;
  }
  return self ? "self" : undefined;
}

export async function sessionTreeRuns(
  sessions: Pick<SessionStore, "descendantsOf">,
  runs: Pick<RunStore, "inFlightForThreads">,
  root: Session,
): Promise<Run[]> {
  return (await readSessionTree({ sessions, runs }, root)).runs;
}

export async function readSessionTree(
  deps: { sessions: Pick<SessionStore, "descendantsOf">; runs: Pick<RunStore, "inFlightForThreads"> },
  root: Session,
) {
  const sessions = await sameScopeTree(deps.sessions, root);
  return { sessions, runs: await deps.runs.inFlightForThreads(sessions.map((session) => session.threadRef)) };
}

export async function sameScopeTree(sessions: Pick<SessionStore, "descendantsOf">, root: Session) {
  return [root, ...(await sameScopeDescendants(sessions, [root]))];
}

export async function sameScopeDescendants(sessions: Pick<SessionStore, "descendantsOf">, roots: Session[]) {
  const scopes = new Map(roots.map((r) => [r.id, r.scopeId]));
  const below = await sessions.descendantsOf([...scopes.keys()]);
  if (below.some((s) => s.id === s.rootId)) throw new Error("session parent cycle");
  return below.filter((s) => s.scopeId === scopes.get(s.rootId));
}
