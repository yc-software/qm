import {
  ClientError,
  Render,
  type SandboxPlan,
  type SandboxSharedFilesystem,
  type SandboxSnapshotKind,
  SandboxEndedError,
  SandboxImageNotFoundError,
  SandboxNotFoundError,
  SandboxSnapshotFailedError,
  SandboxSnapshotNotFoundError,
  SandboxSnapshotWaitTimeoutError,
  ServerError,
} from "@renderinc/sdk";
import { randomUUID } from "node:crypto";
import { assertRenderRegion, QM_SANDBOX_GROUP } from "../../cli/src/render-source.ts";
import { retryOperation, withAbort } from "../util/async.ts";
import { swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";

export const RENDER_SCRIPT_DIR = "/dev/.qm-run";
const RENDER_SANDBOX_PLAN = "2c-4g";
const CONTROL_TIMEOUT_MS = 30_000;
const SUBMIT_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 5_000;
const CHECKPOINT_SETTLE_MS = 180_000;
const SANDBOX_START_MS = 180_000;
const IMAGE_WAIT_MS = 600_000;
const STALE_SCRIPT_MINUTES = 5;
const LIST_PAGE_SIZE = 100;
const LIVE_STATUSES = ["creating", "running", "suspending", "suspended", "resuming"] as const;
const KILL_AFTER_SEC = 5;

const sdkErrors = {
  statusOf: (error: unknown): number | undefined =>
    error instanceof ClientError || error instanceof ServerError ? error.statusCode : undefined,
  networkError: (error: unknown): boolean => error instanceof TypeError,
};

interface RenderExposedPort {
  port: number;
  url: string;
}

export interface RenderSandboxInfo {
  id: string;
  status: string;
  expiresAtMs: number;
  exposedPorts?: RenderExposedPort[];
}

export interface RenderLiveSandbox extends RenderSandboxInfo {
  egressAllowlist?: string[];
}

export interface RenderListedSandbox {
  id: string;
  createdAtMs: number;
}

interface RenderCreateOptions {
  name?: string;
  sandboxGroupId?: string;
  snapshotId?: string;
  snapshotName?: string;
  image?: string;
  plan?: SandboxPlan;
  lifetimeSec?: number;
  idleTimeoutSec?: number;
  exposePorts?: number[];
  sharedFilesystems?: SandboxSharedFilesystem[];
  egressAllowlist?: string[];
  onCreated?: (sandboxId: string) => Promise<void>;
}

export interface RenderSnapshot {
  id: string;
  sandboxGroupId: string;
  status: "creating" | "available" | "failed";
  capturedAtMs?: number;
  error?: string;
}

export interface RenderImage {
  id: string;
  sandboxGroupId?: string;
  status: "pending" | "running" | "succeeded" | "failed";
  sourceDigest: string;
  failureReason?: string;
}

export interface RenderClient {
  create(options: RenderCreateOptions): Promise<RenderSandboxInfo>;
  importImage(source: string, name: string): Promise<RenderImage>;
  waitImage(image: RenderImage): Promise<RenderImage>;
  deleteImage(name: string, sourceDigest: string, sandboxGroupId?: string): Promise<void>;
  get(sandboxId: string): Promise<RenderLiveSandbox | null>;
  publicUrl(sandboxId: string, port: number): Promise<string>;
  listLive(name: string): Promise<RenderListedSandbox[]>;
  terminate(sandboxId: string): Promise<void>;
  suspend(sandboxId: string): Promise<void>;
  execCommand(
    sandboxId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  runScript(
    sandboxId: string,
    script: string,
    timeoutSec: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  readFileBytes(sandboxId: string, absPath: string): Promise<Uint8Array | null>;
  writeFileBytes(sandboxId: string, absPath: string, data: Uint8Array): Promise<void>;
  writeTarBytes(sandboxId: string, absDir: string, archive: Uint8Array, signal?: AbortSignal): Promise<void>;
  createSnapshot(
    sandboxId: string,
    name: string,
    kind: SandboxSnapshotKind,
    ttlSeconds?: number,
  ): Promise<RenderSnapshot>;
  findSnapshot(name: string): Promise<RenderSnapshot | null>;
  listSnapshots?(namePrefix?: string): Promise<Array<RenderSnapshot & { name: string }>>;
  getSnapshot(snapshot: RenderSnapshot): Promise<RenderSnapshot>;
  waitSnapshot(snapshot: RenderSnapshot): Promise<RenderSnapshot>;
  deleteSnapshot(snapshot: RenderSnapshot): Promise<void>;
}

export interface SdkRenderClientOptions {
  apiKey: string;
  workspaceId: string;
  region?: "oregon";
}

export function createSdkRenderClient(opts: SdkRenderClientOptions) {
  const region = assertRenderRegion(opts.region);
  const api = new Render({ token: opts.apiKey, ownerId: opts.workspaceId }).sandboxes;
  const normalizeInfo = (value: Awaited<ReturnType<typeof api.create>>): RenderSandboxInfo => ({
    id: value.id,
    status: value.status,
    expiresAtMs: value.timeoutSeconds ? Date.parse(value.createdAt) + value.timeoutSeconds * 1000 : Infinity,
    ...(value.exposedPorts?.length ? { exposedPorts: value.exposedPorts.map(({ port, url }) => ({ port, url })) } : {}),
  });
  const normalizeSnapshot = (value: Awaited<ReturnType<typeof api.snapshots.create>>): RenderSnapshot => ({
    id: value.id,
    sandboxGroupId: value.sandboxGroupId,
    status: value.status,
    ...(value.capturedAt ? { capturedAtMs: Date.parse(value.capturedAt) } : {}),
    ...(value.error ? { error: value.error } : {}),
  });
  const normalizeImage = (value: Awaited<ReturnType<typeof api.images.import>>): RenderImage => ({
    id: value.id,
    sandboxGroupId: value.sandboxGroupId,
    status: value.status,
    sourceDigest: value.sourceDigest,
    ...(value.failureReason ? { failureReason: value.failureReason } : {}),
  });
  const listAll = async <T extends { cursor: string }>(
    page: (after: { cursor?: string }) => Promise<T[]>,
  ): Promise<T[]> => {
    const listed: T[] = [];
    for (let cursor: string | undefined; ;) {
      const after = cursor ? { cursor } : {};
      const entries = await retryOperation(() => page(after), "idempotent", {
        ...sdkErrors,
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
      listed.push(...entries);
      if (entries.length < LIST_PAGE_SIZE) return listed;
      cursor = entries.at(-1)!.cursor;
    }
  };
  let cachedGroupId: Promise<string> | undefined;
  const listGroups = () => listAll((after) => api.listGroups({ limit: LIST_PAGE_SIZE, ...after }));
  const resolveGroupId = async (): Promise<string> => {
    const existing = (await listGroups()).find((entry) => entry.sandboxGroup.name === QM_SANDBOX_GROUP);
    if (existing) return existing.sandboxGroup.id;
    let conflictError: unknown;
    const created = await retryOperation(
      () =>
        api.createGroup({ name: QM_SANDBOX_GROUP, region }).catch((error: unknown) => {
          if (error instanceof ClientError && error.statusCode === 409) {
            conflictError = error;
            return undefined;
          }
          throw error;
        }),
      "idempotent",
      { ...sdkErrors, timeoutMs: CONTROL_TIMEOUT_MS },
    );
    if (created) return created.id;
    const raced = (await listGroups()).find((entry) => entry.sandboxGroup.name === QM_SANDBOX_GROUP);
    if (raced) return raced.sandboxGroup.id;
    throw new Error(
      `Render sandbox group ${QM_SANDBOX_GROUP} was not found after creation`,
      conflictError ? { cause: conflictError } : undefined,
    );
  };
  const qmGroupId = (fresh = false): Promise<string> => {
    if (fresh || !cachedGroupId) {
      const lookup = resolveGroupId().catch((error: unknown) => {
        if (cachedGroupId === lookup) cachedGroupId = undefined;
        throw error;
      });
      cachedGroupId = lookup;
    }
    return cachedGroupId;
  };
  const get = async (sandboxId: string): Promise<RenderLiveSandbox | null> => {
    try {
      const value = await retryOperation((signal) => api.get(sandboxId, undefined, signal), "idempotent", {
        ...sdkErrors,
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
      const { type, rules } = value.networkPolicy;
      return {
        ...normalizeInfo(value),
        ...(type === "allow-all" ? {} : { egressAllowlist: (rules ?? []).map((rule) => rule.domain.toLowerCase()) }),
      };
    } catch (error) {
      if (error instanceof SandboxNotFoundError) return null;
      throw error;
    }
  };
  const terminate = async (sandboxId: string): Promise<void> => {
    try {
      await retryOperation(() => api.terminate(sandboxId), "idempotent", {
        ...sdkErrors,
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof SandboxNotFoundError)) throw error;
    }
  };
  const exec = (sandboxId: string, command: string, signal: AbortSignal) =>
    withAbort(() => api.exec(sandboxId, command, undefined, signal).result(), signal);
  const getSnapshot = async (snapshot: RenderSnapshot): Promise<RenderSnapshot> =>
    normalizeSnapshot(
      await retryOperation(
        (signal) => api.snapshots.get({ sandboxGroupId: snapshot.sandboxGroupId, snapshotId: snapshot.id }, signal),
        "idempotent",
        { ...sdkErrors, timeoutMs: CONTROL_TIMEOUT_MS },
      ),
    );
  const settleSnapshot = (snapshot: RenderSnapshot) =>
    retryOperation(
      (signal) =>
        api.snapshots.waitUntilAvailable(
          { sandboxGroupId: snapshot.sandboxGroupId, snapshotId: snapshot.id },
          { timeoutMs: CHECKPOINT_SETTLE_MS, signal },
        ),
      "idempotent",
      { ...sdkErrors, timeoutMs: CHECKPOINT_SETTLE_MS + CONTROL_TIMEOUT_MS },
    );
  const waitSnapshot = async (snapshot: RenderSnapshot): Promise<RenderSnapshot> => {
    try {
      return normalizeSnapshot(await settleSnapshot(snapshot));
    } catch (error) {
      if (error instanceof SandboxSnapshotFailedError)
        throw new Error(`Render checkpoint ${snapshot.id} failed: ${error.snapshotError || "no provider reason"}`, {
          cause: error,
        });
      throw error;
    }
  };
  const discardLateCheckpoint = async (late: RenderSnapshot): Promise<void> => {
    try {
      await settleSnapshot(late);
    } catch (error) {
      if (error instanceof SandboxSnapshotNotFoundError) return;
      if (!(error instanceof SandboxSnapshotFailedError || error instanceof SandboxSnapshotWaitTimeoutError))
        throw error;
    }
    await deleteSnapshot(late);
  };
  const deleteSnapshot = async (snapshot: RenderSnapshot): Promise<void> => {
    try {
      await retryOperation(
        () => api.snapshots.delete({ sandboxGroupId: snapshot.sandboxGroupId, snapshotId: snapshot.id }),
        "idempotent",
        { ...sdkErrors, timeoutMs: CONTROL_TIMEOUT_MS },
      );
    } catch (error) {
      if (!(error instanceof SandboxSnapshotNotFoundError)) throw error;
    }
  };
  const runScript: RenderClient["runScript"] = async (sandboxId, script, timeoutSec) => {
    const path = `${RENDER_SCRIPT_DIR}/${randomUUID()}.sh`;
    const signal = AbortSignal.timeout(
      (timeoutSec + KILL_AFTER_SEC) * 1000 + Math.min(CONTROL_TIMEOUT_MS, Math.max(timeoutSec, KILL_AFTER_SEC) * 1000),
    );
    const prelude = `rm -f ${shq(path)}; find ${shq(RENDER_SCRIPT_DIR)} -type f -mmin +${STALE_SCRIPT_MINUTES} -delete 2>/dev/null\n`;
    try {
      await retryOperation(
        (attempt) => api.upload(sandboxId, path, Buffer.from(prelude + script), undefined, { signal: attempt }),
        "idempotent",
        { ...sdkErrors, signal, timeoutMs: TRANSFER_TIMEOUT_MS },
      );
      return await exec(
        sandboxId,
        `sh -c ${shq(
          `s=$(date +%s); $(command -v setsid) timeout -k ${KILL_AFTER_SEC} ${timeoutSec} sh ${shq(path)} & p=$!; wait $p; rc=$?; if [ $rc -eq 124 ] || [ $rc -eq 137 ]; then [ $(($(date +%s) - s)) -lt ${timeoutSec} ] || kill -s KILL -- -$p 2>/dev/null; fi; exit $rc`,
        )}`,
        signal,
      );
    } catch (error) {
      if (error instanceof SandboxEndedError) throw error;
      await exec(sandboxId, `rm -f ${shq(path)}`, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(
        swallowAs(`render-client: remove uploaded script ${path}`, undefined),
      );
      throw error;
    }
  };
  return {
    async create({
      name,
      sandboxGroupId,
      snapshotId,
      snapshotName,
      image,
      plan,
      lifetimeSec,
      idleTimeoutSec,
      exposePorts,
      sharedFilesystems,
      egressAllowlist,
      onCreated,
    }) {
      let source: { snapshotId: string } | { snapshotName: string } | { image: string } | Record<string, never> = {};
      if (snapshotId) source = { snapshotId };
      else if (snapshotName) source = { snapshotName };
      else if (image) source = { image };
      const label = name ? { name } : {};
      const submit = (targetGroupId: string) =>
        retryOperation(
          () =>
            api.create({
              sandboxGroupId: targetGroupId,
              plan: plan ?? RENDER_SANDBOX_PLAN,
              timeoutSeconds: lifetimeSec ?? 0,
              idleTimeoutSeconds: idleTimeoutSec ?? 0,
              ...(exposePorts ? { exposePorts } : {}),
              ...(sharedFilesystems ? { sharedFilesystems } : {}),
              networkPolicy: egressAllowlist
                ? { type: "allow-list", rules: egressAllowlist.map((domain) => ({ domain })) }
                : { type: "allow-all" },
              ...label,
              ...source,
            }),
          "refused",
          {
            ...sdkErrors,
            timeoutMs: SUBMIT_TIMEOUT_MS,
            onLate: (late) =>
              terminate(late.id).catch(swallowAs(`render-client: terminate late sandbox ${late.id}`, undefined)),
          },
        );
      const created = await submit(sandboxGroupId ?? (await qmGroupId())).catch(async (error: unknown) => {
        if (
          sandboxGroupId ||
          !(error instanceof ClientError && error.statusCode === 404) ||
          error instanceof SandboxSnapshotNotFoundError ||
          error instanceof SandboxImageNotFoundError
        )
          throw error;
        return submit(await qmGroupId(true));
      });
      try {
        await onCreated?.(created.id);
        return normalizeInfo(
          await retryOperation(
            (signal) => api.waitUntilRunning(created.id, { timeoutMs: SANDBOX_START_MS, signal }),
            "idempotent",
            { ...sdkErrors, timeoutMs: SANDBOX_START_MS + CONTROL_TIMEOUT_MS },
          ),
        );
      } catch (error) {
        await terminate(created.id).catch(
          swallowAs(`render-client: terminate unready sandbox ${created.id}`, undefined),
        );
        throw error;
      }
    },
    async importImage(source, name) {
      const sandboxGroupId = await qmGroupId(true);
      return normalizeImage(
        await retryOperation(() => api.images.import({ sandboxGroupId, name, source }), "idempotent", {
          ...sdkErrors,
          timeoutMs: SUBMIT_TIMEOUT_MS,
        }),
      );
    },
    async waitImage(image) {
      if (image.status === "succeeded") return image;
      const sandboxGroupId = image.sandboxGroupId ?? (await qmGroupId());
      return normalizeImage(
        await retryOperation(
          (signal) =>
            api.images.waitUntilReady({ sandboxGroupId, imageId: image.id }, { timeoutMs: IMAGE_WAIT_MS, signal }),
          "idempotent",
          { ...sdkErrors, timeoutMs: IMAGE_WAIT_MS + CONTROL_TIMEOUT_MS },
        ),
      );
    },
    async deleteImage(name, sourceDigest, targetGroupId?: string) {
      const sandboxGroupId = targetGroupId ?? (await qmGroupId(true));
      const versions = await listAll((after) =>
        api.images.list({ sandboxGroupId, name, limit: LIST_PAGE_SIZE, ...after }),
      );
      for (const { image } of versions.filter((entry) => entry.image.sourceDigest === sourceDigest))
        await retryOperation(
          () =>
            api.images.delete({ sandboxGroupId, imageId: image.id }).catch((error: unknown) => {
              if (!(error instanceof SandboxImageNotFoundError)) throw error;
            }),
          "idempotent",
          { ...sdkErrors, timeoutMs: CONTROL_TIMEOUT_MS },
        );
    },
    get,
    async publicUrl(sandboxId, port) {
      return (
        await retryOperation(() => api.ports.get({ sandboxId, port }), "idempotent", {
          ...sdkErrors,
          timeoutMs: CONTROL_TIMEOUT_MS,
        })
      ).url;
    },
    async listLive(name) {
      const listed = await listAll((after) =>
        api.list({ name, status: [...LIVE_STATUSES], limit: LIST_PAGE_SIZE, ...after }),
      );
      return listed.map((entry) => ({ id: entry.sandbox.id, createdAtMs: Date.parse(entry.sandbox.createdAt) }));
    },
    terminate,
    async suspend(sandboxId) {
      await retryOperation(() => api.suspend(sandboxId), "idempotent", {
        ...sdkErrors,
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
    },
    execCommand: (sandboxId, command, signal = AbortSignal.timeout(CONTROL_TIMEOUT_MS)) =>
      exec(sandboxId, command, signal),
    runScript,
    async readFileBytes(sandboxId, absPath) {
      const exists = await exec(sandboxId, `test -f ${shq(absPath)}`, AbortSignal.timeout(CONTROL_TIMEOUT_MS));
      if (exists.exitCode === 1) return null;
      if (exists.exitCode !== 0) throw new Error(`Render sandbox could not read ${absPath}: ${exists.stderr}`);
      return (
        await retryOperation((signal) => api.download(sandboxId, absPath, undefined, signal), "idempotent", {
          ...sdkErrors,
          timeoutMs: TRANSFER_TIMEOUT_MS,
        })
      ).data;
    },
    async writeFileBytes(sandboxId, absPath, data) {
      await retryOperation((signal) => api.upload(sandboxId, absPath, data, undefined, { signal }), "idempotent", {
        ...sdkErrors,
        timeoutMs: TRANSFER_TIMEOUT_MS,
      });
    },
    async writeTarBytes(sandboxId, absDir, archive, signal) {
      await retryOperation(
        (attempt) =>
          api.upload(sandboxId, absDir, archive, undefined, { contentType: "application/x-tar", signal: attempt }),
        "idempotent",
        { ...sdkErrors, ...(signal ? { signal } : {}), timeoutMs: TRANSFER_TIMEOUT_MS },
      );
    },
    async createSnapshot(sandboxId, name, kind, ttlSeconds = 0) {
      return normalizeSnapshot(
        await retryOperation(
          () =>
            api.snapshots.create({
              sandboxId,
              kind,
              name,
              ttlSeconds,
            }),
          "refused",
          {
            ...sdkErrors,
            timeoutMs: SUBMIT_TIMEOUT_MS,
            onLate: (late) =>
              discardLateCheckpoint(normalizeSnapshot(late)).catch(
                swallowAs(`render-client: delete late checkpoint ${late.id}`, undefined),
              ),
          },
        ),
      );
    },
    async findSnapshot(name) {
      const sandboxGroupId = await qmGroupId();
      for (let cursor: string | undefined; ;) {
        const after = cursor ? { cursor } : {};
        const entries = await retryOperation(
          () => api.snapshots.list({ sandboxGroupId, status: ["available"], limit: LIST_PAGE_SIZE, ...after }),
          "idempotent",
          { ...sdkErrors, timeoutMs: CONTROL_TIMEOUT_MS },
        );
        const match = entries.find((entry) => entry.snapshot.name === name)?.snapshot;
        if (match) return normalizeSnapshot(match);
        if (entries.length < LIST_PAGE_SIZE) return null;
        cursor = entries.at(-1)!.cursor;
      }
    },
    async listSnapshots(namePrefix) {
      const sandboxGroupId = await qmGroupId();
      const snapshots = await listAll((after) =>
        api.snapshots.list({
          sandboxGroupId,
          status: ["available"],
          limit: LIST_PAGE_SIZE,
          ...after,
        }),
      );
      return snapshots
        .map((entry) => entry.snapshot)
        .filter(
          (snapshot): snapshot is typeof snapshot & { name: string } =>
            typeof snapshot.name === "string" && (!namePrefix || snapshot.name.startsWith(namePrefix)),
        )
        .map((snapshot) => ({ ...normalizeSnapshot(snapshot), name: snapshot.name }));
    },
    getSnapshot,
    waitSnapshot,
    deleteSnapshot,
  } satisfies RenderClient;
}
