import { createHash, createHmac, randomBytes } from "node:crypto";
import { LRUCache } from "lru-cache";
import { ClientError, SandboxEndedError, SandboxNotFoundError } from "@renderinc/sdk";
import type { DurableMap } from "../persistence/durable-map.ts";
import { createNoopAdvisoryLock, type AdvisoryLock } from "../persistence/advisory-lock.ts";
import { createSdkRenderClient, type RenderClient } from "../sandbox/render-client.ts";
import { makeTar } from "../sandbox/tar.ts";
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

const GATEWAY_UNAVAILABLE_EXIT = 75;

const RENDER_APP_AUTH_HEADER = "x-qm-render-app-token";
const GATEWAY_TOKEN_TTL_MS = 30 * 60_000;
const GATEWAY_TOKEN_STEP_MS = 10 * 60_000;
const STARTUP_LOG_BYTES = 4_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const INGRESS_WAKE_PROBE_MS = 60_000;
const FAST_PROBE_TIMEOUT_MS = 3_000;
const RUNNING_PROBE_GRACE_MS = 15_000;
const RESOLVE_CACHE_MS_DEFAULT = 15_000;
const RESOLVE_CACHE_MAX = 500;
const MAX_POLL_INTERVAL_MS = 2_000;
const APP_PORT = 80;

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

async function probeRenderApp(
  address: DeployEndpoint,
  nonce: string,
  fetchImpl = fetch,
  signal: AbortSignal = AbortSignal.timeout(FAST_PROBE_TIMEOUT_MS),
) {
  const response = await fetchImpl(`https://${address.host}:${address.port}/__qm_ready`, {
    headers: address.proxyHeaders,
    redirect: "manual",
    signal,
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
  runtime?: { digest: string; envDigest?: string; nonce: string };
}

export interface RenderDeployProviderOptions {
  apiKey: string;
  workspaceId: string;
  store: DurableMap<StoredRenderDeploy>;
  appEnv?: (app: PublishedApp) => Promise<Record<string, string>>;
  setEndpoint: (id: string, endpoint: DeployEndpoint) => Promise<void>;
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
const wakeProbeSignal = (deadline: number) =>
  AbortSignal.timeout(Math.max(1, Math.min(INGRESS_WAKE_PROBE_MS, deadline - Date.now())));
const nextDelay = (current: number) => Math.min(MAX_POLL_INTERVAL_MS, Math.max(1, current * 2));

function parseReloadFailure(stdout: string, stderr: string, exitCode: number): { error: string; logExcerpt?: string } {
  try {
    const parsed = JSON.parse(stdout) as { error?: unknown; logExcerpt?: unknown };
    if (typeof parsed.error === "string") {
      return {
        error: parsed.error,
        ...(typeof parsed.logExcerpt === "string" ? { logExcerpt: parsed.logExcerpt } : {}),
      };
    }
  } catch {
    return { error: execFailure("Render app reload", { stdout, stderr, code: exitCode }).message };
  }
  return { error: execFailure("Render app reload", { stdout, stderr, code: exitCode }).message };
}

export function createRenderDeployProvider(opts: RenderDeployProviderOptions): DeployProvider {
  const client = opts.sandboxClient ?? createSdkRenderClient(opts);
  const runner = createRenderRunnerBuilder(client);
  async function load(id: string) {
    const record = await opts.store.get(id);
    if (record && ("serviceId" in record || "environmentId" in record))
      throw new Error(
        `Stop core and run scripts/render-migrate-apps.ts --apply before upgrading legacy Render app ${id}`,
      );
    return record;
  }
  const save = (record: StoredRenderDeploy) => opts.store.put(record.deploymentId, record);
  const wakeTimeout = opts.deployTimeoutMs ?? 90_000;
  const deployTimeout = opts.deployTimeoutMs ?? 240_000;
  const pause = opts.pollIntervalMs ?? 250;
  const resolveCacheMs = opts.resolveCacheMs ?? RESOLVE_CACHE_MS_DEFAULT;
  const locks = opts.advisoryLock ?? createNoopAdvisoryLock();
  const queue = createKeyedQueue();
  const readyCache = new LRUCache<string, true>({
    max: RESOLVE_CACHE_MAX,
    ttl: Math.max(1, resolveCacheMs),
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

  async function terminateAppSandboxes(
    appId: string,
    record: StoredRenderDeploy | null,
    keepSandboxId?: string,
  ): Promise<void> {
    const ids = new Set((await client.listLive(renderAppDataFsName(appId))).map(({ id }) => id));
    if (record?.sandboxId) ids.add(record.sandboxId);
    if (keepSandboxId) ids.delete(keepSandboxId);
    await Promise.all([...ids].map((id) => client.terminate(id)));
  }

  async function probe(address: DeployEndpoint, nonce: string, signal?: AbortSignal): Promise<Error | null> {
    try {
      const result = await probeRenderApp(address, nonce, opts.fetchImpl, signal);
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

  async function resolveAfterProbe(
    app: PublishedApp,
    sandboxId: string,
    address: DeployEndpoint,
    nonce: string,
    readinessFailure: Error,
    deadline: number,
    initialSandbox?: Awaited<ReturnType<RenderClient["get"]>>,
  ): Promise<DeployEndpoint | null> {
    let prefetched = initialSandbox;
    for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
      const sandbox = prefetched !== undefined ? prefetched : await client.get(sandboxId);
      prefetched = undefined;
      if (!sandbox || sandbox.status === "terminated" || sandbox.status === "errored") {
        reportFailure(
          "Replace unavailable Render app",
          new Error(`Sandbox ${sandboxId} is ${sandbox?.status ?? "missing"}`, { cause: readinessFailure }),
          app.id,
        );
        return null;
      }
      if (sandbox.status === "suspended") {
        try {
          await wake(sandboxId, deadline);
        } catch (error) {
          if (!missing(error)) throw error;
          reportFailure("Replace unavailable Render app", error, app.id);
          return null;
        }
        await waitReady(address, nonce, deadline);
        return address;
      }
      if (sandbox.status === "running") {
        try {
          await waitReady(address, nonce, Math.min(deadline, Date.now() + RUNNING_PROBE_GRACE_MS));
          return address;
        } catch (error) {
          reportFailure(
            "Replace unresponsive Render app",
            new Error(`Sandbox ${sandboxId} is running but failed readiness`, { cause: error }),
            app.id,
          );
          return null;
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
  ): Promise<DeployEndpoint | null> {
    const { sandboxId, host, runtime } = record;
    if (!sandboxId || !host || !runtime) return null;
    const address = renderAppEndpoint(host, record.token);
    const readinessFailure = await probe(address, runtime.nonce, wakeProbeSignal(deadline));
    if (!readinessFailure) return address;
    return resolveAfterProbe(app, sandboxId, address, runtime.nonce, readinessFailure, deadline);
  }

  function inactiveRecord(appId: string, previous: StoredRenderDeploy | null, suspended = true): StoredRenderDeploy {
    return {
      deploymentId: appId,
      token: previous?.token ?? randomBytes(32).toString("base64url"),
      suspended,
    };
  }

  async function applyInternal(app: PublishedApp, version: AppVersion): Promise<DeployEndpoint> {
    const stored = await load(app.id);
    let record: StoredRenderDeploy;
    if (stored?.suspended && stored.sandboxId) {
      await terminateAppSandboxes(app.id, stored);
      await opts.artifacts.revoke(app.id);
      record = inactiveRecord(app.id, stored, true);
      await save(record);
    } else {
      record = stored ?? (await opts.store.putIfAbsent(app.id, inactiveRecord(app.id, null)));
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
      const deadline = Date.now() + wakeTimeout;
      const probeFailure = await probe(currentAddress, record.runtime.nonce, wakeProbeSignal(deadline));
      if (!probeFailure) {
        if (resolveCacheMs > 0) readyCache.set(record.runtime.nonce, true);
        return currentAddress;
      }
      const sandbox = await client.get(record.sandboxId);
      if (
        sandbox &&
        (sandbox.status === "suspended" ||
          sandbox.status === "suspending" ||
          sandbox.status === "resuming" ||
          sandbox.status === "creating")
      ) {
        const woke = await resolveAfterProbe(
          app,
          record.sandboxId,
          currentAddress,
          record.runtime.nonce,
          probeFailure,
          deadline,
          sandbox,
        );
        if (woke) {
          if (resolveCacheMs > 0) readyCache.set(record.runtime.nonce, true);
          return woke;
        }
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
    const manifest = Buffer.from(
      JSON.stringify({
        ...artifact,
        runtimeEnv,
        readinessNonce: nonce,
        gatewayToken: record.token,
        startupTimeoutMs: deployTimeout,
      }),
    );
    const previous = record.runtime;
    let sandboxId: string | undefined;
    let activating = false;
    let booting = false;
    let reloadExcerpt: string | undefined;

    try {
      let address: DeployEndpoint | undefined;
      if (!unhealthySandbox && record.sandboxId && record.host && previous?.digest === digest) {
        const deadline = Date.now() + deployTimeout;
        if (await ensureRunning(record.sandboxId, deadline)) {
          const existingId = record.sandboxId;
          const existingAddress = renderAppEndpoint(record.host, record.token);
          try {
            const archive = await makeTar([{ path: "next.json", mode: 0o600, data: manifest }]);
            await client.writeTarBytes(existingId, RENDER_RUNNER_ROOT, archive, remainingSignal(deadline));
            const result = await client.execCommand(
              existingId,
              `node ${RENDER_RUNNER_ROOT}/start.mjs reload ${RENDER_RUNNER_ROOT}/next.json ${RENDER_RUNNER_ROOT}`,
              remainingSignal(deadline),
            );
            if (result.exitCode === 0) {
              await waitReady(existingAddress, nonce, deadline);
              sandboxId = existingId;
              address = existingAddress;
            } else if (result.exitCode === GATEWAY_UNAVAILABLE_EXIT) {
              reportFailure(
                "Replace Render app with stopped gateway",
                new Error(result.stderr.trim() || "Render app gateway is not running"),
                existingId,
              );
            } else {
              const failure = parseReloadFailure(result.stdout, result.stderr, result.exitCode);
              reloadExcerpt = failure.logExcerpt;
              throw new Error(failure.error);
            }
          } catch (error) {
            if (reloadExcerpt === undefined && (await isSandboxGone(existingId, error))) {
              reportFailure("Replace missing Render app", error, existingId);
            } else {
              throw error;
            }
          }
        }
      }
      if (!address) {
        if (record.sandboxId) await runner.ensureSnapshot(locks);
        sandboxId = undefined;
        booting = false;
        if (record.runtime?.nonce) readyCache.delete(record.runtime.nonce);
        await terminateAppSandboxes(app.id, record);
        record = inactiveRecord(app.id, record, false);
        await save(record);
        const name = renderAppDataFsName(app.id);
        const candidate = await runner.createSandbox(locks, {
          name,
          ...timeouts,
          plan: "1c-2g",
          exposePorts: [APP_PORT],
          sharedFilesystems: [{ name, mountPath: RENDER_DATA_DIR }],
        });
        sandboxId = candidate.id;
        const deadline = Date.now() + deployTimeout;
        const exposedUrl =
          candidate.exposedPorts?.find((entry) => entry.port === APP_PORT)?.url ??
          (await client.publicUrl(sandboxId, APP_PORT));
        address = publicAddress(exposedUrl, record.token);
        booting = true;
        const archive = await makeTar([{ path: "app.json", mode: 0o600, data: manifest }]);
        await client.writeTarBytes(sandboxId, RENDER_RUNNER_ROOT, archive, remainingSignal(deadline));
        await run(
          sandboxId,
          `node ${RENDER_RUNNER_ROOT}/start.mjs launch ${RENDER_RUNNER_ROOT}/app.json ${RENDER_RUNNER_ROOT}`,
          "Render app launch",
          remainingSignal(deadline),
        );
        await waitReady(address, nonce, deadline);
      }
      const active: StoredRenderDeploy = {
        deploymentId: record.deploymentId,
        sandboxId,
        host: address.host,
        token: record.token,
        liveVersion: version.version,
        suspended: false,
        runtime: { digest, envDigest, nonce },
      };
      activating = true;
      await save(active);
      if (resolveCacheMs > 0) readyCache.set(nonce, true);
      await terminateAppSandboxes(app.id, active, sandboxId).catch(
        reportFailureAs("Terminate stray Render app sandboxes", undefined, app.id),
      );
      return address;
    } catch (error) {
      if (activating) throw permissionFailure(error);
      let detail = forbidden(error)
        ? `Render app failed to start: ${PERMISSION_MESSAGE} (${errMessage(error)})`
        : `Render app failed to start: ${errMessage(error)}`;
      const report = appReporter(opts.onError, app, {
        ...runtimeEnv,
        artifactToken: artifact.token,
        gatewayToken: record.token,
      });
      try {
        if (reloadExcerpt !== undefined) {
          detail += `\nRedacted startup excerpt (last ${STARTUP_LOG_BYTES} bytes):\n${reloadExcerpt || "(none)"}`;
        } else if (sandboxId && booting) {
          const output = await run(
            sandboxId,
            `if [ -s ${RENDER_RUNNER_ROOT}/slots/a.log ]; then tail -c ${STARTUP_LOG_BYTES} ${RENDER_RUNNER_ROOT}/slots/a.log; elif [ -s ${RENDER_RUNNER_ROOT}/runner.log ]; then tail -c ${STARTUP_LOG_BYTES} ${RENDER_RUNNER_ROOT}/runner.log; fi`,
            "Read failed app startup log",
          ).catch((readError: unknown) => {
            reportFailure("Read failed Render app log", readError, sandboxId);
            return `(the app log could not be read: ${errMessage(readError)})`;
          });
          detail += `\nRedacted startup excerpt (last ${STARTUP_LOG_BYTES} bytes):\n${output || "(none)"}`;
        }
        if (!record.sandboxId) await opts.artifacts.revoke(app.id);
        if (sandboxId && sandboxId !== record.sandboxId) {
          await client.terminate(sandboxId);
        } else if (!record.sandboxId && !record.suspended) {
          await terminateAppSandboxes(app.id, record);
        }
        await save(record.sandboxId ? record : inactiveRecord(app.id, record, true));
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

    setAlwaysOn: (app, alwaysOn) =>
      serialized(app.id, async () => {
        const record = await load(app.id);
        if (!record?.sandboxId || !record.runtime) return;
        const target = app.versions.find((candidate) => candidate.version === record.liveVersion);
        if (!target) throw new Error("Cannot find the deployed Render app version");
        const env = { ...target.env, ...(await opts.appEnv?.(app)) };
        const endpoint = await applyInternal({ ...app, alwaysOn }, { ...target, env });
        await opts.setEndpoint(app.id, endpoint);
      }),

    async resolveEndpoint(app) {
      if (app.status === "archived") return null;
      const record = await load(app.id);
      if (!record || record.suspended || record.liveVersion === undefined) return null;
      const key = record.runtime?.nonce;
      if (!key || !record.host) return null;
      if (resolveCacheMs > 0 && readyCache.has(key)) return renderAppEndpoint(record.host, record.token);
      const running = checks.get(key);
      if (running) return running;
      const check = (async () => {
        const endpoint = await resolve(app, record);
        if (endpoint && resolveCacheMs > 0) readyCache.set(key, true);
        return endpoint;
      })().finally(() => checks.delete(key));
      checks.set(key, check);
      return check;
    },

    destroy: (app) =>
      serialized(app.id, async () => {
        const record = await load(app.id);
        if (record?.runtime?.nonce) readyCache.delete(record.runtime.nonce);
        if (record && !record.suspended && record.sandboxId) {
          const suspending: StoredRenderDeploy = { ...record, suspended: true };
          delete suspending.host;
          delete suspending.runtime;
          await save(suspending);
        }
        await terminateAppSandboxes(app.id, record);
        await opts.artifacts.revoke(app.id);
        await save(inactiveRecord(app.id, record));
      }),

    async logs(app, { tailLines }) {
      const record = await load(app.id);
      if (!record?.sandboxId || !record.runtime) return null;
      const id = record.sandboxId;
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
          `tail -n ${tailLines} ${RENDER_RUNNER_ROOT}/current.log`,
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
