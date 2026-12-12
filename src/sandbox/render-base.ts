import { SandboxImageInUseError, SandboxSnapshotNotFoundError } from "@renderinc/sdk";
import { setTimeout as wait } from "node:timers/promises";
import type { DurableMap } from "../persistence/durable-map.ts";
import { sleep } from "../util/async.ts";
import { errMessage, swallow, swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import type { RenderClient, RenderSnapshot } from "./render-client.ts";
import { parseRenderSandboxImage, RENDER_BASE_TOOLS } from "./render-limits.ts";

const BUILDER_LIFETIME_SEC = 3600;
const PREPARE_POLL_MS = 15_000;
const PREPARE_RETRY_MS = 5 * 60_000;
const READY_POLL_MS = 5_000;
const READY_WAIT_MS = 45 * 60_000;
const TOOL_PROBE_SEC = 60;
const TOOL_PROBE = `for c in ${RENDER_BASE_TOOLS.map(([, command]) => shq(command)).join(" ")}; do command -v "$c" >/dev/null 2>&1 && echo "$c"; done; true`;

export interface StoredRenderBase {
  ref: string;
  chosenImage?: string;
  sandboxGroupId?: string;
  imageId?: string;
  snapshot?: RenderSnapshot;
  tools?: string[];
  readyAtMs?: number;
  retiredAtMs?: number;
  error?: string;
}

interface RenderGolden {
  ref: string;
  snapshotId: string;
  imageId: string;
  tools?: string[];
}

type Progress = "ready" | "pending" | "failed";

export interface RenderBase {
  ready(onStatus?: (text: string) => void): Promise<RenderGolden>;
  prepare(signal: AbortSignal): Promise<void>;
}

export interface RenderBaseOptions {
  client: RenderClient;
  store: DurableMap<StoredRenderBase>;
  image: string;
  chosenImage?: string;
  sandboxGroupId?: string;
  keepImages?: readonly string[];
  hold?: <T>(work: () => Promise<T>) => Promise<T | null>;
  pollMs?: number;
  waitMs?: number;
  prepareMs?: number;
  retryMs?: number;
  onError?: (e: { category: string; code: string; message: string }) => void;
}

const goldenOf = (record: StoredRenderBase): RenderGolden => ({
  ref: record.ref,
  snapshotId: record.snapshot!.id,
  imageId: record.imageId!,
  ...(record.tools ? { tools: record.tools } : {}),
});

export function createRenderBase(opts: RenderBaseOptions): RenderBase {
  const { client, store } = opts;
  const image = parseRenderSandboxImage(opts.image);
  const keyOf = (digest: string): string => (opts.sandboxGroupId ? `${opts.sandboxGroupId}:${digest}` : digest);
  const key = keyOf(image.digest);
  const kept = new Set([key, ...(opts.keepImages ?? []).map((ref) => keyOf(parseRenderSandboxImage(ref).digest))]);
  const isReady = (record: StoredRenderBase): boolean =>
    record.readyAtMs !== undefined &&
    record.imageId !== undefined &&
    record.snapshot?.status === "available" &&
    record.sandboxGroupId === opts.sandboxGroupId;
  const hold = opts.hold ?? (<T>(work: () => Promise<T>) => work());
  const pollMs = opts.pollMs ?? READY_POLL_MS;
  const waitMs = opts.waitMs ?? READY_WAIT_MS;
  const prepareMs = opts.prepareMs ?? PREPARE_POLL_MS;
  const retryMs = opts.retryMs ?? PREPARE_RETRY_MS;

  async function finish(snapshot: RenderSnapshot): Promise<Progress> {
    try {
      const available = await client.waitSnapshot(snapshot);
      await store.update(key, (value) => ({
        ...value,
        snapshot: available,
        readyAtMs: value.readyAtMs ?? Date.now(),
        retiredAtMs: undefined,
      }));
      return "ready";
    } catch (error) {
      const current = await client
        .getSnapshot(snapshot)
        .catch((lookup: unknown) =>
          lookup instanceof SandboxSnapshotNotFoundError
            ? undefined
            : swallowAs(`render-base: look up golden ${snapshot.id}`, { ...snapshot, status: "creating" as const })(
                lookup,
              ),
        );
      if (current?.status === "creating") {
        swallow(`render-base: golden ${snapshot.id} is not available yet`, error);
        return "pending";
      }
      await store
        .mutateMany([
          {
            id: key,
            apply: (value) => ({ ...value!, ...(value?.snapshot?.id === snapshot.id ? { snapshot: undefined } : {}) }),
          },
        ])
        .catch(swallowAs(`render-base: clear failed golden ${snapshot.id}`, undefined));
      await client
        .deleteSnapshot(snapshot)
        .catch(swallowAs(`render-base: delete unfinished golden ${snapshot.id}`, undefined));
      throw error;
    }
  }

  async function build(imageId: string): Promise<Progress> {
    const builder = await client.create({ image: imageId, lifetimeSec: BUILDER_LIFETIME_SEC });
    let progress: Progress = "failed";
    try {
      const probe = await client.runScript(builder.id, TOOL_PROBE, TOOL_PROBE_SEC);
      if (probe.exitCode !== 0) throw new Error(`Render could not list the tools in ${image.ref}: ${probe.stderr}`);
      const found = new Set(probe.stdout.split("\n"));
      const tools = RENDER_BASE_TOOLS.filter(([, command]) => found.has(command)).map(([label]) => label);
      const staged = await client.createSnapshot(builder.id, image.name, "runtime");
      await store.merge(key, { snapshot: staged, tools });
      progress = await finish(staged);
      return progress;
    } finally {
      if (progress !== "pending")
        await client.terminate(builder.id).catch(swallowAs(`render-base: terminate builder ${builder.id}`, undefined));
    }
  }

  async function step(): Promise<Progress> {
    const record =
      (await store.get(key)) ??
      (await store.putIfAbsent(key, {
        ref: image.ref,
        ...(opts.chosenImage ? { chosenImage: opts.chosenImage } : {}),
        ...(opts.sandboxGroupId ? { sandboxGroupId: opts.sandboxGroupId } : {}),
      }));
    if (isReady(record)) return "ready";
    try {
      if (record.error) await store.merge(key, { error: undefined });
      let imageId = record.imageId;
      if (!imageId) {
        const imported = await client.importImage(image.source, image.name);
        if (imported.status === "failed")
          throw new Error(`Render image ${imported.id} failed: ${imported.failureReason || "no provider reason"}`);
        if (imported.status !== "succeeded") return "pending";
        if (imported.sourceDigest !== image.digest)
          throw new Error(
            `Render imported ${image.source} as ${imported.sourceDigest}, not the pinned ${image.digest}`,
          );
        imageId = imported.id;
        await store.merge(key, { imageId });
      }
      if (record.snapshot) return await finish(record.snapshot);
      return await build(imageId);
    } catch (error) {
      const message = errMessage(error);
      opts.onError?.({ category: "sandbox_image", code: "base_image_failed", message });
      await store.merge(key, { error: message }).catch(swallowAs("render-base: record the build error", undefined));
      return "failed";
    }
  }

  async function retireSuperseded(): Promise<void> {
    const entries = await store.entries();
    const readyAtMs = entries.find(([entryKey]) => entryKey === key)?.[1].readyAtMs;
    if (readyAtMs === undefined) return;
    for (const [entryKey, record] of entries) {
      if (
        kept.has(entryKey) ||
        record.chosenImage !== opts.chosenImage ||
        record.sandboxGroupId !== opts.sandboxGroupId ||
        record.retiredAtMs ||
        record.readyAtMs === undefined ||
        record.readyAtMs >= readyAtMs
      )
        continue;
      try {
        if (record.snapshot) {
          await client.deleteSnapshot(record.snapshot);
          await store.merge(entryKey, { snapshot: undefined });
        }
        const retired = parseRenderSandboxImage(record.ref);
        await client.deleteImage(retired.name, retired.digest);
        await store.merge(entryKey, { imageId: undefined, retiredAtMs: Date.now() });
      } catch (error) {
        if (error instanceof SandboxImageInUseError) continue;
        swallow(`render-base: retire superseded golden ${record.ref}`, error);
      }
    }
  }

  return {
    async prepare(signal) {
      while (!signal.aborted) {
        const progress = await hold(step).catch((error: unknown): Progress => {
          if (signal.aborted) return "failed";
          opts.onError?.({ category: "sandbox_image", code: "base_image_failed", message: errMessage(error) });
          return "failed";
        });
        if (progress === "ready") {
          await hold(retireSuperseded).catch(swallowAs("render-base: retire superseded goldens", undefined));
          return;
        }
        await wait(progress === "failed" ? retryMs : prepareMs, undefined, { signal, ref: false }).catch(() => {});
      }
    },
    async ready(onStatus) {
      const deadline = Date.now() + waitMs;
      for (let announced = false; ; announced = true) {
        const own = await store.get(key);
        if (own && isReady(own)) return goldenOf(own);
        const other = (await store.entries())
          .map(([, record]) => record)
          .filter((record) => isReady(record) && record.chosenImage === opts.chosenImage)
          .sort((a, b) => b.readyAtMs! - a.readyAtMs!)[0];
        if (other) return goldenOf(other);
        if (own?.error) throw new Error(`Render sandbox image ${image.ref} is not ready: ${own.error}`);
        if (Date.now() >= deadline)
          throw new Error(
            `Render sandbox image ${image.ref} is still being prepared after ${waitMs / 60_000} minutes; try again later`,
          );
        if (!announced)
          onStatus?.("Preparing the sandbox image for this deployment; the first start takes a few minutes");
        await sleep(pollMs);
      }
    },
  };
}
