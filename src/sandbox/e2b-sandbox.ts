import type { DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { createKeyedQueue } from "../util/async.ts";
import { swallowAs, errMessage } from "../util/errors.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import {
  createBackendBlobStaging,
  createExecExport,
  createExecFileOps,
  type BlobStagingOptions,
} from "./exec-file-ops.ts";
import { ephemeralCredLinkPaths, type CredentialPathSpec } from "../credentials/resident-paths.ts";
import { visibleNotInstalled, visibleTools } from "./sandbox.ts";
import { createExecSandboxBase, sandboxScopeName } from "./exec-sandbox-base.ts";
import {
  E2bCommandLostError,
  E2bSandboxGoneError,
  type E2bClient,
  type E2bSandboxInfo,
  type E2bSession,
  runE2bScript,
} from "./e2b-client.ts";
import {
  attemptSnapshot,
  createHomeSnapshotOps,
  HOME_SNAPSHOT_PRUNE,
  isJobComputerScope,
  snapshotDue,
  type HomeSnapshotStore,
  type SnapshotBookkeeping,
} from "./home-snapshot.ts";
import type {
  AgentComputerProfile,
  ComputerStatus,
  ExecResult,
  Sandbox,
  SandboxHandle,
  TeardownOptions,
  ImageFor,
} from "./sandbox.ts";

const HOME_DIR = "/home/user";
const HOME_TAR = `${HOME_DIR}/.qm-home.tar`;

const SNAPSHOT_PRUNE = HOME_SNAPSHOT_PRUNE;
const DEFAULT_KEEP_WARM_SEC = 3600;
const DEFAULT_NATIVE_SNAPSHOT_INTERVAL_MS = 5 * 60_000;

export interface StoredE2bSandbox extends SnapshotBookkeeping {
  sandboxId: string;
  nativePause?: boolean;
  preservationState?: "running" | "paused" | "pause_failed";
  preservationError?: string;
  recoverySnapshotId?: string;
  recoveryError?: string;
  createdAtMs: number;
}

export const E2B_TEMPLATE_TOOLS = ["wget", "unzip", "gh", "aws", "x-api", "postgres", "chromium"];

export interface E2bSandboxOptions extends BlobStagingOptions {
  imageFor?: ImageFor;
  advisoryLock: AdvisoryLock;
  client: E2bClient;
  namePrefix?: string;
  defaultTimeoutSec?: number;
  keepWarmSec?: number;

  snapshotIntervalMs?: number;
  nativeSnapshotIntervalMs?: number;
  egressProxyUrl?: string;
  extraTools?: string[];
  credentialPaths?: CredentialPathSpec[];
  layerToolFiles?: () => readonly LayerInstallFile[];
  store: DurableMap<StoredE2bSandbox>;
  snapshots?: HomeSnapshotStore;
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

export function createE2bSandbox(opts: E2bSandboxOptions): Sandbox {
  const client = opts.client;
  const prefix = opts.namePrefix ?? "qm";
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 600;
  const keepWarmMs = (opts.keepWarmSec ?? DEFAULT_KEEP_WARM_SEC) * 1000;
  const snapshotIntervalMs = opts.snapshotIntervalMs ?? 0;
  const nativeSnapshotIntervalMs = opts.nativeSnapshotIntervalMs ?? DEFAULT_NATIVE_SNAPSHOT_INTERVAL_MS;
  const observed: { cpus?: number; memoryMb?: number; diskGb?: number } = {};
  const noteInfo = (info: E2bSandboxInfo | undefined): void => {
    if (info?.cpuCount) observed.cpus = info.cpuCount;
    if (info?.memoryMb) observed.memoryMb = info.memoryMb;
  };
  const store = opts.store;
  const localQueue = createKeyedQueue<string>();
  const advisoryLock = opts.advisoryLock;
  const provisionQueue = <T>(scope: string, action: () => Promise<T>): Promise<T> =>
    localQueue(scope, () => advisoryLock.withLock(`e2b-provision:${scope}`, action));

  const sessionByName = new Map<string, E2bSession>();
  const pauseFailed = new Set<string>();

  const reportError = (category: string, code: string, message: string, scopeLabel?: string): void => {
    opts.onError?.({ category, code, message, ...(scopeLabel ? { scopeLabel } : {}) });
  };

  const homeSnapshots = opts.snapshots
    ? createHomeSnapshotOps<E2bSession>({
        label: "e2b",
        homeDir: HOME_DIR,
        homeTarPath: HOME_TAR,
        prunePaths: [
          ...SNAPSHOT_PRUNE,
          ...ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => `./${rel}`),
        ],
        store: opts.snapshots,
        io: {
          runCommand: (session, script, timeoutMs) => session.runCommand(script, { timeoutMs }),
          readFileBytes: (session, abs) => session.readFileBytes(abs),
          writeFileBytes: (session, abs, data) => session.writeFileBytes(abs, data),
        },
      })
    : undefined;

  async function snapshotHome(scope: string, session: E2bSession): Promise<void> {
    if (!homeSnapshots) return;
    await homeSnapshots.snapshotHome(scope, session);
    await store.merge(scope, { lastSnapshotMs: Date.now(), homeDirty: false });
  }

  const hydrateHome = async (scope: string, session: E2bSession): Promise<boolean> =>
    homeSnapshots ? homeSnapshots.hydrateHome(scope, session) : false;

  async function ensureSession(
    scope: string,
    name: string,
    onStatus?: (text: string) => void,
  ): Promise<{ session: E2bSession; coldStart: boolean }> {
    return provisionQueue(scope, async () => {
      const adopt = async (session: E2bSession, patch: Partial<StoredE2bSandbox>) => {
        await store.merge(scope, { ...patch, preservationState: "running", preservationError: undefined });
        sessionByName.set(name, session);
        return { session, coldStart: false };
      };

      const cached = sessionByName.get(name);
      if (cached) return pauseFailed.delete(name) ? adopt(cached, {}) : { session: cached, coldStart: false };

      const stored = await store.get(scope);
      const connectAndAdopt = async (sandboxId: string, listed: boolean) => {
        try {
          const session = await client.connect(sandboxId);
          const info = await client.info?.(session.sandboxId);
          noteInfo(info);
          if (listed) await store.put(scope, { ...stored, sandboxId: session.sandboxId, createdAtMs: Date.now() });
          return await adopt(session, info || listed ? { nativePause: info?.onTimeout === "pause" } : {});
        } catch (err) {
          if (!(err instanceof E2bSandboxGoneError)) throw err;
          return undefined;
        }
      };
      const adopted = stored && (await connectAndAdopt(stored.sandboxId, false));
      if (adopted) return adopted;
      for (const summary of await client.list({ name })) {
        const relisted = await connectAndAdopt(summary.sandboxId, true);
        if (relisted) return relisted;
      }

      if (stored?.nativePause) {
        if (!stored.recoverySnapshotId)
          throw new Error("e2b sandbox is gone; explicitly import a recovery snapshot before replacing its home");
        onStatus?.("Restoring the sandbox from its recovery snapshot…");
        let session: E2bSession;
        try {
          session = await client.create({
            metadata: { name },
            autoPause: true,
            fromSnapshot: stored.recoverySnapshotId,
          });
        } catch (e) {
          await store.merge(scope, { recoveryError: errMessage(e) });
          reportError("sandbox_hydrate", "snapshot_restore_failed", errMessage(e), scope);
          throw new Error(`e2b provision: restore from recovery snapshot ${stored.recoverySnapshotId} failed`, {
            cause: e,
          });
        }
        return adopt(session, { sandboxId: session.sandboxId, createdAtMs: Date.now(), recoveryError: undefined });
      }
      onStatus?.("Creating the sandbox…");
      const template = await opts.imageFor?.(scope);
      const session = await client.create({ metadata: { name }, autoPause: true, ...(template ? { template } : {}) });
      sessionByName.set(name, session);
      await store.put(scope, {
        sandboxId: session.sandboxId,
        createdAtMs: Date.now(),
        nativePause: false,
        preservationState: "running",
      });
      let hydrated: boolean;
      try {
        hydrated = await hydrateHome(scope, session);
      } catch (e) {
        reportError("sandbox_hydrate", "hydrate_failed", errMessage(e), scope);
        sessionByName.delete(name);
        await client.kill(session.sandboxId).catch(swallowAs("e2b-sandbox: kill after failed hydrate", undefined));
        throw new Error(`e2b provision: home hydration failed (${errMessage(e)}); not risking the stored snapshot`, {
          cause: e,
        });
      }
      await store.merge(scope, { nativePause: client.nativePause });
      noteInfo(await client.info?.(session.sandboxId).catch(swallowAs("e2b-sandbox: info after create", undefined)));
      return { session, coldStart: !hydrated };
    });
  }

  async function createScratch(name: string): Promise<E2bSession> {
    const session = await client.create({ metadata: { name, scratch: "true" }, autoPause: false });
    sessionByName.set(name, session);
    return session;
  }

  async function withSession<T>(name: string, action: (session: E2bSession) => Promise<T>): Promise<T> {
    const scope = base.scopeFor(name);
    if (scope === undefined && !base.isScratch(name)) throw new Error("sandbox handle has been released");
    const open = async (): Promise<E2bSession> =>
      scope === undefined
        ? (sessionByName.get(name) ?? (await createScratch(name)))
        : (await ensureSession(scope, name)).session;
    const first = await open();
    try {
      return await action(first);
    } catch (err) {
      if (err instanceof E2bCommandLostError) sessionByName.delete(name);
      if (!(err instanceof E2bSandboxGoneError)) throw err;
      sessionByName.delete(name);
      return action(await open());
    }
  }

  async function execRaw(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    return withSession(name, (session) => runE2bScript(session, script, timeoutSec));
  }

  const procIo: ExecProcessIo = {
    async run(handle, command, execOpts): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      return execRaw(handle.id, command, timeoutSec);
    },
  };
  const procSessions = createExecProcessSessions(procIo);

  const writeAbsBytes = (name: string, absPath: string, data: Uint8Array): Promise<void> =>
    withSession(name, (session) => session.writeFileBytes(absPath, data));
  const readAbsBytes = (name: string, absPath: string): Promise<Uint8Array | null> =>
    withSession(name, (session) => session.readFileBytes(absPath));

  const base = createExecSandboxBase({
    label: "e2b",
    prefix,
    homeDir: HOME_DIR,
    defaultTimeoutSec,
    credentialPaths: opts.credentialPaths ?? [],
    egressProxyUrl: opts.egressProxyUrl,
    deleteFailureCode: "sandbox_kill_failed",
    onError: opts.onError,
    exec: execRaw,
    writeAbsBytes,
    readAbsBytes,
    ensureResident: (name, onStatus) => ensureSession(base.scopeFor(name) ?? name, name, onStatus),
    isProvisioned: (name) => sessionByName.has(name),
    async recreateScratch(name) {
      await createScratch(name);
    },
    async deleteInstance(name) {
      await sessionByName.get(name)?.kill();
      sessionByName.delete(name);
    },
    ...(opts.layerToolFiles ? { installLayerTools: createLayerToolInstaller(opts.layerToolFiles) } : {}),
  });

  const profile: AgentComputerProfile = {
    backend: "e2b",
    writablePersistence: client.nativePause ? "provider_managed" : "snapshot_to_workspace",
    processSessions: true,
    parksOnTeardown: true,
    egressEnforcement: opts.egressProxyUrl ? "domain" : "none",
    spec: {
      os: "Linux — E2B Firecracker sandbox (provider pause preserves state; publish durable work to git or Files)",
      runtimes: ["Node", "Python 3"],
      get tools() {
        return visibleTools(["git", "curl", "jq", "tar", "python3", ...(opts.extraTools ?? [])]);
      },
      get notInstalled() {
        return visibleNotInstalled(["gh", "aws", "gcloud", "kubectl", "flyctl", "glab"], opts.extraTools ?? []);
      },
      get cpus() {
        return observed.cpus;
      },
      get memoryMb() {
        return observed.memoryMb;
      },
      get diskGb() {
        return observed.diskGb;
      },
      homeDir: HOME_DIR,
      workdir: base.workspaceDir,
    },
  };

  const execFileOps = createExecFileOps({
    label: "e2b",
    exec: (id, script, t) => execRaw(id, script, t),
    writeInline: (id, abs, data) => writeAbsBytes(id, abs, data),
  });

  const execExport = createExecExport({
    label: "e2b",
    exec: (id, script, t) => execRaw(id, script, t),
    readAbsBytes,
    defaultHomeDir: HOME_DIR,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => rel),
  });

  const blobStaging = createBackendBlobStaging("e2b", (id, script, t) => execRaw(id, script, t), opts);

  async function destroyStoredScope(scope: string): Promise<void> {
    const name = sandboxScopeName(prefix, scope);
    const stored = await store.get(scope);
    const cached = sessionByName.get(name);
    const ids = new Set([stored?.sandboxId, cached?.sandboxId].filter((id): id is string => !!id));
    for (const id of ids) {
      try {
        await client.kill(id);
      } catch (error) {
        if (!(error instanceof E2bSandboxGoneError)) throw error;
      }
    }
    await store.delete(scope);
    sessionByName.delete(name);
    base.forgetScope(name);
    await forgetSnapshot(stored?.recoverySnapshotId);
  }

  const forgetSnapshot = (snapshotId: string | undefined): Promise<void> =>
    snapshotId
      ? client.deleteSnapshot(snapshotId).catch(swallowAs("e2b-sandbox: recovery snapshot delete", undefined))
      : Promise.resolve();

  async function captureRecoverySnapshot(scope: string, session: E2bSession, previous?: string): Promise<void> {
    if (isJobComputerScope(scope)) return;
    try {
      const { snapshotId } = await session.createSnapshot();
      await store.merge(scope, {
        recoverySnapshotId: snapshotId,
        recoveryError: undefined,
        lastSnapshotMs: Date.now(),
        homeDirty: false,
      });
      if (previous !== snapshotId) await forgetSnapshot(previous);
    } catch (e) {
      await store
        .merge(scope, { recoveryError: errMessage(e) })
        .catch(swallowAs("e2b-sandbox: record recovery error", undefined));
      throw e;
    }
  }

  const sandbox: Sandbox = {
    destroyScope(scopeId: string): Promise<void> {
      return provisionQueue(scopeId, () => destroyStoredScope(scopeId));
    },

    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    ...execFileOps,
    ...blobStaging,

    provision: base.provision,
    run: base.run,
    writeFileBytes: base.writeFileBytes,
    writeFile: base.writeFile,
    readFileBytes: base.readFileBytes,
    readFile: base.readFile,

    exportFiles: execExport.exportFiles,

    ...(homeSnapshots
      ? {
          async persistHomeSnapshot(scopeId: string): Promise<void> {
            const { session } = await ensureSession(scopeId, sandboxScopeName(prefix, scopeId));
            await snapshotHome(scopeId, session);
          },
        }
      : {}),

    async computerStatus(scopeId: string): Promise<ComputerStatus> {
      const name = sandboxScopeName(prefix, scopeId);
      const stored = await store.get(scopeId);

      if (!stored) return { machine: "no sandbox provisioned yet", provisioned: false, guestResponsive: false };
      const machine = `e2b sandbox ${stored.sandboxId}`;
      let expiresAtMs: number | undefined;
      const recoveryError = stored.recoveryError ?? stored.preservationError;
      const recovery = {
        strategy: stored.nativePause ? ("provider_pause" as const) : ("workspace_snapshot" as const),
        state: stored.preservationState,
        ...(recoveryError ? { error: recoveryError } : {}),
        ...(stored.recoverySnapshotId ? { checkpointId: stored.recoverySnapshotId, checkpointExpiresAtMs: null } : {}),
        ...(stored.lastSnapshotMs ? { checkpointAtMs: stored.lastSnapshotMs } : {}),
      };
      try {
        if (client.info) {
          const info = await client.info(stored.sandboxId);
          expiresAtMs = info.state === "running" ? info.expiresAtMs : undefined;
          if (info.state === "paused")
            return {
              machine,
              listed: info.state,
              lifecycleState: "paused",
              provisioned: true,
              guestResponsive: false,
              recovery: { ...recovery, state: info.state, checkpointExpiresAtMs: null },
            };
        }
        const session = sessionByName.get(name) ?? (await client.connect(stored.sandboxId));
        const r = await session.runCommand("echo responsive", { timeoutMs: 30_000 });
        const metrics = await session.metrics().catch(swallowAs("e2b-sandbox: metrics", null));
        if (metrics?.diskTotalBytes) observed.diskGb = Math.round(metrics.diskTotalBytes / 2 ** 30);
        return {
          machine,
          expiresAtMs,
          recovery,
          provisioned: true,
          guestResponsive: r.exitCode === 0 && r.stdout.includes("responsive"),
        };
      } catch (e) {
        return {
          recovery,
          machine: `${machine} (${errMessage(e).slice(0, 120)})`,
          provisioned: !(e instanceof E2bSandboxGoneError),
          guestResponsive: false,
        };
      }
    },

    async teardown(handle, tdOpts?: TeardownOptions): Promise<void> {
      if (handle.scratch) return base.teardown(handle, tdOpts);
      const scope = base.scopeFor(handle.id);
      if (scope === undefined) return;
      return provisionQueue(scope, () => teardownScope(handle, scope, tdOpts));
    },
  };

  async function teardownScope(handle: SandboxHandle, scope: string, tdOpts?: TeardownOptions): Promise<void> {
    const session = sessionByName.get(handle.id);
    if (tdOpts?.destroy) return destroyStoredScope(scope);
    if (!session) return;

    const stored = await store.get(scope);
    if (!tdOpts?.homeUnchanged) await store.merge(scope, { homeDirty: true });
    const recordAttempt = (patch: SnapshotBookkeeping) => store.merge(scope, patch);
    if (homeSnapshots && !stored?.nativePause && snapshotDue(stored, tdOpts, snapshotIntervalMs))
      await attemptSnapshot(
        stored,
        recordAttempt,
        () => snapshotHome(scope, session),
        (message) => reportError("sandbox_snapshot", "teardown_snapshot_failed", message, scope),
      );
    if (tdOpts?.keepWarm) {
      try {
        await session.keepAlive(keepWarmMs);
      } catch (e) {
        reportError("sandbox_preservation", "keep_warm_failed", errMessage(e), scope);
      }
      return;
    }
    if (stored?.nativePause && snapshotDue(stored, tdOpts, nativeSnapshotIntervalMs))
      await attemptSnapshot(
        stored,
        recordAttempt,
        () => captureRecoverySnapshot(scope, session, stored.recoverySnapshotId),
        (message) => reportError("sandbox_snapshot", "recovery_snapshot_failed", message, scope),
      );
    try {
      await session.pause();
      await store.merge(scope, { preservationState: "paused", preservationError: undefined });
      sessionByName.delete(handle.id);
      pauseFailed.delete(handle.id);
    } catch (error) {
      pauseFailed.add(handle.id);
      await store.merge(scope, { preservationState: "pause_failed", preservationError: errMessage(error) });
      reportError("sandbox_preservation", "pause_failed", errMessage(error), scope);
      throw error;
    }
  }

  return sandbox;
}
