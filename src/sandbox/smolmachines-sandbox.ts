import { randomUUID } from "node:crypto";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { fetchWithRetry, sleep } from "../util/async.ts";
import { httpFailure, errMessage, swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import {
  createBackendBlobStaging,
  createExecExport,
  createExecFileOps,
  type BlobStagingOptions,
} from "./exec-file-ops.ts";
import { ephemeralCredLinkPaths, type CredentialPathSpec } from "../credentials/resident-paths.ts";
import { visibleNotInstalled, visibleTools } from "./sandbox.ts";
import { createExecSandboxBase, sandboxScopeName } from "./exec-sandbox-base.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import {
  attemptSnapshot,
  createHomeSnapshotOps,
  HOME_SNAPSHOT_PRUNE,
  snapshotDue,
  type HomeSnapshotStore,
  type SnapshotBookkeeping,
} from "./home-snapshot.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import type {
  AgentComputerProfile,
  ComputerSize,
  ComputerStatus,
  ExecResult,
  Sandbox,
  TeardownOptions,
  ImageFor,
} from "./sandbox.ts";
import { trimTrailingSlashes } from "../util/text.ts";

const HOME_DIR = "/root";
const HOME_TAR = `${HOME_DIR}/.qm-home.tar`;
const FILE_TRANSFER_TIMEOUT_MS = 300_000;
const EXEC_SYNC_MAX_SEC = 240;
const EXEC_POLL_MS = 2_000;
const EXIT_GRACE_MS = 60_000;
const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 1_000;
const GUEST_PROBE_TIMEOUT_SEC = 15;
const SCRATCH_TTL_SEC = 24 * 3600;
const DEFAULT_SMOLMACHINES_BASE_URL = "https://api.smolmachines.com";
const DEFAULT_IMAGE = "codex";
const DEFAULT_CPUS = 4;
const DEFAULT_MEMORY_MB = 8192;
const RUNNING_STATES = new Set(["running", "started", "ready"]);

type MachineNetwork =
  { mode: "open" } | { mode: "blocked" } | { mode: "allowCidrs"; cidrs?: string[]; hosts?: string[] };

interface MachineInfo {
  id: string;
  name?: string | null;
  state: string;
  ready?: boolean;
  error?: string | null;
  network?: MachineNetwork;
  resources?: { cpus?: number; memoryMb?: number };
}

const RESIZE_REFUSALS: Record<number, string> = {
  400: "memory only grows on smolmachines; for less memory create a new computer",
  409: "smolmachines resizes only a started, stopped or paused machine whose node has room; retry once it settles, or create a new computer at this size",
  422: "that size is over the smolmachines plan's per-machine limit",
};

interface MachineExecResponse {
  stdout: string;
  stderr: string;
  exitCode: number;
  stdoutB64?: string;
  stderrB64?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface StoredSmolmachinesSandbox extends SnapshotBookkeeping {
  initializationPending?: boolean;
  snapshotError?: string;
}

export interface SmolmachinesSandboxOptions extends BlobStagingOptions {
  imageFor?: ImageFor;
  token?: string;
  baseUrl?: string;
  namePrefix?: string;
  image?: string;
  cpus?: number;
  diskGb?: number;
  autoStopSec?: number;
  defaultTimeoutSec?: number;
  egressProxyUrl?: string;
  snapshotIntervalMs?: number;
  store: DurableMap<StoredSmolmachinesSandbox>;
  advisoryLock: AdvisoryLock;
  snapshots?: HomeSnapshotStore;
  extraTools?: string[];
  credentialPaths?: CredentialPathSpec[];
  layerToolFiles?: () => readonly LayerInstallFile[];
  fetchImpl?: typeof fetch;
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

export function createSmolmachinesSandbox(opts: SmolmachinesSandboxOptions): Sandbox {
  if (!opts.token && !opts.fetchImpl) throw new Error("SANDBOX_BACKEND=smolmachines requires SMOLMACHINES_TOKEN");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = trimTrailingSlashes(opts.baseUrl ?? DEFAULT_SMOLMACHINES_BASE_URL);
  const prefix = opts.namePrefix ?? "qm";
  const image = opts.image ?? DEFAULT_IMAGE;
  const resources = {
    ...(opts.cpus ? { cpus: opts.cpus } : {}),
    ...(opts.diskGb ? { diskGb: opts.diskGb } : {}),
  };
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 600;
  const snapshotIntervalMs = opts.snapshotIntervalMs ?? 0;
  const store = opts.store;
  const sizeByName = new Map<string, ComputerSize>();
  const advisoryLock = opts.advisoryLock;
  const lifecycleKey = (scope: string): string => `smolmachines-provision:${prefix}:${scope}`;
  const egressProxyHost = opts.egressProxyUrl ? new URL(opts.egressProxyUrl).hostname : undefined;
  const network: MachineNetwork = egressProxyHost ? { mode: "allowCidrs", hosts: [egressProxyHost] } : { mode: "open" };

  const idByName = new Map<string, string>();
  const egressVerified = new Set<string>();

  const isRunning = (info: MachineInfo): boolean => RUNNING_STATES.has(info.state.toLowerCase());
  const machinePath = (id: string): string => `/v1/machines/${encodeURIComponent(id)}`;

  function send(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<Response> {
    return fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${opts.token ?? ""}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
  }

  function api(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<Response> {
    const operation = (signal?: AbortSignal) => send(method, path, body, timeoutMs, signal);
    return method === "GET" || method === "DELETE"
      ? fetchWithRetry(operation, "idempotent", { timeoutMs })
      : operation();
  }

  async function apiJson<T>(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
    const res = await api(method, path, body, timeoutMs);
    if (!res.ok) {
      throw new Error(`smolmachines ${method} ${path}: ${await httpFailure(res)}`);
    }
    return (await res.json()) as T;
  }

  async function findMachine(name: string): Promise<MachineInfo | null> {
    const machines = await apiJson<MachineInfo[]>("GET", "/v1/machines");
    return machines.find((m) => m.name === name) ?? null;
  }

  async function awaitReady(id: string): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const info = await apiJson<MachineInfo>("GET", machinePath(id));
      if (info.state.toLowerCase() === "error") {
        throw new Error(`smolmachines machine ${id}: entered error state${info.error ? `: ${info.error}` : ""}`);
      }
      if (info.ready === true || (info.ready === undefined && isRunning(info))) return;
      if (Date.now() > deadline) {
        throw new Error(`smolmachines machine ${id}: not ready after ${READY_TIMEOUT_MS}ms (state=${info.state})`);
      }
      await sleep(READY_POLL_MS);
    }
  }

  async function createMachine(
    name: string,
    ephemeral: boolean,
    scope?: string,
  ): Promise<{ info: MachineInfo; created: boolean }> {
    const { memoryGb, cpus } = (!ephemeral && sizeByName.get(name)) || {};
    const sized = { ...resources, ...(cpus ? { cpus } : {}), ...(memoryGb ? { memoryMb: memoryGb * 1024 } : {}) };
    const res = await api("POST", "/v1/machines", {
      name,
      source: { type: "image", reference: (scope && (await opts.imageFor?.(scope))) || image },
      ...(Object.keys(sized).length ? { resources: sized } : {}),
      network,
      workdir: HOME_DIR,
      ephemeral,
      ...(ephemeral ? { ttlSeconds: SCRATCH_TTL_SEC } : {}),
      ...(opts.autoStopSec ? { autoStopSeconds: opts.autoStopSec } : {}),
    });
    if (res.status === 409) {
      const existing = await findMachine(name);
      if (!existing) throw new Error(`smolmachines create ${name}: http 409 but the machine is not listed`);
      await startMachine(existing.id);
      return { info: existing, created: false };
    }
    if (!res.ok) {
      throw new Error(`smolmachines create ${name}: ${await httpFailure(res)}`);
    }
    const info = (await res.json()) as MachineInfo;
    await startMachine(info.id);
    return { info, created: true };
  }

  async function startMachine(id: string): Promise<void> {
    const res = await api("POST", `${machinePath(id)}/start`);
    if (!res.ok && res.status !== 409) {
      throw new Error(`smolmachines start ${id}: ${await httpFailure(res)}`);
    }
    await awaitReady(id);
  }

  async function machineIdFor(name: string): Promise<string> {
    const cached = idByName.get(name);
    if (cached) return cached;
    const found = await findMachine(name);
    if (!found) throw new Error(`smolmachines machine ${name}: not found`);
    idByName.set(name, found.id);
    return found.id;
  }

  async function deleteMachine(name: string): Promise<void> {
    const found = (await findMachine(name))?.id;
    if (!found) {
      idByName.delete(name);
      return;
    }
    const res = await api("DELETE", machinePath(found));
    if (!res.ok && res.status !== 404) {
      throw new Error(`smolmachines delete ${name}: ${await httpFailure(res)}`);
    }
    idByName.delete(name);
  }

  function decodeStream(
    name: string,
    label: string,
    b64: string | undefined,
    text: string,
    truncated?: boolean,
  ): string {
    if (b64 !== undefined) return Buffer.from(b64, "base64").toString("utf8");
    if (truncated) throw new Error(`smolmachines exec ${name}: ${label} truncated and no byte-exact stream returned`);
    return text;
  }

  async function postExec(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const id = await machineIdFor(name);
    const body = {
      command: ["sh", "-c", script],
      timeoutSeconds: timeoutSec + Math.ceil(EXIT_GRACE_MS / 1000),
    };
    const timeoutMs = timeoutSec * 1000 + 2 * EXIT_GRACE_MS;
    const execPath = (machineId: string): string => `${machinePath(machineId)}/exec?output=b64`;
    const first = await send("POST", execPath(id), body, timeoutMs);
    let res = first;
    if (!first.ok) {
      const detail = await httpFailure(first);
      if (first.status === 404) idByName.delete(name);
      if (first.status !== 409 && first.status !== 404 && !/stopped|suspended/i.test(detail)) {
        throw new Error(`smolmachines exec ${name}: ${detail}`);
      }
      const retryId = await machineIdFor(name);
      await startMachine(retryId);
      res = await send("POST", execPath(retryId), body, timeoutMs);
      if (!res.ok) {
        throw new Error(`smolmachines exec ${name}: ${await httpFailure(res)}`);
      }
    }
    const r = (await res.json()) as MachineExecResponse;
    return {
      stdout: decodeStream(name, "stdout", r.stdoutB64, r.stdout, r.stdoutTruncated),
      stderr: decodeStream(name, "stderr", r.stderrB64, r.stderr, r.stderrTruncated),
      code: r.exitCode,
      timedOut: r.exitCode === 124,
    };
  }

  const filesUrl = (id: string, absPath: string): string =>
    `${machinePath(id)}/files${absPath.split("/").map(encodeURIComponent).join("/")}`;

  async function execRaw(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    const guarded = `timeout ${timeoutSec} sh -c ${shq(script)}`;
    if (timeoutSec <= EXEC_SYNC_MAX_SEC) return postExec(name, guarded, timeoutSec);
    const uid = randomUUID();
    const out = `${HOME_DIR}/.qm-exec-${uid}.out`;
    const err = `${HOME_DIR}/.qm-exec-${uid}.err`;
    const rcf = `${HOME_DIR}/.qm-exec-${uid}.rc`;
    const body = `${guarded} > ${out} 2> ${err}; echo $? > ${rcf}`;
    const start = await postExec(name, `nohup sh -c ${shq(body)} >/dev/null 2>&1 & echo launched`, 30);
    if (start.code !== 0 || !/launched/.test(start.stdout)) {
      throw new Error(`smolmachines exec ${name}: background launch failed (rc=${start.code})`);
    }
    const deadline = Date.now() + timeoutSec * 1000 + EXIT_GRACE_MS;
    for (;;) {
      const p = await postExec(name, `[ -f ${rcf} ] && echo settled || echo running`, 30);
      if (/settled/.test(p.stdout)) break;
      if (Date.now() > deadline) {
        throw new Error(`smolmachines exec ${name}: no exit after ${timeoutSec}s (+grace); leaving ${rcf}`);
      }
      await sleep(EXEC_POLL_MS);
    }
    return postExec(name, `__rc=$(cat ${rcf}); cat ${out}; cat ${err} >&2; rm -f ${out} ${err} ${rcf}; exit $__rc`, 60);
  }

  async function writeAbsBytes(name: string, absPath: string, data: Uint8Array): Promise<void> {
    const id = await machineIdFor(name);
    const res = await fetchWithRetry(
      (signal) =>
        fetchImpl(`${baseUrl}${filesUrl(id, absPath)}`, {
          method: "PUT",
          headers: { authorization: `Bearer ${opts.token ?? ""}`, "content-type": "application/octet-stream" },
          body: Buffer.from(data),
          signal,
        }),
      "idempotent",
      { timeoutMs: FILE_TRANSFER_TIMEOUT_MS },
    );
    if (!res.ok) {
      throw new Error(`smolmachines write ${absPath}: ${await httpFailure(res)}`);
    }
  }

  async function readAbsBytes(name: string, absPath: string): Promise<Uint8Array | null> {
    const id = await machineIdFor(name);
    const res = await fetchWithRetry(
      (signal) =>
        fetchImpl(`${baseUrl}${filesUrl(id, absPath)}`, {
          headers: { authorization: `Bearer ${opts.token ?? ""}` },
          signal,
        }),
      "idempotent",
      { timeoutMs: FILE_TRANSFER_TIMEOUT_MS },
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`smolmachines read ${absPath}: ${await httpFailure(res)}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async function ensureEgress(name: string): Promise<void> {
    const id = await machineIdFor(name);
    if (egressVerified.has(id)) return;
    const info = await apiJson<MachineInfo>("GET", machinePath(id));
    const got = info.network;
    const hosts = got?.mode === "allowCidrs" ? (got.hosts ?? []).map((h) => h.toLowerCase()) : [];
    const cidrs = got?.mode === "allowCidrs" ? (got.cidrs ?? []) : [];
    const bound = hosts.length === 1 && hosts[0] === egressProxyHost!.toLowerCase() && cidrs.length === 0;
    if (!bound) {
      throw new Error(
        `smolmachines egress ${name}: machine network is ${JSON.stringify(got)}, expected ${JSON.stringify(network)}; destroy the sandbox so it is recreated with the allow list`,
      );
    }
    egressVerified.add(id);
  }

  const homeSnapshots = opts.snapshots
    ? createHomeSnapshotOps<string>({
        label: "smolmachines",
        homeDir: HOME_DIR,
        homeTarPath: HOME_TAR,
        prunePaths: [
          ...HOME_SNAPSHOT_PRUNE,
          ...ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => `./${rel}`),
        ],
        store: opts.snapshots,
        io: {
          runCommand: async (name, script, timeoutMs) => {
            const r = await execRaw(name, script, Math.ceil(timeoutMs / 1000));
            return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr };
          },
          readFileBytes: readAbsBytes,
          writeFileBytes: writeAbsBytes,
        },
      })
    : undefined;

  async function mergeStored(scope: string, patch: Partial<StoredSmolmachinesSandbox>): Promise<void> {
    await store.putIfAbsent(scope, {});
    await store.merge(scope, patch);
  }

  async function snapshotHome(scope: string, name: string): Promise<void> {
    try {
      await homeSnapshots!.snapshotHome(scope, name);
      await mergeStored(scope, { lastSnapshotMs: Date.now(), homeDirty: false, snapshotError: undefined });
    } catch (e) {
      await mergeStored(scope, { snapshotError: errMessage(e) });
      throw e;
    }
  }

  function ensureMachine(
    name: string,
    scope: string,
    onStatus?: (text: string) => void,
  ): Promise<{ coldStart: boolean }> {
    return advisoryLock.withLock(lifecycleKey(scope), () => initializeMachine(name, scope, onStatus));
  }

  async function initializeMachine(
    name: string,
    scope: string,
    onStatus?: (text: string) => void,
  ): Promise<{ coldStart: boolean }> {
    const stored = await store.get(scope);
    if (idByName.has(name) && !stored?.initializationPending) return { coldStart: false };
    const existing = await findMachine(name);
    if (existing && !stored?.initializationPending) {
      idByName.set(name, existing.id);
      if (!isRunning(existing)) await startMachine(existing.id);
      return { coldStart: false };
    }
    await mergeStored(scope, { initializationPending: true });
    onStatus?.("Preparing the sandbox…");
    try {
      const info = existing ?? (await createMachine(name, false, scope)).info;
      idByName.set(name, info.id);
      if (existing && !isRunning(existing)) await startMachine(existing.id);
      const hydrated = homeSnapshots ? await homeSnapshots.hydrateHome(scope, name) : false;
      await mergeStored(scope, { initializationPending: undefined, ...(hydrated ? { homeDirty: false } : {}) });
      return { coldStart: !hydrated };
    } catch (e) {
      if (idByName.has(name))
        await deleteMachine(name).catch(swallowAs("smolmachines-sandbox: delete after failed hydration", undefined));
      idByName.delete(name);
      opts.onError?.({
        category: "sandbox_hydrate",
        code: "hydrate_failed",
        message: errMessage(e),
        scopeLabel: scope,
      });
      throw new Error(
        `smolmachines provision: home hydration failed (${errMessage(e)}); not risking the stored snapshot`,
        {
          cause: e,
        },
      );
    }
  }

  const base = createExecSandboxBase({
    label: "smolmachines",
    prefix,
    homeDir: HOME_DIR,
    defaultTimeoutSec,
    credentialPaths: opts.credentialPaths ?? [],
    ...(opts.layerToolFiles ? { installLayerTools: createLayerToolInstaller(opts.layerToolFiles) } : {}),
    egressProxyUrl: opts.egressProxyUrl,
    deleteFailureCode: "machine_delete_failed",
    onError: opts.onError,
    exec: execRaw,
    writeAbsBytes,
    readAbsBytes,
    ensureResident: (name, onStatus) => ensureMachine(name, base.scopeFor(name) ?? "default", onStatus),
    isProvisioned: (name) => idByName.has(name),
    async recreateScratch(name) {
      await deleteMachine(name).catch(swallowAs("smolmachines-sandbox: stale scratch delete", undefined));
      const { info } = await createMachine(name, true);
      idByName.set(name, info.id);
    },
    deleteInstance: (name) =>
      advisoryLock.withLock(lifecycleKey(base.scopeFor(name) ?? name), () => deleteMachine(name)),
    ...(egressProxyHost ? { ensureEgress } : {}),
  });

  const idleNote = opts.autoStopSec ? `; stops after ${opts.autoStopSec}s idle and restarts on the next command` : "";
  const profile: AgentComputerProfile = {
    backend: "smolmachines",
    sizing: { cpus: true, restartKeeps: "running" },
    writablePersistence: "resident_disk",
    processSessions: true,
    egressEnforcement: egressProxyHost ? "domain" : "none",
    spec: {
      os: `smolmachines microVM booted from the ${image} image (the whole disk persists across stops${idleNote})`,
      runtimes: ["Node", "Python 3"],
      get tools() {
        return visibleTools(["git", "curl", "jq", "tar", "python3", ...(opts.extraTools ?? [])]);
      },
      get notInstalled() {
        return visibleNotInstalled(["gh", "aws", "gcloud", "kubectl", "flyctl", "glab"], opts.extraTools ?? []);
      },
      cpus: opts.cpus ?? DEFAULT_CPUS,
      memoryMb: DEFAULT_MEMORY_MB,
      ...(opts.diskGb ? { diskGb: opts.diskGb } : {}),
      homeDir: HOME_DIR,
      workdir: base.workspaceDir,
    },
  };

  const procIo: ExecProcessIo = {
    async run(handle, command, execOpts): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      return execRaw(handle.id, command, timeoutSec);
    },
  };
  const procSessions = createExecProcessSessions(procIo);

  const execFileOps = createExecFileOps({
    label: "smolmachines",
    exec: (id, script, t) => execRaw(id, script, t),
    writeInline: (id, abs, data) => writeAbsBytes(id, abs, data),
  });

  const blobStaging = createBackendBlobStaging("smolmachines", (id, script, t) => execRaw(id, script, t), opts);

  const execExport = createExecExport({
    label: "smolmachines",
    exec: (id, script, t) => execRaw(id, script, t),
    readAbsBytes,
    defaultHomeDir: HOME_DIR,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(opts.credentialPaths ?? []).map(({ rel }) => rel),
  });

  async function recoveryFor(scopeId: string): Promise<Pick<ComputerStatus, "recovery">> {
    if (!homeSnapshots) return {};
    const stored = await store.get(scopeId);
    return {
      recovery: {
        strategy: "workspace_snapshot",
        ...(stored?.lastSnapshotMs ? { checkpointAtMs: stored.lastSnapshotMs } : {}),
        ...(stored?.snapshotError ? { error: stored.snapshotError } : {}),
      },
    };
  }

  return {
    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    ...execFileOps,
    ...blobStaging,
    provision(scope, provOpts) {
      if (!provOpts?.scratch) {
        const name = sandboxScopeName(prefix, scope);
        if (provOpts?.size) sizeByName.set(name, provOpts.size);
        else sizeByName.delete(name);
      }
      return base.provision(scope, provOpts);
    },
    run: base.run,
    writeFileBytes: base.writeFileBytes,
    writeFile: base.writeFile,
    readFileBytes: base.readFileBytes,
    readFile: base.readFile,
    exportFiles: execExport.exportFiles,

    ...(homeSnapshots
      ? {
          async persistHomeSnapshot(scopeId: string): Promise<void> {
            const name = sandboxScopeName(prefix, scopeId);
            await base.provisionQueue(scopeId, () =>
              advisoryLock.withLock(lifecycleKey(scopeId), async () => {
                await initializeMachine(name, scopeId);
                await snapshotHome(scopeId, name);
              }),
            );
          },
        }
      : {}),

    async computerStatus(scopeId: string): Promise<ComputerStatus> {
      const name = sandboxScopeName(prefix, scopeId);
      const recovery = await recoveryFor(scopeId);
      let info: MachineInfo | null;
      try {
        info = await findMachine(name);
      } catch (e) {
        return { ...recovery, machine: `lookup failed: ${errMessage(e)}`, guestResponsive: false };
      }
      if (!info)
        return { ...recovery, machine: "no machine provisioned yet", provisioned: false, guestResponsive: false };
      idByName.set(name, info.id);
      const machine = `machine ${info.id} ${info.state}${info.error ? `: ${info.error}` : ""}`;
      if (!isRunning(info)) {
        return {
          ...recovery,
          machine,
          listed: info.state,
          lifecycleState: "paused",
          provisioned: true,
          guestResponsive: false,
        };
      }
      let guestResponsive = false;
      let probeError: string | undefined;
      try {
        guestResponsive = (await execRaw(name, "true", GUEST_PROBE_TIMEOUT_SEC)).code === 0;
      } catch (e) {
        probeError = errMessage(e);
      }
      return {
        ...recovery,
        machine,
        listed: info.state,
        lifecycleState: "running",
        provisioned: true,
        guestResponsive,
        ...(probeError ? { probeError } : {}),
      };
    },

    async resizeComputer(scopeId: string, size: ComputerSize): Promise<void> {
      const name = sandboxScopeName(prefix, scopeId);
      const wanted = {
        ...(size.cpus ? { cpus: size.cpus } : {}),
        ...(size.memoryGb ? { memoryMb: size.memoryGb * 1024 } : {}),
      };
      await base.provisionQueue(scopeId, () =>
        advisoryLock.withLock(lifecycleKey(scopeId), async () => {
          const machine = await findMachine(name);
          if (!machine) return;
          const res = await api("POST", `${machinePath(machine.id)}/resize`, wanted);
          if (!res.ok) {
            const refusal = RESIZE_REFUSALS[res.status];
            throw new Error(`smolmachines resize ${name}: ${await httpFailure(res)}${refusal ? `; ${refusal}` : ""}`);
          }
          const applied = ((await res.json()) as MachineInfo).resources ?? {};
          if (
            applied.cpus !== (wanted.cpus ?? applied.cpus) ||
            applied.memoryMb !== (wanted.memoryMb ?? applied.memoryMb)
          )
            throw new Error(
              `smolmachines resize ${name}: asked for ${JSON.stringify(wanted)} but the machine reports ${JSON.stringify(applied)}`,
            );
        }),
      );
    },

    async destroyScope(scopeId: string): Promise<void> {
      return base.provisionQueue(scopeId, () =>
        advisoryLock.withLock(lifecycleKey(scopeId), async () => {
          await deleteMachine(sandboxScopeName(prefix, scopeId));
          await store.delete(scopeId);
        }),
      );
    },

    async teardown(handle, tdOpts?: TeardownOptions): Promise<void> {
      if (homeSnapshots && !handle.scratch && !tdOpts?.destroy) {
        const scope = base.scopeFor(handle.id) ?? "default";
        await base.provisionQueue(scope, () =>
          advisoryLock.withLock(lifecycleKey(scope), async () => {
            const stored = await store.get(scope);
            if (stored?.initializationPending) return;
            if (!tdOpts?.homeUnchanged) await mergeStored(scope, { homeDirty: true });
            if (!snapshotDue(stored, tdOpts, snapshotIntervalMs)) return;
            await attemptSnapshot(
              stored,
              (patch) => mergeStored(scope, patch),
              () => snapshotHome(scope, handle.id),
              (message) =>
                opts.onError?.({
                  category: "sandbox_snapshot",
                  code: "teardown_snapshot_failed",
                  message,
                  scopeLabel: scope,
                }),
            );
          }),
        );
      }
      return base.teardown(handle, tdOpts);
    },
  };
}
