import type { ProcessRegistry } from "../processes/process-registry.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Session } from "../types.ts";
import type { SandboxResource, SandboxResources } from "./sandbox-resources.ts";

const lastUse = (computer: SandboxResource): number => Date.parse(computer.usedAt ?? computer.createdAt);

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
  const stale = (computer: SandboxResource): boolean =>
    !computer.jobOnly &&
    !computer.swarmId &&
    computer.backingScopeId === `sandbox-${computer.id}` &&
    (computer.state === "ready" ||
      computer.state === "failed" ||
      (computer.state === "retired" && Boolean(computer.cleanupPending || computer.error))) &&
    clock() - lastUse(computer) >= deps.idleMs;
  const owners = async (computers: SandboxResource[]): Promise<Map<string, Session>> =>
    new Map(
      (await deps.sessions.getMany({ ids: computers.map(({ id }) => id), threadRefs: [] })).map((owner) => [
        owner.id,
        owner,
      ]),
    );
  return async () => {
    await deps.resources.eachTenantComputers(async (computers) => {
      const candidates = computers.filter(stale);
      if (!candidates.length) return;
      const known = await owners(candidates);
      const children = candidates.filter((computer) => ownComputerOf(known.get(computer.id), computer));
      if (!children.length) return;
      const busy = new Set((await deps.processes?.listLive())?.flatMap((job) => job.sandboxId ?? []));
      const idle = async (current: SandboxResource): Promise<boolean> => {
        const owner = (await owners([current])).get(current.id);
        if (!stale(current) || !ownComputerOf(owner, current) || busy.has(current.id)) return false;
        if (clock() - (owner.lastActivityAt ?? owner.createdAt) < deps.idleMs) return false;
        if ((await deps.runs.inFlightForThreads([owner.threadRef])).length) return false;
        const holders = await Promise.all((current.holders ?? []).map((runId) => deps.runs.get(runId)));
        return !holders.some((run) => run?.status === "pending" || run?.status === "running");
      };
      for (const computer of children)
        await deps.resources.retireIdleComputer(computer.id, idle).then(
          (retired) => {
            if (retired) console.log("%s", `[sandbox] retired idle subagent computer ${computer.id}`);
          },
          (error: unknown) => deps.onError(error, computer),
        );
    });
  };
}
