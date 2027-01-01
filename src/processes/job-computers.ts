import type { ProcessSandbox, Sandbox, SandboxHandle } from "../sandbox/sandbox.ts";
import {
  assertBotMayUseComputer,
  botMayUseComputers,
  SandboxAccessError,
  type SandboxResources,
} from "../sandbox/sandbox-resources.ts";
import type { SwarmService } from "../swarms/swarm-service.ts";
import { claimThenLoad, inTenant, type ClaimedRow } from "../tenants/claim.ts";
import { withTimeout } from "../util/async.ts";
import { reportFailureAs } from "../util/errors.ts";
import type { ProcessRecord, ProcessRegistry } from "./process-registry.ts";
import { markEnded, reconcileProcesses } from "./reconcile.ts";

const STARTUP_GRACE_MS = 2 * 60_000;
const PROVISION_LIMIT_MS = 15 * 60_000;
const RETRY_EVERY_MS = 5 * 60_000;

const live = (job: ProcessRecord): boolean => job.status === "running" || Boolean(job.credentialsPending);

export function claimBarredBotJobs(deps: {
  processes: Pick<ProcessRegistry, "claimLiveBotJobs" | "getMany">;
  resources: Pick<SandboxResources, "get" | "getMany" | "resolve">;
  swarms: Pick<SwarmService, "botComputerRule"> | undefined;
}): Promise<ClaimedRow[]> {
  return claimThenLoad(deps.processes.claimLiveBotJobs, async (ids, tenant) => {
    const reads = new Map<string, Promise<boolean>>();
    const once = (key: unknown[], read: () => Promise<boolean>): Promise<boolean> => {
      const id = JSON.stringify(key);
      const known = reads.get(id) ?? read();
      reads.set(id, known);
      return known;
    };
    const jobs = (await deps.processes.getMany(tenant, ids)).filter(
      (job): job is ProcessRecord & { botActor: string } => Boolean(job.botActor),
    );
    const sandboxIds = new Set(jobs.flatMap((job) => job.sandboxId ?? []));
    const computers = new Map(
      (await deps.resources.getMany([...sandboxIds])).map((computer) => [computer.id, computer]),
    );
    const swarmRule = await deps.swarms?.botComputerRule([
      ...new Set([...computers.values()].flatMap((computer) => computer.swarmId ?? [])),
    ]);
    const resources = {
      get: async (id: string) => computers.get(id) ?? deps.resources.get(id),
      resolve: deps.resources.resolve,
    };
    const barred = (job: ProcessRecord & { botActor: string }): Promise<boolean> =>
      once(["computer", job.scopeId, job.sandboxId, job.botActor], () =>
        assertBotMayUseComputer(
          resources,
          job.scopeId,
          job.sandboxId,
          botMayUseComputers(swarmRule, { actorId: job.botActor, threadRef: "", sessionId: "" }),
        ).then(
          () => false,
          (error: unknown) => {
            if (error instanceof SandboxAccessError) return true;
            throw error;
          },
        ),
      );
    const stops = await Promise.all(jobs.map(async (job) => ((await barred(job)) ? [{ id: job.processId }] : [])));
    return stops.flat();
  });
}

export function createJobWarmSweep(deps: {
  claimTenants: () => Promise<ClaimedRow[]>;
  resources: Pick<SandboxResources, "getMany">;
  sandbox: Sandbox;
  processes: Pick<ProcessRegistry, "listLive" | "markStatus">;
  warmEveryMs: (backend: string) => number;
  now?: () => number;
}): () => Promise<void> {
  const clock = deps.now ?? Date.now;
  let contactedAt = new Map<string, number>();
  return async () => {
    const now = clock();
    const contacts = new Map<string, number>();
    const keepWarm = async () => {
      const jobs = Map.groupBy(await deps.processes.listLive(now), (job) => job.sandboxId ?? "");
      const computers = jobs.size ? await deps.resources.getMany([...jobs.keys()]) : [];
      const contact = async ({ id, backend, ownerScopeId }: (typeof computers)[number]) => {
        const running = jobs.get(id)!;
        const every = deps.warmEveryMs(backend);
        const last = Math.max(contactedAt.get(id) ?? 0, ...running.map((job) => job.startedAt));
        contacts.set(id, now - last < every ? last : now);
        if (now - last < every) return;
        const found = await withTimeout(
          () => deps.sandbox.peekProcesses!(ownerScopeId, id),
          every,
          "background jobs: contact",
        );
        await markEnded(
          deps.processes,
          running.filter((job) => !job.credentialsPending),
          found,
        );
      };
      await Promise.all(
        computers.map((computer) =>
          contact(computer).catch(reportFailureAs("background jobs: keep computer awake", undefined, computer.id)),
        ),
      );
    };
    await Promise.all(
      (await deps.claimTenants()).map(({ tenantId }) =>
        inTenant(tenantId, keepWarm).catch(reportFailureAs("background jobs: keep awake", undefined, tenantId)),
      ),
    );
    contactedAt = contacts;
  };
}

export function createJobComputerSweep(deps: {
  resources: Pick<SandboxResources, "eachJobComputer" | "retireJobComputer">;
  sandbox: ProcessSandbox;
  processes: ProcessRegistry;
  finish: (handle: SandboxHandle, processId: string) => Promise<void>;
  onError: (error: unknown, scopeId: string) => void;
  now?: () => number;
}): () => Promise<void> {
  const attemptedAt = new Map<string, number>();
  const emptySince = new Map<string, number>();
  const clock = deps.now ?? Date.now;
  return async () => {
    const now = clock();
    await deps.resources.eachJobComputer(async (computer) => {
      try {
        const retire = async () => {
          await deps.resources.retireJobComputer(computer.id, computer.state);
          attemptedAt.delete(computer.id);
          emptySince.delete(computer.id);
        };
        const throttled = now - (attemptedAt.get(computer.id) ?? 0) < RETRY_EVERY_MS;
        if (computer.state === "provisioning") {
          if (now - Date.parse(computer.createdAt) < PROVISION_LIMIT_MS || throttled) return;
          attemptedAt.set(computer.id, now);
          await retire();
          return;
        }
        if (computer.state === "retired" || computer.error) {
          if (throttled) return;
          attemptedAt.set(computer.id, now);
          await retire();
          return;
        }
        const jobs = async () =>
          (await deps.processes.listByScope(computer.ownerScopeId)).filter((job) => job.sandboxId === computer.id);
        let current = await jobs();
        if (!current.length) {
          const since = emptySince.get(computer.id) ?? now;
          emptySince.set(computer.id, since);
          if (now - since < STARTUP_GRACE_MS) return;
        }
        if (current.some(live)) {
          emptySince.delete(computer.id);
          if (throttled) return;
          attemptedAt.set(computer.id, now);
          const handle = await deps.sandbox.provision(computer.ownerScopeId, {
            sandboxId: computer.id,
          });
          try {
            await reconcileProcesses(deps.sandbox, handle, deps.processes, computer.ownerScopeId, deps.finish);
          } finally {
            await deps.sandbox
              .teardown(handle, { keepWarm: true })
              .catch((error: unknown) => deps.onError(error, computer.ownerScopeId));
          }
          current = await jobs();
          if (current.some(live)) return;
        }
        attemptedAt.set(computer.id, now);
        await retire();
      } catch (error) {
        deps.onError(error, computer.ownerScopeId);
      }
    });
  };
}
