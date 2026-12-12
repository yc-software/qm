import { createHash, createHmac, randomBytes } from "node:crypto";
import { LRUCache } from "lru-cache";
import { ClientError, SandboxEndedError, SandboxNotFoundError } from "@renderinc/sdk";
import type { DurableMap } from "../persistence/durable-map.ts";
import { createNoopAdvisoryLock, type AdvisoryLock } from "../persistence/advisory-lock.ts";
import { assertRenderRegion } from "../../cli/src/render-source.ts";
import { createSdkRenderClient, type RenderClient } from "../sandbox/render-client.ts";
import { makeTar } from "../sandbox/tar.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { createKeyedQueue, sleep } from "../util/async.ts";
import { errMessage, execFailure, reportFailure, reportFailureAs } from "../util/errors.ts";
import type { DeployProvider } from "./deploy-provider.ts";
import type { AppVersion, DeployEndpoint, PublishedApp } from "./deploy-store.ts";
import type { RenderDeployArtifacts } from "./render-deploy-artifacts.ts";
import {
  createRenderRunnerBuilder,
  RENDER_DATA_DIR,
  RENDER_RUNNER_ROOT,
  renderAppDataFsName,
} from "./render-runner-image.ts";
import { appEnv, appReporter, type AppErrorSink } from "./shared-deploy-provider.ts";

const RENDER_APP_AUTH_HEADER = "x-qm-render-app-token";
const GATEWAY_TOKEN_TTL_MS = 30 * 60_000;
const GATEWAY_TOKEN_STEP_MS = 10 * 60_000;
const STARTUP_LOG_BYTES = 4_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const RESOLVE_SLICE_MS = 5_000;
const RUNNING_PROBE_GRACE_MS = 15_000;
const RESOLVE_CACHE_MS_DEFAULT = 15_000;
const RESOLVE_CACHE_MAX = 500;
const MAX_POLL_INTERVAL_MS = 2_000;
type Port = 80 | 81;

export function renderGatewayToken(secret: string, expiresAtMs: number): string {
  return `${expiresAtMs}.${createHmac("sha256", secret).update(String(expiresAtMs)).digest("base64url")}`;
}

function renderAppEndpoint(host: string, token: string): DeployEndpoint {
  const expiresAtMs = Math.ceil((Date.now() + GATEWAY_TOKEN_TTL_MS) / GATEWAY_TOKEN_STEP_MS) * GATEWAY_TOKEN_STEP_MS;
  return {
    host,
    port: 443,
    tls: true,
    proxyHeaders: { [RENDER_APP_AUTH_HEADER]: renderGatewayToken(token, expiresAtMs), connection: "close" },
  };
}

async function probeRenderApp(address: DeployEndpoint, nonce: string, fetchImpl = fetch) {
  const response = await fetchImpl(`https://${address.host}:${address.port}/__qm_ready`, {
    headers: address.proxyHeaders,
    redirect: "manual",
    signal: AbortSignal.timeout(3_000),
  });
  await response.body?.cancel();
  const header = response.headers.get("x-qm-render-app-ready");
  return {
    status: response.status,
    header,
    ready: response.status === 204 && header === nonce,
  };
}

export interface StoredRenderDeploy {
  deploymentId: string;
  sandboxId?: string;
  host?: string;
  token: string;
  liveVersion?: number;
  suspended: boolean;
  runtime?: { digest: string; envDigest?: string; port: 80 | 81; nonce: string };
  attempt?: { sandboxId: string; port: 80 | 81 };
  retirement?: { sandboxId: string; port: 80 | 81 };
}

export interface RenderDeployProviderOptions {
  apiKey: string;
  workspaceId: string;
  region?: "oregon";
  store: DurableMap<StoredRenderDeploy>;
  artifacts: RenderDeployArtifacts;
  sandboxClient?: RenderClient;
  onError?: AppErrorSink;
  deployTimeoutMs?: number;
  pollIntervalMs?: number;
  resolveCacheMs?: number;
  fetchImpl?: typeof fetch;
  advisoryLock?: AdvisoryLock;
}

function publicAddress(raw: string, token: string): DeployEndpoint {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.origin + "/" !== url.href || url.port)
    throw new Error("Render returned an invalid sandbox ingress URL");
  return renderAppEndpoint(url.hostname, token);
}

const missing = (error: unknown) =>
  error instanceof SandboxNotFoundError ||
  error instanceof SandboxEndedError ||
  (error instanceof ClientError && error.statusCode === 404);
const forbidden = (error: unknown) => error instanceof ClientError && error.statusCode === 403;
const PERMISSION_MESSAGE =
  "RENDER_API_KEY requires Render Sandboxes and Shared Filesystems read/write permissions to deploy apps.";
const permissionFailure = (error: unknown) =>
  forbidden(error) ? new Error(`${PERMISSION_MESSAGE} (${errMessage(error)})`, { cause: error }) : error;
const remainingSignal = (deadline: number) => AbortSignal.timeout(Math.max(1, deadline - Date.now()));
const nextDelay = (current: number) => Math.min(MAX_POLL_INTERVAL_MS, Math.max(1, current * 2));

export function createRenderDeployProvider(opts: RenderDeployProviderOptions): DeployProvider {
  assertRenderRegion(opts.region);
  const client = opts.sandboxClient ?? createSdkRenderClient(opts);
  const runner = createRenderRunnerBuilder(client);
  const save = (record: StoredRenderDeploy) => opts.store.put(record.deploymentId, record);
  const wakeTimeout = opts.deployTimeoutMs ?? 90_000;
  const deployTimeout = opts.deployTimeoutMs ?? 240_000;
  const pause = opts.pollIntervalMs ?? 250;
  const resolveCacheMs = opts.resolveCacheMs ?? RESOLVE_CACHE_MS_DEFAULT;
  const locks = opts.advisoryLock ?? createNoopAdvisoryLock();
  const queue = createKeyedQueue();
  const resolveState = new LRUCache<string, "ready" | "unhealthy">({
    max: RESOLVE_CACHE_MAX,
    ttl: Math.max(RUNNING_PROBE_GRACE_MS, resolveCacheMs),
  });
  const checks = new Map<string, Promise<DeployEndpoint | null>>();

  const serialized = <T>(appId: string, fn: () => Promise<T>) =>
    queue(appId, () => locks.withLock(`render-provider:${appId}`, fn));

  async function run(id: string, command: string, stage: string, signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS)) {
    const result = await client.execCommand(id, command, signal);
    if (result.exitCode !== 0) throw execFailure(stage, { ...result, code: result.exitCode });
    return result.stdout;
  }

  async function isSandboxGone(sandboxId: string, originalError: unknown): Promise<boolean> {
    if (missing(originalError)) return true;
    try {
      const sandbox = await client.get(sandboxId);
      return !sandbox || sandbox.status === "terminated" || sandbox.status === "errored";
    } catch (lookupError) {
      throw new AggregateError(
        [originalError, lookupError],
        `${errMessage(originalError)}; sandbox status check also failed: ${errMessage(lookupError)}`,
        { cause: lookupError },
      );
    }
  }

  async function retireSlot(id: string, port: Port): Promise<void> {
    try {
      await run(
        id,
        `node ${RENDER_RUNNER_ROOT}/preview-slot.mjs retire ${port}`,
        "Retire Render app slot",
        AbortSignal.timeout(wakeTimeout + CLEANUP_TIMEOUT_MS),
      );
    } catch (error) {
      if (!(await isSandboxGone(id, error))) throw error;
    }
  }

  async function retirePrevious(record: StoredRenderDeploy): Promise<StoredRenderDeploy> {
    const target = record.retirement;
    if (!target) return record;
    if (target.sandboxId === record.sandboxId && (!record.runtime || target.port === record.runtime.port))
      throw new Error(`Refusing to retire active Render app ${record.sandboxId}`);
    try {
      await retireSlot(target.sandboxId, target.port);
    } catch (error) {
      if (forbidden(error)) throw permissionFailure(error);
      throw new Error(
        `Render app version ${record.liveVersion} is active. Retirement of ${target.sandboxId} port ${target.port} is pending. Retry the deploy to finish cleanup.`,
        { cause: error },
      );
    }
    const cleared = { ...record };
    delete cleared.retirement;
    await save(cleared);
    return cleared;
  }

  async function clearStaleAttempt(record: StoredRenderDeploy): Promise<StoredRenderDeploy> {
    const stale = record.attempt;
    if (!stale) return record;
    try {
      if (stale.sandboxId !== record.sandboxId) {
        await client.terminate(stale.sandboxId);
      } else if (!record.runtime || stale.port !== record.runtime.port) {
        await retireSlot(stale.sandboxId, stale.port);
      }
    } catch (error) {
      throw permissionFailure(error);
    }
    const cleaned = { ...record };
    delete cleaned.attempt;
    await save(cleaned);
    return cleaned;
  }

  async function terminateAppSandboxes(
    appId: string,
    record: StoredRenderDeploy | null,
    keepSandboxId?: string,
  ): Promise<void> {
    const ids = new Set((await client.listLive(renderAppDataFsName(appId))).map(({ id }) => id));
    if (record?.sandboxId) ids.add(record.sandboxId);
    if (record?.attempt) ids.add(record.attempt.sandboxId);
    if (record?.retirement) ids.add(record.retirement.sandboxId);
    if (keepSandboxId) ids.delete(keepSandboxId);
    await Promise.all([...ids].map((id) => client.terminate(id)));
  }

  async function probe(address: DeployEndpoint, nonce: string): Promise<Error | null> {
    try {
      const result = await probeRenderApp(address, nonce, opts.fetchImpl);
      if (result.ready) return null;
      if (result.status === 204) {
        return new Error(
          result.header
            ? "Render app readiness nonce mismatch"
            : "Render app returned HTTP 204 without readiness header",
        );
      }
      return new Error(`Render app failed readiness (HTTP ${result.status})`);
    } catch (error) {
      return new Error("Render app readiness request failed", { cause: error });
    }
  }

  const wake = (id: string, deadline: number) =>
    run(id, "true", `Wake Render sandbox ${id}`, remainingSignal(deadline));

  async function waitReady(address: DeployEndpoint, nonce: string, deadline: number) {
    for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
      const failure = await probe(address, nonce);
      if (!failure) return;
      if (Date.now() >= deadline) throw failure;
      await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
    }
  }

  async function ensureRunning(sandboxId: string, deadline: number): Promise<boolean> {
    for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
      const sandbox = await client.get(sandboxId);
      if (!sandbox || sandbox.status === "terminated" || sandbox.status === "errored") {
        reportFailure(
          "Render app sandbox unavailable before update",
          new Error(`Sandbox ${sandboxId} is ${sandbox?.status ?? "missing"}`),
          sandboxId,
        );
        return false;
      }
      if (sandbox.status === "running") return true;
      if (sandbox.status === "suspended") {
        try {
          await wake(sandboxId, deadline);
          return true;
        } catch (error) {
          if (missing(error)) {
            reportFailure("Render app sandbox disappeared during wake", error, sandboxId);
            return false;
          }
          throw error;
        }
      }
      if (Date.now() >= deadline) throw new Error(`Render app ${sandboxId} is still ${sandbox.status}`);
      await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
    }
  }

  async function resolve(
    app: PublishedApp,
    record: StoredRenderDeploy,
    deadline = Date.now() + wakeTimeout,
  ): Promise<{ endpoint: DeployEndpoint | null; nonce: string }> {
    const { sandboxId, host, runtime } = record;
    const nonce = runtime?.nonce ?? "";
    if (!sandboxId || !host || !runtime) return { endpoint: null, nonce };
    const address = renderAppEndpoint(host, record.token);
    const readinessFailure = await probe(address, runtime.nonce);
    if (!readinessFailure) return { endpoint: address, nonce };
    const current = await opts.store.get(app.id);
    if (!current || current.suspended) return { endpoint: null, nonce: current?.runtime?.nonce ?? "" };
    if (current.runtime?.nonce !== runtime.nonce) return resolve(app, current, deadline);
    let woke = false;
    let runningDeadline: number | undefined;
    for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
      const sandbox = await client.get(sandboxId);
      if (!sandbox || sandbox.status === "terminated" || sandbox.status === "errored") {
        reportFailure(
          "Replace unavailable Render app",
          new Error(`Sandbox ${sandboxId} is ${sandbox?.status ?? "missing"}`, { cause: readinessFailure }),
          app.id,
        );
        return { endpoint: null, nonce };
      }
      if (sandbox.status === "suspended") {
        woke = true;
        runningDeadline = undefined;
        try {
          await wake(sandboxId, deadline);
        } catch (error) {
          if (!missing(error)) throw error;
          reportFailure("Replace unavailable Render app", error, app.id);
          return { endpoint: null, nonce };
        }
      }
      if (sandbox.status === "suspended" || sandbox.status === "running") {
        if (!woke && sandbox.status === "running") {
          runningDeadline ??= Math.min(deadline, Date.now() + RUNNING_PROBE_GRACE_MS);
        }
        const cap = !woke && runningDeadline !== undefined ? runningDeadline : deadline;
        const sliceDeadline = Math.min(cap, Date.now() + RESOLVE_SLICE_MS);
        try {
          await waitReady(address, runtime.nonce, sliceDeadline);
          return { endpoint: address, nonce };
        } catch (error) {
          if (!woke && runningDeadline !== undefined && Date.now() >= runningDeadline) {
            reportFailure(
              "Replace unresponsive Render app",
              new Error(`Sandbox ${sandboxId} is running but failed readiness`, { cause: error }),
              app.id,
            );
            return { endpoint: null, nonce };
          }
          if (Date.now() >= deadline) throw error;
          const latest = await opts.store.get(app.id);
          if (!latest || latest.suspended) return { endpoint: null, nonce: latest?.runtime?.nonce ?? "" };
          if (latest.runtime?.nonce !== runtime.nonce) return resolve(app, latest, deadline);
          continue;
        }
      }
      if (Date.now() >= deadline) throw new Error(`Render app ${sandboxId} is still ${sandbox.status}`);
      await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
      const latest = await opts.store.get(app.id);
      if (!latest || latest.suspended) return { endpoint: null, nonce: latest?.runtime?.nonce ?? "" };
      if (latest.runtime?.nonce !== runtime.nonce) return resolve(app, latest, deadline);
    }
  }

  function inactiveRecord(appId: string, previous: StoredRenderDeploy | null, suspended = true): StoredRenderDeploy {
    return {
      deploymentId: appId,
      token: previous?.token ?? randomBytes(32).toString("base64url"),
      suspended,
    };
  }

  async function applyInternal(app: PublishedApp, version: AppVersion): Promise<DeployEndpoint> {
    const stored = await opts.store.get(app.id);
    let record: StoredRenderDeploy;
    if (stored?.suspended && stored.sandboxId) {
      await terminateAppSandboxes(app.id, stored);
      await opts.artifacts.revoke(app.id);
      record = inactiveRecord(app.id, stored, true);
      await save(record);
    } else {
      record = stored
        ? await retirePrevious(stored)
        : await opts.store.putIfAbsent(app.id, inactiveRecord(app.id, null));
      record = await clearStaleAttempt(record);
    }
    const assets = await runner.assets();
    const runtimeEnv = appEnv(version.env);
    const timeouts = { lifetimeSec: 0, idleTimeoutSec: app.alwaysOn ? 0 : 10 * 60 };
    const digest = createHash("sha256")
      .update(assets.digest)
      .update(
        JSON.stringify({
          timeoutSeconds: timeouts.lifetimeSec,
          idleTimeoutSeconds: timeouts.idleTimeoutSec,
          mountPath: RENDER_DATA_DIR,
        }),
      )
      .digest("hex");
    const envDigest = createHash("sha256")
      .update(JSON.stringify(Object.entries(runtimeEnv).sort(([a], [b]) => a.localeCompare(b))))
      .digest("hex");
    let unhealthySandbox = false;
    if (
      record.sandboxId &&
      record.host &&
      record.liveVersion === version.version &&
      record.runtime?.digest === digest &&
      record.runtime.envDigest === envDigest
    ) {
      const currentAddress = renderAppEndpoint(record.host, record.token);
      const probeFailure = await probe(currentAddress, record.runtime.nonce);
      if (!probeFailure) {
        if (resolveCacheMs > 0) resolveState.set(record.runtime.nonce, "ready", { ttl: resolveCacheMs });
        return currentAddress;
      }
      const sandbox = await client.get(record.sandboxId);
      if (
        sandbox &&
        (sandbox.status === "suspended" || sandbox.status === "resuming" || sandbox.status === "creating")
      ) {
        const woke = await resolve(app, record);
        if (woke.endpoint) return woke.endpoint;
      }
      reportFailure(
        "Replace unhealthy Render app",
        new Error(`Sandbox ${record.sandboxId} is ${sandbox?.status ?? "missing"}`, { cause: probeFailure }),
        app.id,
      );
      unhealthySandbox = true;
    }
    const artifact = await opts.artifacts.prepare(app, version);
    const nonce = randomBytes(32).toString("base64url");
    const previous = record.runtime;
    let port: Port = previous?.port === 80 ? 81 : 80;
    let sandboxId: string | undefined;
    let activating = false;
    let booting = false;
    const attempt = (id: string) => save({ ...record, attempt: { sandboxId: id, port } });

    async function start(id: string, deadline: number, exposedUrl?: string) {
      booting = true;
      const manifest = Buffer.from(
        JSON.stringify({
          ...artifact,
          runtimeEnv,
          readinessNonce: nonce,
          gatewayToken: record.token,
        }),
      );
      const address = publicAddress(exposedUrl ?? (await client.publicUrl(id, port)), record.token);
      const archive = await makeTar([{ path: `${port}.next/app.json`, mode: 0o600, data: manifest }]);
      await client.writeTarBytes(id, RENDER_RUNNER_ROOT, archive, remainingSignal(deadline));
      await run(
        id,
        [
          "set -eu; umask 077",
          `: > ${RENDER_RUNNER_ROOT}/${port}.log`,
          `node ${RENDER_RUNNER_ROOT}/preview-slot.mjs start ${port}`,
        ].join("\n"),
        "Render app launch",
        remainingSignal(deadline),
      );
      await waitReady(address, nonce, deadline);
      return address;
    }

    try {
      let address: DeployEndpoint | undefined;
      if (!unhealthySandbox && record.sandboxId && previous?.digest === digest) {
        const deadline = Date.now() + deployTimeout;
        if (await ensureRunning(record.sandboxId, deadline)) {
          sandboxId = record.sandboxId;
          await attempt(sandboxId);
          try {
            address = await start(sandboxId, deadline);
          } catch (error) {
            if (!(await isSandboxGone(sandboxId, error))) throw error;
            reportFailure("Replace missing Render app", error, `${sandboxId} port ${port}`);
          }
        }
      }
      if (!address) {
        await runner.ensureSnapshot(locks);
        port = 80;
        sandboxId = undefined;
        booting = false;
        if (record.runtime?.nonce) resolveState.delete(record.runtime.nonce);
        await terminateAppSandboxes(app.id, record);
        record = inactiveRecord(app.id, record, false);
        await save(record);
        const name = renderAppDataFsName(app.id);
        const candidate = await runner.createSandbox(locks, {
          name,
          ...timeouts,
          plan: "1c-2g",
          exposePorts: [80, 81],
          sharedFilesystems: [{ name, mountPath: RENDER_DATA_DIR }],
          onCreated: async (id) => {
            sandboxId = id;
            await attempt(id);
          },
        });
        sandboxId = candidate.id;
        const exposedUrl = candidate.exposedPorts?.find((entry) => entry.port === port)?.url;
        address = await start(sandboxId, Date.now() + deployTimeout, exposedUrl);
      }
      const sameSandbox = record.sandboxId === sandboxId && previous;
      const active: StoredRenderDeploy = {
        deploymentId: record.deploymentId,
        sandboxId,
        host: address.host,
        token: record.token,
        liveVersion: version.version,
        suspended: false,
        runtime: { digest, envDigest, port, nonce },
        ...(sameSandbox ? { retirement: { sandboxId: record.sandboxId!, port: previous.port } } : {}),
      };
      activating = true;
      await save(active);
      if (resolveCacheMs > 0) resolveState.set(nonce, "ready", { ttl: resolveCacheMs });
      if (sameSandbox) {
        await retirePrevious(active);
        await terminateAppSandboxes(app.id, active, sandboxId).catch(
          reportFailureAs("Terminate stray Render app sandboxes", undefined, app.id),
        );
      }
      return address;
    } catch (error) {
      if (activating) throw permissionFailure(error);
      const path = `${RENDER_RUNNER_ROOT}/${port}.log`;
      let detail = forbidden(error)
        ? `Render app failed to start: ${PERMISSION_MESSAGE} (${errMessage(error)})`
        : `Render app failed to start: ${errMessage(error)}`;
      const report = appReporter(opts.onError, app, {
        ...runtimeEnv,
        artifactToken: artifact.token,
        gatewayToken: record.token,
      });
      try {
        if (sandboxId && booting) {
          const output = await run(
            sandboxId,
            `tail -c ${STARTUP_LOG_BYTES} ${path}`,
            "Read failed app startup log",
          ).catch((readError: unknown) => {
            reportFailure("Read failed Render app log", readError, sandboxId);
            return `(the app log could not be read: ${errMessage(readError)})`;
          });
          detail += `\nRedacted startup excerpt (last ${STARTUP_LOG_BYTES} bytes):\n${output || "(none)"}`;
        }
        if (!record.sandboxId) await opts.artifacts.revoke(app.id);
        if (sandboxId) {
          const failedId = sandboxId;
          const cleanup = failedId === record.sandboxId ? retireSlot(failedId, port) : client.terminate(failedId);
          await cleanup.catch(async (cleanupFailure: unknown) => {
            await attempt(failedId).catch(
              reportFailureAs("Record unconfirmed Render app cleanup", undefined, `${failedId} port ${port}`),
            );
            throw cleanupFailure;
          });
        } else if (!record.sandboxId && !record.suspended) {
          await terminateAppSandboxes(app.id, record);
        }
        await save(record.sandboxId ? { ...record, attempt: undefined } : inactiveRecord(app.id, record, true));
      } catch (cleanupError) {
        const message = report("app_start_failed", `${detail}\nCleanup failed: ${errMessage(cleanupError)}`).message;
        throw new AggregateError([error, cleanupError], message, { cause: cleanupError });
      }
      throw new Error(report("app_start_failed", detail).message, { cause: error });
    }
  }

  return {
    profile: { managedScaleToZero: true, dataDir: RENDER_DATA_DIR },

    apply: (app, version) => serialized(app.id, () => applyInternal(app, version)),

    setAlwaysOn: (app, alwaysOn, version) =>
      serialized(app.id, async () => {
        const record = await opts.store.get(app.id);
        if (!record?.sandboxId || !record.runtime) return;
        const target =
          version?.version === record.liveVersion
            ? version
            : app.versions.find((candidate) => candidate.version === record.liveVersion);
        if (!target) throw new Error("Cannot find the deployed Render app version");
        return await applyInternal({ ...app, alwaysOn }, target);
      }),

    async resolveEndpoint(app) {
      if (app.status === "archived") return null;
      const record = await opts.store.get(app.id);
      if (!record || record.suspended || record.liveVersion === undefined) return null;
      const key = record.runtime?.nonce;
      if (!key || !record.host) return null;
      const cached = resolveState.get(key);
      if (resolveCacheMs > 0 && cached === "ready") return renderAppEndpoint(record.host, record.token);
      const running = checks.get(key);
      if (running) return running;
      const host = record.host;
      const token = record.token;
      const check = (async () => {
        if (cached === "unhealthy") {
          const address = renderAppEndpoint(host, token);
          if (!(await probe(address, key))) {
            if (resolveCacheMs > 0) resolveState.set(key, "ready", { ttl: resolveCacheMs });
            else resolveState.delete(key);
            return address;
          }
          return null;
        }
        const { endpoint, nonce } = await resolve(app, record);
        if (nonce === key) {
          if (endpoint) {
            if (resolveCacheMs > 0) resolveState.set(key, "ready", { ttl: resolveCacheMs });
          } else {
            resolveState.set(key, "unhealthy", { ttl: RUNNING_PROBE_GRACE_MS });
          }
        }
        return endpoint;
      })().finally(() => checks.delete(key));
      checks.set(key, check);
      return check;
    },

    async sweep() {
      await claimThenBind(opts.store.claimTenants, async () => {
        for (const [id, record] of await opts.store.entries()) {
          const pendingCleanup = Boolean(
            record.attempt ||
            record.retirement ||
            (!record.sandboxId && !record.suspended) ||
            (record.suspended && record.sandboxId),
          );
          if (!pendingCleanup) continue;
          await queue(id, () =>
            locks.tryWithLock(`render-provider:${id}`, async () => {
              const latest = await opts.store.get(id);
              if (!latest) return;
              if ((!latest.sandboxId && !latest.suspended) || (latest.suspended && latest.sandboxId)) {
                await terminateAppSandboxes(id, latest);
                await opts.artifacts.revoke(id);
                await save(inactiveRecord(id, latest, true));
                return;
              }
              const settled = await retirePrevious(latest);
              await clearStaleAttempt(settled);
            }),
          ).catch(reportFailureAs("Sweep pending Render app cleanup", undefined, id));
        }
      });
    },

    destroy: (app) =>
      serialized(app.id, async () => {
        const record = await opts.store.get(app.id);
        if (record?.runtime?.nonce) resolveState.delete(record.runtime.nonce);
        if (record && !record.suspended && record.sandboxId) {
          const suspending: StoredRenderDeploy = { ...record, suspended: true };
          delete suspending.host;
          delete suspending.runtime;
          delete suspending.retirement;
          delete suspending.attempt;
          await save(suspending);
        }
        await terminateAppSandboxes(app.id, record);
        await opts.artifacts.revoke(app.id);
        await save(inactiveRecord(app.id, record));
      }),

    async logs(app, { tailLines }) {
      const record = await opts.store.get(app.id);
      if (!record?.sandboxId || !record.runtime) return null;
      const id = record.sandboxId;
      const port = record.runtime.port;
      if (!Number.isSafeInteger(tailLines) || tailLines < 1) throw new Error("Invalid Render app log line count");
      const deadline = Date.now() + wakeTimeout;
      for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
        const sandbox = await client.get(id);
        if (!sandbox || sandbox.status === "terminated" || sandbox.status === "errored") return null;
        if (sandbox.status === "running" || sandbox.status === "suspended") break;
        if (Date.now() >= deadline) throw new Error(`Render app ${id} is still ${sandbox.status}`);
        await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
      }
      try {
        return await run(
          id,
          `tail -n ${tailLines} ${RENDER_RUNNER_ROOT}/${port}.log`,
          "Read Render app log",
          remainingSignal(deadline),
        );
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}
