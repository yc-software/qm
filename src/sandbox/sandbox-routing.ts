import { SANDBOX_BACKEND_NAMES } from "../../cli/src/sandbox-providers.ts";
import type { SandboxResource, SandboxResources } from "./sandbox-resources.ts";
import { RUN_TAG_ENV, takeLoadSample, withLoadProbe, type LoadSample } from "./load-probe.ts";
import { traceElapsed } from "../../plugins/chassis/src/error-reporting.ts";
import { bootTenant, tenancyBooted } from "../tenants/boot.ts";
import { boundTenant } from "../tenants/context.ts";
import { createSecretValueMasker, maskExecutionError } from "../security/secret-masking.ts";
import type { ScopeId } from "../types.ts";
import { swallow, swallowAs } from "../util/errors.ts";
import {
  CapabilityUnsupportedError,
  SandboxProvisionCleanupError,
  supportsBlobStaging,
  supportsProcessSessions,
  type AgentComputerProfile,
  type AgentComputerSpec,
  type ExecOptions,
  type ExecResult,
  type ProvisionOptions,
  type Sandbox,
  type SandboxHandle,
  type StageOptions,
  type StartProcessOptions,
  type TeardownOptions,
} from "./sandbox.ts";

const PRESSURE_RECORD_FULL60 = 75;
const PRESSURE_CLEAR_FULL60 = 40;
const LOAD_WRITE_INTERVAL_MS = 10_000;

const tagged = (handle: SandboxHandle, o?: StartProcessOptions): StartProcessOptions | undefined =>
  handle.runId ? { ...o, env: { ...o?.env, [RUN_TAG_ENV]: handle.runId } } : o;

const createdSize = (
  sample: LoadSample,
  record: Pick<SandboxResource, "memoryGb" | "spec">,
  live: AgentComputerSpec | undefined,
): LoadSample => ({
  ...sample,
  memTotalMb:
    (record.memoryGb ? record.memoryGb * 1024 : (record.spec?.memoryMb ?? live?.memoryMb)) || sample.memTotalMb,
  diskTotalGb: record.spec?.diskGb || live?.diskGb || sample.diskTotalGb,
});

export type SandboxBackendName = (typeof SANDBOX_BACKEND_NAMES)[number];

export type SandboxBackends = Record<string, Sandbox>;

export class NoDefaultSandboxError extends Error {
  constructor() {
    super(
      "this scope has no default sandbox; get one as the sandbox tool describes, then retry before reporting blocked",
    );
  }
}

export interface RoutingSandboxOptions {
  backends: SandboxBackends;
  defaultBackend: SandboxBackendName;
  resources: SandboxResources;
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

const TENANT_SEPARATED: ReadonlySet<string> = new Set<SandboxBackendName>([
  "sprites",
  "modal",
  "superserve",
  "local",
  "aws",
]);

export function tenantMayUse(name: string): boolean {
  if (TENANT_SEPARATED.has(name) || !tenancyBooted()) return true;
  const tenant = boundTenant();
  const boot = bootTenant();
  return boot !== undefined && (tenant === undefined || tenant === boot);
}

export function requireTenantSeparation(name: string): void {
  if (!tenantMayUse(name))
    throw new Error(`sandbox backend ${name} does not keep tenants apart; only a single-tenant deployment can use it`);
}

export function createSandboxRouter(opts: RoutingSandboxOptions): Sandbox {
  const { backends, resources, defaultBackend } = opts;
  const fallback = ((): Sandbox => {
    const s = backends[defaultBackend];
    if (!s) throw new Error(`sandbox router: default backend ${defaultBackend} is not constructed`);
    return s;
  })();

  const backendFor = (name: string): Sandbox => {
    requireTenantSeparation(name);
    const sandbox = backends[name];
    if (!sandbox) throw new Error(`sandbox backend unavailable: ${name}; refusing to use a substitute computer`);
    return sandbox;
  };

  const forHandle = (handle: SandboxHandle): Sandbox => backendFor(handle.backend ?? defaultBackend);

  const useHandle = async <T>(
    handle: SandboxHandle,
    action: () => Promise<T>,
    lock?: "shared" | "exclusive",
  ): Promise<T> => {
    try {
      return await (handle.resourceId
        ? resources.use({ id: handle.resourceId, backend: handle.backend ?? defaultBackend }, action, lock)
        : action());
    } catch (error) {
      throw maskExecutionError(error, createSecretValueMasker(handle.env));
    }
  };

  const resourceFor = (scopeId: string, sandboxId: string | undefined) =>
    sandboxId !== undefined ? resources.get(sandboxId) : resources.resolve(scopeId);

  async function computerTarget(scopeId: string, sandboxId?: string) {
    const resource = await resourceFor(scopeId, sandboxId);
    if (!resource) throw new NoDefaultSandboxError();
    return {
      sandbox: backendFor(resource.backend),
      scopeId: resource.backingScopeId,
      resource,
    };
  }

  const pressureEpisodes = new Set<string>();
  const loadWrites = new Map<string, number>();
  const notePressure = (resourceId: string, handle: SandboxHandle, sample: LoadSample): void => {
    const io = sample.ioFull60;
    if (io !== null && io >= PRESSURE_RECORD_FULL60 && !pressureEpisodes.has(resourceId)) {
      pressureEpisodes.add(resourceId);
      opts.onError?.({
        category: "agent_computer",
        code: "io_pressure_high",
        message: `sandbox ${resourceId} (${handle.backend ?? defaultBackend}): io pressure full avg60=${io}% (load ${sample.load1}) — disk-bound work is stalling`,
        ...(handle.scopeId ? { scopeLabel: handle.scopeId } : {}),
      });
    } else if (io === null || io < PRESSURE_CLEAR_FULL60) {
      pressureEpisodes.delete(resourceId);
    }
  };

  const reportedGaps = new Set<string>();
  const requireCap = <K extends keyof Sandbox>(
    s: Sandbox,
    cap: K,
    scopeLabel?: string,
  ): Sandbox & Required<Pick<Sandbox, K>> => {
    if (typeof s[cap] !== "function") {
      const refusal = new CapabilityUnsupportedError(s.profile.backend, String(cap));
      const gap = `${s.profile.backend}:${String(cap)}`;
      if (!reportedGaps.has(gap)) {
        reportedGaps.add(gap);
        try {
          opts.onError?.({
            category: "sandbox_routing",
            code: "capability_unsupported",
            message: refusal.message,
            ...(scopeLabel ? { scopeLabel } : {}),
          });
        } catch (e) {
          swallow("sandbox routing: capability gap report", e);
        }
      }
      throw refusal;
    }
    return s as Sandbox & Required<Pick<Sandbox, K>>;
  };
  const some = (pred: (s: Sandbox) => boolean): boolean => constructed(backends).some(pred);
  const on = <K extends keyof Sandbox, T>(
    handle: SandboxHandle,
    cap: K,
    action: (s: Sandbox & Required<Pick<Sandbox, K>>) => Promise<T>,
  ): Promise<T> => useHandle(handle, () => action(requireCap(forHandle(handle), cap, handle.scopeId)));

  const router: Sandbox = {
    profile: fallback.profile,

    async profileFor(scopeId: string, sandboxId?: string): Promise<AgentComputerProfile> {
      const resource = await resourceFor(scopeId, sandboxId);
      return resource ? backendFor(resource.backend).profile : fallback.profile;
    },

    async provision(scope: ScopeId, provOpts?: ProvisionOptions): Promise<SandboxHandle> {
      const resource = await resourceFor(scope, provOpts?.sandboxId);
      const backend = resource?.backend ?? (provOpts?.scratch ? await resources.defaultBackend() : defaultBackend);
      const sandbox = backendFor(backend);
      const provision = async (target: ScopeId, options = provOpts) => {
        try {
          return await sandbox.provision(target, options);
        } catch (error) {
          if (error instanceof SandboxProvisionCleanupError) error.handle.backend = backend;
          throw error;
        }
      };
      if (provOpts?.scratch) {
        const handle = await provision(scope);
        return { ...handle, backend, scopeId: scope };
      }
      if (!resource) throw new NoDefaultSandboxError();
      const sized = {
        ...provOpts,
        sandboxId: resource.id,
        ...(resource.memoryGb ? { memoryGb: resource.memoryGb } : {}),
      };
      const runId = provOpts?.runId;
      const open = async (): Promise<SandboxHandle> => {
        const handle = await provision(resource.backingScopeId, sized);
        if (runId) await resources.hold(resource.id, runId);
        return {
          ...handle,
          ...(runId ? { runId } : {}),
          ...(resource.restarts ? { restarts: resource.restarts } : {}),
          backend: resource.backend,
          scopeId: resource.ownerScopeId,
          resourceId: resource.id,
        };
      };
      return resources.use(resource, open, sandbox.profile.parksOnTeardown ? "shared" : undefined);
    },

    async run(handle, command, execOpts?: ExecOptions): Promise<ExecResult> {
      const resourceId = handle.resourceId;
      if (!resourceId) return useHandle(handle, () => forHandle(handle).run(handle, command, execOpts));
      const result = await useHandle(handle, () =>
        forHandle(handle).run(handle, withLoadProbe(command, handle.runId), execOpts),
      );
      const { stdout, sample, commandMs } = takeLoadSample(result.stdout, Date.now());
      if (commandMs !== undefined) traceElapsed("exec.command", commandMs);
      if (!sample) return { ...result, stdout };
      notePressure(resourceId, handle, sample);
      if (sample.sampledAt - (loadWrites.get(resourceId) ?? 0) >= LOAD_WRITE_INTERVAL_MS) {
        loadWrites.set(resourceId, sample.sampledAt);
        await resources
          .get(resourceId)
          .then((record) =>
            resources.recordLoad(resourceId, createdSize(sample, record, forHandle(handle).profile.spec)),
          )
          .catch(swallowAs("sandbox router: record load sample", undefined));
      }
      return { ...result, stdout, load: sample };
    },
    readFile: (handle, relPath) => on(handle, "readFile", (s) => s.readFile(handle, relPath)),
    writeFile: (handle, relPath, data) => on(handle, "writeFile", (s) => s.writeFile(handle, relPath, data)),
    writeFileBytes: (handle, relPath, data) =>
      on(handle, "writeFileBytes", (s) => s.writeFileBytes(handle, relPath, data)),
    readFileBytes: (handle, relPath) => on(handle, "readFileBytes", (s) => s.readFileBytes(handle, relPath)),
    listDir: (handle, relDir) => on(handle, "listDir", (s) => s.listDir(handle, relDir)),
    removeDir: (handle, relDir) => on(handle, "removeDir", (s) => s.removeDir(handle, relDir)),
    teardown(handle, tdOpts?: TeardownOptions): Promise<void> {
      const resourceId = handle.resourceId;
      if (!resourceId) return useHandle(handle, () => forHandle(handle).teardown(handle, tdOpts));
      if (tdOpts?.destroy) {
        pressureEpisodes.delete(resourceId);
        loadWrites.delete(resourceId);
      }
      const parks = !tdOpts?.destroy && !tdOpts?.keepWarm && !!forHandle(handle).profile.parksOnTeardown;
      return useHandle(
        handle,
        async () => {
          const held = parks && !!(await resources.get(resourceId)).holders?.length;
          return forHandle(handle).teardown(handle, held ? { ...tdOpts, keepWarm: true } : tdOpts);
        },
        tdOpts?.destroy || parks ? "exclusive" : undefined,
      );
    },

    ...(some(supportsProcessSessions)
      ? {
          startRegisteredProcess: (handle: SandboxHandle, command: string, register, o?) =>
            useHandle(
              handle,
              async () => {
                const sandbox = requireCap(forHandle(handle), "startProcess", handle.scopeId);
                const started = await sandbox.startProcess(handle, command, tagged(handle, o));
                try {
                  await register(started.processId);
                } catch (error) {
                  try {
                    await requireCap(sandbox, "signalProcess", handle.scopeId).signalProcess(
                      handle,
                      started.processId,
                      "KILL",
                    );
                  } catch (cleanupError) {
                    throw new AggregateError([error, cleanupError], "process registration failed and cleanup failed", {
                      cause: cleanupError,
                    });
                  }
                  throw error;
                }
                return started;
              },
              "shared",
            ),
          startProcess: (handle: SandboxHandle, command: string, o?) =>
            on(handle, "startProcess", (s) => s.startProcess(handle, command, tagged(handle, o))),
          readProcess: (handle: SandboxHandle, id: string, o?) =>
            on(handle, "readProcess", (s) => s.readProcess(handle, id, o)),
          writeStdin: (handle: SandboxHandle, id: string, data: string) =>
            on(handle, "writeStdin", (s) => s.writeStdin(handle, id, data)),
          signalProcess: (handle: SandboxHandle, id: string, sig: string) =>
            on(handle, "signalProcess", (s) => s.signalProcess(handle, id, sig)),
          listProcesses: (handle: SandboxHandle) => on(handle, "listProcesses", (s) => s.listProcesses(handle)),
        }
      : {}),
    ...(some((s) => typeof s.exportFiles === "function")
      ? { exportFiles: (handle: SandboxHandle, o?) => on(handle, "exportFiles", (s) => s.exportFiles(handle, o)) }
      : {}),
    ...(some((s) => typeof s.peekProcesses === "function")
      ? {
          peekProcesses: async (scopeId: string, sandboxId?: string) => {
            const target = await computerTarget(scopeId, sandboxId);
            const action = () => requireCap(target.sandbox, "peekProcesses", scopeId).peekProcesses(target.scopeId);
            return resources.use(target.resource, action);
          },
        }
      : {}),
    ...(some((s) => typeof s.computerStatus === "function")
      ? {
          computerStatus: async (scopeId: string, sandboxId?: string) => {
            const target = await computerTarget(scopeId, sandboxId);
            const action = () => requireCap(target.sandbox, "computerStatus", scopeId).computerStatus(target.scopeId);
            return resources.use(target.resource, action);
          },
        }
      : {}),
    ...(some((s) => typeof s.restartComputer === "function")
      ? {
          restartComputer: async (scopeId: string, _memoryGb?: number, sandboxId?: string) => {
            const target = await computerTarget(scopeId, sandboxId);
            requireCap(target.sandbox, "restartComputer", scopeId);
            return resources.restartMachine(target.resource);
          },
        }
      : {}),
    ...(some(supportsBlobStaging)
      ? {
          stageIn: (handle: SandboxHandle, dest: string, blobId: string, opts?: StageOptions) =>
            on(handle, "stageIn", (s) => s.stageIn(handle, dest, blobId, opts)),
          stageOut: (handle: SandboxHandle, src: string, opts?: StageOptions) =>
            on(handle, "stageOut", (s) => s.stageOut(handle, src, opts)),
          importFiles: (handle: SandboxHandle, entries) =>
            on(handle, "importFiles", (s) => s.importFiles(handle, entries)),
        }
      : {}),

    ...(some((s) => !!s.reapDeepIdle)
      ? {
          async reapDeepIdle(idleMs: number, devIdleMs?: number) {
            let reaped = 0;
            for (const s of Object.values(backends)) {
              if (s?.reapDeepIdle) reaped += (await s.reapDeepIdle(idleMs, devIdleMs).catch(swallowReap)).reaped ?? 0;
            }
            return { reaped };
          },
        }
      : {}),
  };

  return router;
}

const swallowReap = swallowAs("sandbox-router: reapDeepIdle on a backend", { reaped: 0 });

const constructed = (backends: SandboxBackends): Sandbox[] => Object.values(backends).filter((s): s is Sandbox => !!s);
