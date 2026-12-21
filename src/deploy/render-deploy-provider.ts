import { createHash, createHmac, randomBytes } from "node:crypto";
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
const FAST_PROBE_TIMEOUT_MS = 3_000;
const MAX_LOG_BYTES = 1024 * 1024;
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
      throw new Error(`Stop core and run scripts/render-migrate-apps.ts before replacing legacy Render app ${id}`);
    return record;
  }
  const save = (record: StoredRenderDeploy) => opts.store.put(record.deploymentId, record);
  const wakeTimeout = opts.deployTimeoutMs ?? 90_000;
  const deployTimeout = opts.deployTimeoutMs ?? 240_000;
  const pause = opts.pollIntervalMs ?? 250;
  const locks = opts.advisoryLock ?? createNoopAdvisoryLock();
  const queue = createKeyedQueue();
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

  async function settled(sandboxId: string, deadline: number) {
    for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
      const sandbox = await client.get(sandboxId);
      if (!sandbox || sandbox.status === "terminated" || sandbox.status === "errored") return null;
      if (sandbox.status === "running" || sandbox.status === "suspended") return sandbox.status;
      if (Date.now() >= deadline) throw new Error(`Render app ${sandboxId} is still ${sandbox.status}`);
      await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
    }
  }

  async function ensureRunning(sandboxId: string, deadline: number): Promise<boolean> {
    const status = await settled(sandboxId, deadline);
    if (status !== "suspended") return status === "running";
    try {
      await wake(sandboxId, deadline);
      return true;
    } catch (error) {
      if (!missing(error)) throw error;
      reportFailure("Render app sandbox disappeared during wake", error, sandboxId);
      return false;
    }
  }

  async function resolve(app: PublishedApp, record: StoredRenderDeploy): Promise<DeployEndpoint | null> {
    const { sandboxId, host, runtime } = record;
    if (!sandboxId || !host || !runtime) return null;
    const { nonce } = runtime;
    const deadline = Date.now() + wakeTimeout;
    const address = renderAppEndpoint(host, record.token);
    const readinessFailure = await probe(address, nonce);
    if (!readinessFailure) return address;
    if (!(await ensureRunning(sandboxId, deadline))) {
      reportFailure("Replace unavailable Render app", readinessFailure, app.id);
      return null;
    }
    try {
      await waitReady(address, nonce, deadline);
      return address;
    } catch (error) {
      const local = await client
        .execCommand(
          sandboxId,
          `curl -sS --fail --unix-socket ${RENDER_RUNNER_ROOT}/control.sock http://localhost/ready`,
          AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        )
        .catch((localError: unknown) => {
          if (missing(localError)) return null;
          throw new AggregateError([error, localError], "Render app ingress and sandbox check failed", {
            cause: error,
          });
        });
      if (!local || local.exitCode === 7) {
        reportFailure("Replace unreachable Render app gateway", error, app.id);
        return null;
      }
      if (local.exitCode !== 0)
        throw new AggregateError(
          [error, execFailure("Check local gateway", { ...local, code: local.exitCode })],
          "Render app ingress and local probe failed",
          { cause: error },
        );
      const revision = local.stdout.trim();
      if (revision !== nonce) {
        reportFailure(
          revision === "unready" ? "Replace unready Render app" : "Replace out-of-sync Render app revision",
          error,
          app.id,
        );
        return null;
      }
      throw error;
    }
  }

  async function reloadedRevision(sandboxId: string, deadline: number): Promise<string | undefined> {
    let failure: unknown;
    for (let waitMs = pause; ; waitMs = nextDelay(waitMs)) {
      const result = await client
        .execCommand(
          sandboxId,
          `rm -f ${RENDER_RUNNER_ROOT}/next.json && curl -sS --fail --unix-socket ${RENDER_RUNNER_ROOT}/control.sock http://localhost/reload`,
          remainingSignal(deadline),
        )
        .catch((error: unknown) => {
          if (missing(error)) return null;
          failure = error;
          return undefined;
        });
      if (result === null || (result && result.exitCode !== 0)) return undefined;
      if (result && result.stdout.trim() !== "reloading") return result.stdout.trim();
      if (Date.now() >= deadline) {
        if (failure) reportFailure("Check Render app reload", failure, sandboxId);
        return undefined;
      }
      await sleep(Math.min(waitMs, Math.max(1, deadline - Date.now())));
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
      const currentAddress = await resolve(app, record);
      if (currentAddress) return currentAddress;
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
    const activeRecord = (id: string | undefined, host: string): StoredRenderDeploy => ({
      deploymentId: record.deploymentId,
      sandboxId: id,
      host,
      token: record.token,
      liveVersion: version.version,
      suspended: false,
      runtime: { digest, envDigest, nonce },
    });

    try {
      let address: DeployEndpoint | undefined;
      if (!unhealthySandbox && record.sandboxId && record.host && previous?.digest === digest) {
        const deadline = Date.now() + deployTimeout + CLEANUP_TIMEOUT_MS;
        if (await ensureRunning(record.sandboxId, deadline)) {
          const existingId = record.sandboxId;
          const existingAddress = renderAppEndpoint(record.host, record.token);
          let reloaded = false;
          try {
            const archive = await makeTar([{ path: "next.json", mode: 0o600, data: manifest }]);
            await client.writeTarBytes(existingId, RENDER_RUNNER_ROOT, archive, remainingSignal(deadline));
            const result = await client.execCommand(
              existingId,
              `node ${RENDER_RUNNER_ROOT}/start.mjs reload ${RENDER_RUNNER_ROOT}/next.json ${RENDER_RUNNER_ROOT}`,
              remainingSignal(deadline),
            );
            reloaded = result.exitCode === 0;
            if (result.exitCode === GATEWAY_UNAVAILABLE_EXIT) {
              reportFailure(
                "Replace Render app with stopped gateway",
                new Error(result.stderr.trim() || "Render app gateway is not running"),
                existingId,
              );
            } else if (!reloaded) {
              const failure = parseReloadFailure(result.stdout, result.stderr, result.exitCode);
              reloadExcerpt = failure.logExcerpt;
              throw new Error(failure.error);
            }
          } catch (error) {
            if (reloadExcerpt !== undefined) throw error;
            const revision = (await isSandboxGone(existingId, error))
              ? undefined
              : await reloadedRevision(existingId, Math.max(deadline, Date.now() + CLEANUP_TIMEOUT_MS));
            reloaded = revision === nonce;
            if (revision === previous.nonce) throw error;
            if (!reloaded) reportFailure("Replace Render app after an unconfirmed reload", error, existingId);
          }
          if (reloaded) {
            sandboxId = existingId;
            address = existingAddress;
            record = activeRecord(sandboxId, address.host);
            await save(record);
            await waitReady(address, nonce, Math.max(deadline, Date.now() + CLEANUP_TIMEOUT_MS));
          }
        }
      }
      if (!address) {
        if (record.sandboxId) await runner.ensureSnapshot(locks);
        sandboxId = undefined;
        booting = false;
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
        const deadline = Date.now() + deployTimeout + CLEANUP_TIMEOUT_MS;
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
      const active = activeRecord(sandboxId, address.host);
      activating = true;
      await save(active);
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
      const running = checks.get(key);
      if (running) return running;
      const check = resolve(app, record).finally(() => checks.delete(key));
      checks.set(key, check);
      return check;
    },

    destroy: (app) =>
      serialized(app.id, async () => {
        const record = await load(app.id);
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
      if (!(await settled(id, deadline))) return null;
      try {
        const output = await run(
          id,
          `bash -o pipefail -c 'tail -c ${MAX_LOG_BYTES + 1} ${RENDER_RUNNER_ROOT}/current.log | tail -n ${tailLines}'`,
          "Read Render app log",
          remainingSignal(deadline),
        );
        return Buffer.byteLength(output) > MAX_LOG_BYTES
          ? `[Earlier output omitted: MAX_LOG_BYTES=${MAX_LOG_BYTES}]\n${Buffer.from(output).subarray(-MAX_LOG_BYTES).toString()}`
          : output;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}
