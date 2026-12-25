import type { ProcessRegistry } from "../processes/process-registry.ts";
import { leaseLapsed, type RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Session } from "../types.ts";
import type { SandboxResource, SandboxResources } from "./sandbox-resources.ts";

const ownComputerOf = (owner: Session | undefined, computer: SandboxResource): owner is Session =>
  owner?.spawnMeta?.isolation?.mode === "sandbox" &&
  owner.spawnMeta.isolation.sandboxId === computer.id &&
  !owner.spawnMeta.persistent;

export function createChildComputerSweep(deps: {
  idleMs: number;
  resources: Pick<SandboxResources, "eachTenantComputers" | "retireIdleComputer">;
  sessions: Pick<SessionStore, "getMany">;
  runs: Pick<RunStore, "get" | "inFlightForThreads">;
  processes?: Pick<ProcessRegistry, "listLive">;
  onError: (error: unknown, computer: SandboxResource) => void;
  now?: () => number;
}): () => Promise<void> {
  const clock = deps.now ?? Date.now;
  const idleFor = (at: number): boolean => clock() - at >= deps.idleMs;
  const unfinished = (computer: SandboxResource): boolean =>
    computer.state === "retired" && Boolean(computer.cleanupPending || computer.error);
  const stale = (computer: SandboxResource): boolean =>
    !computer.jobOnly &&
    !computer.swarmId &&
    computer.backingScopeId === `sandbox-${computer.id}` &&
    (unfinished(computer) ||
      (["ready", "failed", "retired"].includes(computer.state) &&
        idleFor(Date.parse(computer.usedAt ?? computer.createdAt))));
  const owners = async (computers: SandboxResource[]): Promise<Map<string, Session>> =>
    new Map(
      (await deps.sessions.getMany({ ids: computers.map(({ id }) => id), threadRefs: [] })).map((owner) => [
        owner.id,
        owner,
      ]),
    );
  const quiet = (computer: SandboxResource, owner: Session | undefined): owner is Session =>
    ownComputerOf(owner, computer) && (unfinished(computer) || idleFor(owner.lastActivityAt ?? owner.createdAt));
  const unused = async (computer: SandboxResource, owner: Session): Promise<boolean> => {
    if ((await deps.runs.inFlightForThreads([owner.threadRef])).length) return false;
    if ((await deps.processes?.listLive())?.some((job) => job.sandboxId === computer.id)) return false;
    const holders = await Promise.all((computer.holders ?? []).map((runId) => deps.runs.get(runId)));
    return !holders.some((run) => run?.status === "running" && !leaseLapsed(run, clock()));
  };
  const idle = async (current: SandboxResource): Promise<boolean> => {
    const owner = (await owners([current])).get(current.id);
    if (!stale(current) || !quiet(current, owner)) return false;
    return current.state === "retired" || unused(current, owner);
  };
  return async () => {
    await deps.resources.eachTenantComputers(async (computers) => {
      const candidates = computers.filter(stale);
      if (!candidates.length) return;
      const known = await owners(candidates);
      for (const computer of candidates.filter((candidate) => quiet(candidate, known.get(candidate.id))))
        await deps.resources.retireIdleComputer(computer.id, idle).then(
          (retired) => {
            if (retired) console.log("%s", `[sandbox] retired idle subagent computer ${computer.id}`);
          },
          (error: unknown) => deps.onError(error, computer),
        );
    });
  };
}
