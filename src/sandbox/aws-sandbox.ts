import { randomUUID } from "node:crypto";
import { cleanupFailedProvision } from "./sandbox.ts";
import { DeleteObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { s3Client } from "../persistence/s3.ts";
import { orgId as configOrgId } from "../config.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { createKeyedQueue, forEachConcurrent } from "../util/async.ts";
import { scopeStorageKey } from "../../cli/src/scope-storage-key.ts";
import { swallowAs, errMessage } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { commandScript, turnEnv, WORKSPACE_BASENAME } from "./sandbox-env.ts";
import { createExecProcessSessions, type ExecProcessIo } from "./exec-process-session.ts";
import {
  createBackendBlobStaging,
  createExecExport,
  createExecFileOps,
  posixJoin,
  type BlobStagingOptions,
} from "./exec-file-ops.ts";
import { AwsApiError, createMicrovmApi, createMicrovmClient, type AwsMicrovmApi } from "./aws-microvm-api.ts";
import type {
  AgentComputerProfile,
  ExecOptions,
  ExecResult,
  ProvisionOptions,
  Sandbox,
  SandboxHandle,
  TeardownOptions,
  ImageFor,
} from "./sandbox.ts";
import { visibleNotInstalled, visibleTools } from "./sandbox.ts";
import {
  attemptSnapshot,
  createHomeSnapshotOps,
  createS3SnapshotStore,
  HOME_SNAPSHOT_PRUNE,
  ROTATION_HOLD_MS,
  homeSnapshotKeys,
  isJobComputerScope,
  snapshotDue,
  type SnapshotBookkeeping,
} from "./home-snapshot.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import { claimThenBind } from "../tenants/claim.ts";
import {
  ephemeralCredLinkPaths,
  ephemeralCredLinkScript,
  type CredentialPathSpec,
} from "../credentials/resident-paths.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { TenantKeyedMap } from "./tenant-sandbox-shape.ts";

const HOME_DIR = "/root";
const WORKSPACE_DIR = `${HOME_DIR}/${WORKSPACE_BASENAME}`;
const HOME_TAR = "/tmp/agent-home.tar";
const SNAPSHOT_PRUNE = [...HOME_SNAPSHOT_PRUNE, "./.npm", "./.aws"];
const MAINTENANCE_CONCURRENCY = 4;

const DEFAULT_INGRESS = (region: string) =>
  `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:ALL_INGRESS`;
const DEFAULT_EGRESS = (region: string) =>
  `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`;

export interface StoredMicrovm extends SnapshotBookkeeping {
  microvmId: string;
  endpoint: string;
  imageVersion?: string;
  createdAtMs: number;
  lastActivityMs?: number;
  rotationHoldUntilMs?: number;
  provisioning?: boolean;
  orgId?: string;
}

export interface AwsSandboxOptions extends BlobStagingOptions {
  imageFor?: ImageFor;
  region: string;
  profile?: string;
  imageIdentifier: string;
  imageVersion?: string;
  executionRoleArn?: string;
  ingressConnectorArns?: string[];
  egressConnectorArns?: string[];
  egressProxyUrl?: string;
  s3Bucket: string;
  s3Prefix?: string;
  agentPort?: number;
  maxIdleDurationSeconds?: number;
  suspendedDurationSeconds?: number;
  maximumDurationInSeconds?: number;
  rotateAfterSeconds?: number;
  snapshotIntervalMs?: number;
  defaultTimeoutSec?: number;
  store: DurableMap<StoredMicrovm>;
  advisoryLock: AdvisoryLock;
  extraTools?: string[];
  layerToolFiles?: () => readonly LayerInstallFile[];
  credentialPaths?: CredentialPathSpec[];
  onError?: (e: { category: string; code: string; message: string; scopeLabel?: string }) => void;
  api?: AwsMicrovmApi;
  s3?: S3Client;
  fetchImpl?: typeof fetch;
}

interface BodyRef {
  microvmId: string;
  endpoint: string;
}

export function createAwsSandbox(opts: AwsSandboxOptions): Sandbox {
  const region = opts.region;
  const api =
    opts.api ??
    createMicrovmApi({
      region,
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
  const s3 =
    opts.s3 ??
    s3Client(region, {
      requestChecksumCalculation: "WHEN_REQUIRED",
      ...(opts.profile ? { profile: opts.profile } : {}),
    });
  const store = opts.store;
  const advisoryLock = opts.advisoryLock;
  const provisionQueue = createKeyedQueue<string>();
  const withScopeLock = <T>(scope: string, run: () => Promise<T>): Promise<T> =>
    provisionQueue(scope, () => advisoryLock.withLock(`aws-provision:${scope}`, run));
  const onError = opts.onError;

  const ingress = opts.ingressConnectorArns?.length ? opts.ingressConnectorArns : [DEFAULT_INGRESS(region)];
  const egress = opts.egressConnectorArns?.length ? opts.egressConnectorArns : [DEFAULT_EGRESS(region)];
  const s3Prefix = trimTrailingSlashes(opts.s3Prefix ?? "sandbox-home");
  const agentPort = opts.agentPort ?? 8080;
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 600;
  const maximumDurationInSeconds = opts.maximumDurationInSeconds ?? 28_800;
  const maxIdleDurationSeconds = opts.maxIdleDurationSeconds ?? 900;
  const rotateAfterMs = (opts.rotateAfterSeconds ?? 27_000) * 1000;
  const snapshotIntervalMs = opts.snapshotIntervalMs ?? 0;
  const credentialPaths = opts.credentialPaths ?? [];
  const installLayerTools = createLayerToolInstaller(opts.layerToolFiles ?? (() => []));

  const endpointById = new Map<string, string>();
  const scopeByMicrovm = new TenantKeyedMap<string>();
  const scratchByKey = new TenantKeyedMap<BodyRef>();
  const scratchKeyById = new TenantKeyedMap<string>();
  const activeScratch = new Map<string, number>();

  function reportError(category: string, code: string, message: string, scopeLabel?: string): void {
    onError?.({ category, code, message, ...(scopeLabel ? { scopeLabel } : {}) });
  }

  const s3LeafFor = (scope: string): string => `${scopeStorageKey(scope)}.tar`;

  const client = createMicrovmClient(api, {
    agentPort,
    tokenTtlMinutes: 30,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });

  async function resolveEndpoint(id: string): Promise<string> {
    const cached = endpointById.get(id);
    if (cached) return cached;
    const desc = await api.getMicrovm(id);
    if (!desc.endpoint) throw new Error(`microVM ${id} has no endpoint`);
    endpointById.set(id, desc.endpoint);
    return desc.endpoint;
  }

  async function execRaw(id: string, command: string, timeoutSec: number): Promise<ExecResult> {
    return client.execRaw(id, await resolveEndpoint(id), command, timeoutSec);
  }

  async function writeAbsBytes(id: string, absPath: string, data: Uint8Array): Promise<void> {
    await client.writeAbs(id, await resolveEndpoint(id), absPath, data);
  }

  async function readAbsBytes(id: string, absPath: string): Promise<Uint8Array | null> {
    return client.readAbs(id, await resolveEndpoint(id), absPath);
  }

  async function ensureRunning(id: string, observed?: Awaited<ReturnType<AwsMicrovmApi["getMicrovm"]>>): Promise<void> {
    await client.ensureRunning(id, await resolveEndpoint(id), observed);
  }

  const homeSnapshots = createHomeSnapshotOps<string>({
    label: "aws",
    homeDir: HOME_DIR,
    homeTarPath: HOME_TAR,
    network: opts,
    prunePaths: [...SNAPSHOT_PRUNE, ...ephemeralCredLinkPaths(credentialPaths).map(({ rel }) => `./${rel}`)],
    store: createS3SnapshotStore({ bucket: opts.s3Bucket, prefix: s3Prefix, s3, leafFor: s3LeafFor }),
    io: {
      runCommand: async (id, script, timeoutMs) => {
        const r = await execRaw(id, script, Math.ceil(timeoutMs / 1000));
        return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr };
      },
      readFileBytes: readAbsBytes,
      writeFileBytes: writeAbsBytes,
    },
  });

  const snapshotHome = async (scope: string, id: string, homeDirty = false): Promise<void> => {
    await homeSnapshots.snapshotHome(scope, id);
    await store.merge(scope, { lastSnapshotMs: Date.now(), homeDirty });
  };
  const hydrateHome = (scope: string, id: string): Promise<boolean> => homeSnapshots.hydrateHome(scope, id);

  const resolvedImageArns = new Map<string, string>();
  async function imageArn(identifier: string): Promise<string> {
    if (identifier.startsWith("arn:")) return identifier;
    const known = resolvedImageArns.get(identifier);
    if (known) return known;
    const img = await api.findImage(identifier);
    if (!img) throw new Error(`AWS sandbox image not found: ${identifier}`);
    resolvedImageArns.set(identifier, img.imageArn);
    return img.imageArn;
  }

  async function launchBody(scope?: string, sandboxId?: string): Promise<{ id: string; endpoint: string }> {
    const chosen = scope === undefined ? undefined : await opts.imageFor?.(scope, sandboxId);
    const run = await api.runMicrovm({
      imageIdentifier: await imageArn(chosen ?? opts.imageIdentifier),
      ...(opts.imageVersion && !chosen ? { imageVersion: opts.imageVersion } : {}),
      ingressNetworkConnectors: ingress,
      egressNetworkConnectors: egress,
      ...(opts.executionRoleArn ? { executionRoleArn: opts.executionRoleArn } : {}),
      idlePolicy: {
        autoResumeEnabled: true,
        maxIdleDurationSeconds,
        suspendedDurationSeconds: opts.suspendedDurationSeconds ?? 3600,
      },
      maximumDurationInSeconds,
      clientToken: randomUUID(),
    });
    try {
      if (scope)
        await store.put(scope, {
          microvmId: run.microvmId,
          endpoint: run.endpoint ?? "",
          createdAtMs: Date.now(),
          orgId: configOrgId(),
          provisioning: true,
        });
      const ready = await api.waitForState(run.microvmId, "RUNNING");
      const endpoint = run.endpoint ?? ready.endpoint;
      if (!endpoint) throw new Error(`microVM ${run.microvmId} has no endpoint`);
      endpointById.set(run.microvmId, endpoint);
      await client.waitDaemon(run.microvmId, endpoint);
      return { id: run.microvmId, endpoint };
    } catch (error) {
      try {
        await api.terminate(run.microvmId);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `AWS launch ${run.microvmId} failed and termination failed`, {
          cause: cleanupError,
        });
      }
      throw error;
    }
  }

  const rotationHeld = (stored: StoredMicrovm) => Date.now() < (stored.rotationHoldUntilMs ?? 0);

  async function ensureBody(
    scope: string,
    sandboxId?: string,
  ): Promise<{ id: string; endpoint: string; coldStart: boolean }> {
    return withScopeLock(scope, async () => {
      const stored = await store.get(scope);
      if (stored) {
        const desc = await api.tryGetMicrovm(stored.microvmId);
        const alive = desc && desc.state !== "TERMINATED" && desc.state !== "TERMINATING";
        const stale = Date.now() - stored.createdAtMs > rotateAfterMs;
        if (alive && stored.provisioning) await api.terminate(stored.microvmId);
        else if (alive) {
          endpointById.set(stored.microvmId, stored.endpoint);
          await ensureRunning(stored.microvmId, desc);
          const keep = async () => {
            await store.merge(scope, { lastActivityMs: Date.now() });
            scopeByMicrovm.set(stored.microvmId, scope);
            return { id: stored.microvmId, endpoint: stored.endpoint, coldStart: false };
          };
          if (!stale || rotationHeld(stored)) return keep();
          try {
            await snapshotHome(scope, stored.microvmId);
          } catch (e) {
            reportError("sandbox_snapshot", "rotate_snapshot_failed", errMessage(e), scope);
            await store.merge(scope, { rotationHoldUntilMs: Date.now() + ROTATION_HOLD_MS, homeDirty: true });
            return keep();
          }
          await api.terminate(stored.microvmId).catch(swallowAs("aws-sandbox: terminate on rotation", undefined));
        }
      }
      const body = await launchBody(scope, sandboxId);
      scopeByMicrovm.set(body.id, scope);
      let hydrated: boolean;
      try {
        hydrated = await hydrateHome(scope, body.id);
      } catch (e) {
        reportError("sandbox_hydrate", "hydrate_failed", errMessage(e), scope);
        scopeByMicrovm.delete(body.id);
        endpointById.delete(body.id);
        client.evict(body.id);
        await api.terminate(body.id).catch(swallowAs("aws-sandbox: terminate after failed hydrate", undefined));
        throw new Error(`aws provision: home hydration failed (${errMessage(e)}); not risking the stored snapshot`, {
          cause: e,
        });
      }
      await store.put(scope, {
        microvmId: body.id,
        endpoint: body.endpoint,
        ...(opts.imageVersion ? { imageVersion: opts.imageVersion } : {}),
        createdAtMs: Date.now(),
        ...(hydrated ? { lastSnapshotMs: Date.now(), homeDirty: false } : {}),
        orgId: configOrgId(),
      });
      return { id: body.id, endpoint: body.endpoint, coldStart: !hydrated };
    });
  }

  async function ensureScratch(key: string): Promise<{ id: string; endpoint: string; coldStart: boolean }> {
    return provisionQueue(`scratch:${key}`, async () => {
      const existing = scratchByKey.get(key);
      if (existing) {
        const desc = await api.tryGetMicrovm(existing.microvmId);
        if (desc && desc.state !== "TERMINATED" && desc.state !== "TERMINATING") {
          endpointById.set(existing.microvmId, existing.endpoint);
          await ensureRunning(existing.microvmId, desc);
          return { id: existing.microvmId, endpoint: existing.endpoint, coldStart: false };
        }
      }
      const body = await launchBody();
      scratchByKey.set(key, { microvmId: body.id, endpoint: body.endpoint });
      scratchKeyById.set(body.id, key);
      return { id: body.id, endpoint: body.endpoint, coldStart: true };
    });
  }

  const profile: AgentComputerProfile = {
    backend: "aws-microvm",
    writablePersistence: "snapshot_to_workspace",
    processSessions: true,
    parksOnTeardown: true,
    changesImageOnRestart: true,
    suspendsAfterIdleMs: maxIdleDurationSeconds * 1000,
    egressEnforcement: opts.egressProxyUrl ? "domain" : "none",
    spec: {
      os: "Linux; the default image is Amazon Linux 2023, glibc",
      runtimes: ["Node 24", "Python 3 (venv on PATH)"],
      get tools() {
        return visibleTools([
          "git",
          "curl",
          "wget",
          "jq",
          "unzip",
          "gnupg",
          "python3",
          "gh",
          "aws (CLI v2)",
          ...(opts.extraTools ?? []),
        ]);
      },
      get notInstalled() {
        return visibleNotInstalled(["gcloud", "kubectl", "glab"], opts.extraTools ?? []);
      },
      homeDir: HOME_DIR,
      workdir: WORKSPACE_DIR,
    },
  };

  const procIo: ExecProcessIo = {
    async run(handle, command, execOpts): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      await ensureRunning(handle.id);
      return execRaw(handle.id, command, timeoutSec);
    },
  };
  const procSessions = createExecProcessSessions(procIo);

  const mayRunJob = (id: string): Promise<boolean> =>
    procSessions
      .listProcesses({ id, rootDir: WORKSPACE_DIR, homeDir: HOME_DIR })
      .then((found) => found.some((p) => p.status.state === "running"))
      .catch(swallowAs("aws-sandbox: list jobs before an idle save", true));

  const saveHome = (
    scope: string,
    stored: StoredMicrovm,
    failureCode: string,
    stillInUse: () => Promise<boolean>,
  ): Promise<void> =>
    attemptSnapshot(
      stored,
      (patch) => store.merge(scope, patch),
      async () => {
        await ensureRunning(stored.microvmId);
        await snapshotHome(scope, stored.microvmId, await stillInUse());
      },
      (message) => reportError("sandbox_snapshot", failureCode, message, scope),
    );

  const execFileOps = createExecFileOps({
    label: "aws",
    exec: (id, script, t) => execRaw(id, script, t),
    writeInline: (id, abs, data) => writeAbsBytes(id, abs, data),
  });

  const execExport = createExecExport({
    label: "aws",
    exec: (id, script, t) => execRaw(id, script, t),
    readAbsBytes,
    defaultHomeDir: HOME_DIR,
    ephemeralCredentialPrefixes: ephemeralCredLinkPaths(credentialPaths).map(({ rel }) => rel),
  });

  const blobStaging = createBackendBlobStaging("aws", (id, script, t) => execRaw(id, script, t), opts);

  async function terminateBody(id: string): Promise<void> {
    const body = await api.tryGetMicrovm(id);
    if (!body || body.state === "TERMINATED") return;
    try {
      if (body.state !== "TERMINATING") await api.terminate(id);
      await api.waitForState(id, "TERMINATED", { timeoutMs: 60_000 });
    } catch (error) {
      if (!(error instanceof AwsApiError && error.status === 404)) throw error;
    }
  }

  function destroyStoredScope(scopeId: string, expectedId?: string): Promise<void> {
    return withScopeLock(scopeId, async () => {
      const stored = await store.get(scopeId);
      const id = expectedId ?? stored?.microvmId;
      if (id) await terminateBody(id);
      if (!expectedId || !stored || stored.microvmId === expectedId) {
        const { key, legacy } = homeSnapshotKeys(s3Prefix, s3LeafFor(scopeId));
        for (const Key of legacy === undefined ? [key] : [key, legacy])
          await s3.send(new DeleteObjectCommand({ Bucket: opts.s3Bucket, Key }));
        await store.delete(scopeId);
      }
      if (id) {
        client.evict(id);
        endpointById.delete(id);
        scopeByMicrovm.delete(id);
      }
    });
  }

  const sandbox: Sandbox = {
    destroyScope: (scopeId) => destroyStoredScope(scopeId),
    profile,
    startProcess: procSessions.startProcess,
    readProcess: procSessions.readProcess,
    writeStdin: procSessions.writeStdin,
    signalProcess: procSessions.signalProcess,
    listProcesses: procSessions.listProcesses,
    async peekProcesses(scope) {
      const stored = await store.get(scope);
      const body = stored && (await api.tryGetMicrovm(stored.microvmId));
      if (!body || body.state === "TERMINATED" || body.state === "TERMINATING") {
        const why = [body?.state ?? "not found", body?.stateReason].filter(Boolean).join(": ");
        reportError(
          "process_session",
          "computer_gone",
          `microVM ${stored?.microvmId ?? "(none stored)"} ${why}`,
          scope,
        );
        return [];
      }
      endpointById.set(stored.microvmId, stored.endpoint);
      return procSessions.listProcesses({ id: stored.microvmId, rootDir: WORKSPACE_DIR, homeDir: HOME_DIR });
    },
    ...execFileOps,
    ...blobStaging,

    async provision(scope: string, provOpts?: ProvisionOptions): Promise<SandboxHandle> {
      const scratch = provOpts?.scratch;
      const body = scratch ? await ensureScratch(scratch.key) : await ensureBody(scope, provOpts?.sandboxId);
      const id = body.id;
      endpointById.set(id, body.endpoint);
      const coldStart = body.coldStart;

      const env = turnEnv(opts.egressProxyUrl, provOpts);
      const handle: SandboxHandle = {
        id,
        rootDir: WORKSPACE_DIR,
        homeDir: HOME_DIR,
        coldStart,
        ...(scratch ? { scratch: true } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      };

      if (scratch) activeScratch.set(id, (activeScratch.get(id) ?? 0) + 1);
      try {
        await installLayerTools(
          {
            exec: (script, t) => execRaw(id, script, t),
            writeAbs: (abs, data) => writeAbsBytes(id, abs, data),
          },
          `mkdir -p ${shq(WORKSPACE_DIR)} && ${ephemeralCredLinkScript(HOME_DIR, credentialPaths)}`,
        );

        return handle;
      } catch (error) {
        if (scratch) await cleanupFailedProvision(sandbox, handle, error);
        throw error;
      }
    },

    async run(handle, command, execOpts?: ExecOptions): Promise<ExecResult> {
      const timeoutSec = execOpts?.timeoutMs ? Math.ceil(execOpts.timeoutMs / 1000) : defaultTimeoutSec;
      execOpts?.signal?.throwIfAborted();
      await ensureRunning(handle.id);
      const script = commandScript(handle, command);
      return execRaw(handle.id, script, timeoutSec);
    },

    async writeFileBytes(handle, relPath, data): Promise<void> {
      await writeAbsBytes(handle.id, posixJoin(handle.rootDir, relPath), data);
    },
    async writeFile(handle, relPath, data): Promise<void> {
      await sandbox.writeFileBytes(handle, relPath, Buffer.from(data, "utf8"));
    },
    async readFileBytes(handle, relPath): Promise<Uint8Array | null> {
      return readAbsBytes(handle.id, posixJoin(handle.rootDir, relPath));
    },
    async readFile(handle, relPath): Promise<string | null> {
      const bytes = await sandbox.readFileBytes(handle, relPath);
      return bytes === null ? null : Buffer.from(bytes).toString("utf8");
    },

    exportFiles: execExport.exportFiles,

    async teardown(handle, tdOpts?: TeardownOptions): Promise<void> {
      if (handle.scratch) {
        const remaining = (activeScratch.get(handle.id) ?? 1) - 1;
        if (remaining > 0) {
          activeScratch.set(handle.id, remaining);
          return;
        }
        activeScratch.delete(handle.id);
        const key = scratchKeyById.get(handle.id);
        if (key !== undefined && scratchByKey.get(key)?.microvmId === handle.id) scratchByKey.delete(key);
        scratchKeyById.delete(handle.id);
        if (tdOpts?.destroy) await api.terminate(handle.id);
        else await api.terminate(handle.id).catch(swallowAs("aws-sandbox: scratch terminate", undefined));
        client.evict(handle.id);
        endpointById.delete(handle.id);
        return;
      }

      if (tdOpts?.keepWarm && (!handle.runId || tdOpts.homeUnchanged)) return;

      const scope = scopeByMicrovm.get(handle.id) ?? (await scopeOf(handle.id));
      if (tdOpts?.destroy) {
        if (scope) await destroyStoredScope(scope, handle.id);
        else {
          await terminateBody(handle.id);
          client.evict(handle.id);
          endpointById.delete(handle.id);
        }
        return;
      }

      if (scope) {
        await withScopeLock(scope, async () => {
          const stored = await store.get(scope);
          if (stored?.microvmId !== handle.id) return;
          if (!tdOpts?.homeUnchanged) await store.merge(scope, { homeDirty: true });
          await store
            .merge(scope, { lastActivityMs: Date.now() })
            .catch(swallowAs("aws-sandbox: record teardown activity", undefined));
          if (!rotationHeld(stored) && snapshotDue(stored, tdOpts, snapshotIntervalMs))
            await saveHome(scope, stored, "teardown_snapshot_failed", async () => !!tdOpts?.keepWarm);
          if (tdOpts?.keepWarm) return;
          await api.suspend(handle.id).catch(swallowAs("aws-sandbox: suspend on teardown", undefined));
        });
      }
    },

    async restartComputer(scope): Promise<void> {
      await withScopeLock(scope, async () => {
        const stored = await store.get(scope);
        if (stored) {
          const id = stored.microvmId;
          const desc = await api.tryGetMicrovm(id);
          if (desc && desc.state !== "TERMINATED" && desc.state !== "TERMINATING") {
            if (!stored.provisioning)
              try {
                endpointById.set(id, stored.endpoint);
                await ensureRunning(id, desc);
                await snapshotHome(scope, id);
              } catch (e) {
                reportError("sandbox_snapshot", "restart_snapshot_failed", errMessage(e), scope);
                throw new Error(
                  `aws restart: saving the home failed, so the computer was not replaced; retry, or create another computer`,
                  { cause: e },
                );
              }
            await api.terminate(id);
          }
          await store.delete(scope);
          client.evict(id);
          endpointById.delete(id);
        }
      });
    },

    async reapDeepIdle(idleMs): Promise<{ reaped: number }> {
      const cutoff = idleMs > 0 ? Date.now() - idleMs : -Infinity;
      let reaped = 0;
      const idle = (rec: StoredMicrovm): boolean => !!rec.lastActivityMs && rec.lastActivityMs <= cutoff;
      const unsaved = (scope: string, rec: StoredMicrovm): boolean =>
        !rec.provisioning && !rotationHeld(rec) && !isJobComputerScope(scope) && rec.homeDirty !== false;
      const due = (scope: string, rec: StoredMicrovm): boolean =>
        !(rec.orgId && rec.orgId !== configOrgId()) && (idle(rec) || unsaved(scope, rec));
      const maintain = async (scope: string): Promise<void> => {
        const rec = await store.get(scope);
        if (!rec || !due(scope, rec)) return;
        const desc = await api.tryGetMicrovm(rec.microvmId);
        if (!desc || desc.state === "TERMINATED" || desc.state === "TERMINATING") {
          if (unsaved(scope, rec))
            reportError("sandbox_snapshot", "home_lost", `microVM ${rec.microvmId} ended with an unsaved home`, scope);
          await store.delete(scope);
          return;
        }
        endpointById.set(rec.microvmId, rec.endpoint);
        if (!idle(rec)) {
          if (desc.state === "SUSPENDED")
            await saveHome(scope, rec, "idle_snapshot_failed", () => mayRunJob(rec.microvmId));
          return;
        }
        if (rec.homeDirty || !rec.lastSnapshotMs || (rec.lastActivityMs ?? 0) > rec.lastSnapshotMs) {
          await ensureRunning(rec.microvmId);
          await snapshotHome(scope, rec.microvmId);
        }
        await api.terminate(rec.microvmId);
        await store.delete(scope);
        reaped++;
      };
      await claimThenBind(store.claimTenants, async () => {
        const listed = (await store.entries()).filter(([scope, rec]) => due(scope, rec));
        await forEachConcurrent(listed, MAINTENANCE_CONCURRENCY, ([scope]) =>
          withScopeLock(scope, () => maintain(scope)).catch((e: unknown) =>
            reportError("sandbox_reap", "deep_idle_reap_failed", errMessage(e), scope),
          ),
        );
      });
      return { reaped };
    },
  };

  async function scopeOf(microvmId: string): Promise<string | undefined> {
    const cached = scopeByMicrovm.get(microvmId);
    if (cached) return cached;
    for (const [scope, rec] of await store.entries()) if (rec.microvmId === microvmId) return scope;
    return undefined;
  }

  return sandbox;
}
