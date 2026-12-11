import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SandboxImageNotFoundError, SandboxSnapshotNotFoundError, SandboxSnapshotNotReadyError } from "@renderinc/sdk";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { RenderClient, RenderSandboxInfo } from "../sandbox/render-client.ts";
import { parseRenderSandboxImage } from "../sandbox/render-limits.ts";
import { makeTar } from "../sandbox/tar.ts";
import { execFailure, reportFailure, reportFailureAs } from "../util/errors.ts";

export const RENDER_RUNNER_ROOT = "/opt/qm-preview";
export const RENDER_DATA_DIR = "/data";
const RENDER_RUNNER_BASE_IMAGE =
  "docker.io/library/node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f";
const BUILDER_LIFETIME_SEC = 3600;
const RUNNER_BUILD_TIMEOUT_MS = 600_000;
const RUNNER_SNAPSHOT_PREFIX = "qm-app-runner-";

export const renderAppDataFsName = (appId: string) => `qm-app-${appId.toLowerCase()}`;
export const grantRenderSharedDataCommand = (port: 80 | 81 = 80) =>
  `node ${RENDER_RUNNER_ROOT}/preview-slot.mjs grant ${port}`;

async function readRenderRunnerAssets() {
  const parsedImage = parseRenderSandboxImage(RENDER_RUNNER_BASE_IMAGE);
  const assets = [
    new URL("./render-runner/start.mjs", import.meta.url),
    new URL("./render-runner/preview-slot.mjs", import.meta.url),
    new URL("./render-runner/prepare.sh", import.meta.url),
  ];
  const root = new URL("./render-runner/", import.meta.url);
  const files = await Promise.all(
    assets.map(async (url) => ({ path: url.pathname.slice(root.pathname.length), data: await readFile(url) })),
  );
  const hash = createHash("sha256").update(parsedImage.ref);
  for (const { path, data } of files) hash.update(path).update(data);
  const digest = hash.digest("hex");
  return {
    files,
    digest,
    image: parsedImage.ref,
    imageDigest: parsedImage.digest,
    snapshotName: `${RUNNER_SNAPSHOT_PREFIX}${digest.slice(0, 16)}`,
  };
}

export type RenderRunnerAssets = Awaited<ReturnType<typeof readRenderRunnerAssets>>;

type RunnerSandboxOptions = Omit<
  Parameters<RenderClient["create"]>[0],
  "image" | "snapshotId" | "snapshotName" | "sandboxGroupId"
>;

export function createRenderRunnerBuilder(client: RenderClient) {
  const runnerBuilds = new Map<string, Promise<{ id: string; sandboxGroupId: string }>>();
  const cachedSnapshots = new Map<string, { id: string; sandboxGroupId: string }>();
  let runtimeAssets: ReturnType<typeof readRenderRunnerAssets> | undefined;
  let importedImage: Promise<{ id: string; sandboxGroupId?: string }> | undefined;

  function imageId(assets: RenderRunnerAssets) {
    return (importedImage ??= (async () => {
      const imported = await client.importImage(assets.image, "qm-render-app-runtime");
      const ready = await client.waitImage(imported);
      if (ready.sourceDigest !== assets.imageDigest)
        throw new Error(
          `Render imported ${assets.image} as ${ready.sourceDigest}, not the pinned ${assets.imageDigest}`,
        );
      return { id: ready.id, ...(ready.sandboxGroupId ? { sandboxGroupId: ready.sandboxGroupId } : {}) };
    })().catch((error: unknown) => {
      importedImage = undefined;
      throw error;
    }));
  }

  function buildSnapshot(assets: RenderRunnerAssets): Promise<{ id: string; sandboxGroupId: string }> {
    const existing = runnerBuilds.get(assets.snapshotName);
    if (existing) return existing;
    const task = (async () => {
      const createBuilder = (image: { id: string; sandboxGroupId?: string }) =>
        client.create({
          name: assets.snapshotName,
          image: image.id,
          ...(image.sandboxGroupId ? { sandboxGroupId: image.sandboxGroupId } : {}),
          plan: "1c-2g",
          lifetimeSec: BUILDER_LIFETIME_SEC,
        });
      const builder = await createBuilder(await imageId(assets)).catch(async (error: unknown) => {
        if (!(error instanceof SandboxImageNotFoundError)) throw error;
        reportFailure("Retry Render app image import", error, assets.snapshotName);
        importedImage = undefined;
        return createBuilder(await imageId(assets));
      });
      try {
        const buildSignal = AbortSignal.timeout(RUNNER_BUILD_TIMEOUT_MS);
        await client.writeTarBytes(builder.id, RENDER_RUNNER_ROOT, await makeTar(assets.files), buildSignal);
        const result = await client.execCommand(
          builder.id,
          `set -eu; umask 077; sh ${RENDER_RUNNER_ROOT}/prepare.sh ${RENDER_RUNNER_ROOT}`,
          buildSignal,
        );
        if (result.exitCode !== 0)
          throw execFailure("Prepare Render app runtime", { ...result, code: result.exitCode });
        const snapshot = await client.createSnapshot(builder.id, assets.snapshotName, "runtime");
        const ready = await client.waitSnapshot(snapshot);
        const ref = { id: ready.id, sandboxGroupId: ready.sandboxGroupId };
        cachedSnapshots.set(assets.snapshotName, ref);
        await pruneSupersededSnapshots(assets.snapshotName);
        return ref;
      } finally {
        await client
          .terminate(builder.id)
          .catch(reportFailureAs("Terminate Render app builder", undefined, builder.id));
      }
    })().finally(() => {
      if (runnerBuilds.get(assets.snapshotName) === task) runnerBuilds.delete(assets.snapshotName);
    });
    runnerBuilds.set(assets.snapshotName, task);
    return task;
  }

  async function pruneSupersededSnapshots(keepName: string): Promise<void> {
    if (!client.listSnapshots) return;
    const existing = await client.listSnapshots(RUNNER_SNAPSHOT_PREFIX).catch(
      reportFailureAs(
        "List superseded Render runner snapshots",
        [] as Array<{
          id: string;
          sandboxGroupId: string;
          status: "creating" | "available" | "failed";
          name: string;
        }>,
        keepName,
      ),
    );
    for (const snapshot of existing) {
      if (snapshot.name === keepName) continue;
      await client
        .deleteSnapshot(snapshot)
        .catch(
          reportFailureAs("Delete superseded Render runner snapshot", undefined, `${snapshot.name} (${snapshot.id})`),
        );
    }
  }

  function assets(): Promise<RenderRunnerAssets> {
    return (runtimeAssets ??= readRenderRunnerAssets().catch((error: unknown) => {
      runtimeAssets = undefined;
      throw error;
    }));
  }

  async function ensureSnapshot(locks: AdvisoryLock): Promise<{ id: string; sandboxGroupId: string }> {
    const current = await assets();
    const initial = cachedSnapshots.get(current.snapshotName);
    if (initial) return initial;
    return locks.withLock(`render-runner:${current.snapshotName}`, async () => {
      const cached = cachedSnapshots.get(current.snapshotName);
      if (cached) return cached;
      const existing = await client.findSnapshot(current.snapshotName);
      if (existing) {
        const ref = { id: existing.id, sandboxGroupId: existing.sandboxGroupId };
        cachedSnapshots.set(current.snapshotName, ref);
        return ref;
      }
      return buildSnapshot(current);
    });
  }

  return {
    assets,
    ensureSnapshot,

    async createSandbox(locks: AdvisoryLock, options: RunnerSandboxOptions): Promise<RenderSandboxInfo> {
      const current = await assets();
      const createWith = (snapshot?: { id: string; sandboxGroupId: string }) =>
        client.create({
          ...options,
          ...(snapshot
            ? { snapshotId: snapshot.id, sandboxGroupId: snapshot.sandboxGroupId }
            : { snapshotName: current.snapshotName }),
        });
      const initial = cachedSnapshots.get(current.snapshotName);
      try {
        return await createWith(initial);
      } catch (error: unknown) {
        if (!(error instanceof SandboxSnapshotNotFoundError || error instanceof SandboxSnapshotNotReadyError))
          throw error;
        cachedSnapshots.delete(current.snapshotName);
        return createWith(await ensureSnapshot(locks));
      }
    },
  };
}
