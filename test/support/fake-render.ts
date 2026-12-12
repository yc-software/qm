import {
  SandboxImageFailedError,
  SandboxImageInUseError,
  SandboxImageNotFoundError,
  SandboxPortNotExposedError,
  type SandboxSharedFilesystem,
  SandboxSnapshotNotFoundError,
  SandboxSnapshotNotReadyError,
  type SandboxSnapshotKind,
} from "@renderinc/sdk";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import {
  RENDER_SCRIPT_DIR,
  type RenderClient,
  type RenderImage,
  type RenderSandboxInfo,
  type RenderSnapshot,
} from "../../src/sandbox/render-client.ts";
import type { PublishedApp } from "../../src/deploy/deploy-store.ts";
import { parseTar } from "../../src/sandbox/tar.ts";
import { scopeId } from "../../src/types.ts";

export function fakeApp(versions: PublishedApp["versions"] = []): PublishedApp {
  return {
    id: randomUUID(),
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    currentVersion: 1,
    status: "stopped",
    endpoint: null,
    versions,
  };
}

export function createFakeRender() {
  const execFileAsync = promisify(execFile);
  const root = mkdtempSync(join(tmpdir(), "fake-render-"));
  const sandboxes = new Map<string, RenderSandboxInfo>();
  const labels = new Map<string, { name?: string; createdAtMs: number }>();
  const allowlists = new Map<string, string[]>();
  const sharedMounts = new Map<string, SandboxSharedFilesystem[]>();
  const snapshots = new Map<string, RenderSnapshot>();
  const snapshotSources = new Map<string, { sandboxId: string; name: string; kind: string; requestedAtMs: number }>();
  const images = new Map<string, RenderImage & { name: string; source: string }>();
  const goldens = new Map<string, RenderSnapshot>();
  const registry = new Map<string, string>();
  const imports: Array<{ source: string; name: string }> = [];
  let importFailure: string | undefined;
  let slowImports = false;
  const createdFrom: Array<string | undefined> = [];
  const commands: string[] = [];
  const deleted: string[] = [];
  const terminated: string[] = [];
  let checkpointError: Error | undefined;
  let loseCheckpointReply: RenderSnapshot["status"] | undefined;
  let terminateError: Error | undefined;
  const terminateErrors = new Map<string, Error>();
  const home = (id: string): string => join(root, id);
  const requireRunning = (id: string): RenderSandboxInfo => {
    const info = sandboxes.get(id);
    if (info?.status === "suspended") info.status = "running";
    if (info?.status !== "running") throw new Error(`Render sandbox ${id} is no longer running`);
    return info;
  };
  const mapped = (id: string, path: string): string => {
    if (path.startsWith(`${root}/`)) return path;
    const shared = sharedMounts
      .get(id)
      ?.find((mount) => path === mount.mountPath || path.startsWith(`${mount.mountPath}/`));
    if (shared) return join(root, "sfs", shared.name, path.slice(shared.mountPath.length));
    if (path.startsWith(`${RENDER_SCRIPT_DIR}/`)) return `${home(id)}${path}`;
    return path.replace(/^\/tmp\//, `${home(id)}/tmp/`).replace(/^\/root(?![A-Za-z0-9_-])/, home(id));
  };
  const translate = (id: string, script: string): string =>
    script
      .replace(/\/tmp\//g, `${home(id)}/tmp/`)
      .replace(/\/root(?![A-Za-z0-9_-])/g, home(id))
      .replace(/tar --no-recursion --null -T ('[^']+') -cf ('[^']+')/g, "xargs -0 tar --no-recursion -cf $2 -- < $1")
      .replaceAll(RENDER_SCRIPT_DIR, `${home(id)}${RENDER_SCRIPT_DIR}`);
  const execute = async (id: string, script: string) => {
    mkdirSync(join(home(id), "tmp"), { recursive: true });
    const file = join(root, `run-${randomUUID()}.sh`);
    writeFileSync(file, translate(id, script));
    try {
      const result = await execFileAsync("/bin/sh", [file], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home(id), COPYFILE_DISABLE: "1" },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30_000,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    } catch (error) {
      const result = error as Error & { code?: number; signal?: NodeJS.Signals; stdout?: string; stderr?: string };
      const exitCode = result.signal ? 128 + constants.signals[result.signal] : result.code;
      if (typeof exitCode !== "number") throw new Error(result.message, { cause: error });
      return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", exitCode };
    } finally {
      rmSync(file, { force: true });
    }
  };
  const runProxyCommand = async (id: string, command: string) => {
    requireRunning(id);
    for (const [path] of command.matchAll(new RegExp(`${RENDER_SCRIPT_DIR}/[0-9a-f-]+\\.sh`, "g"))) {
      const script = mapped(id, path);
      if (existsSync(script)) writeFileSync(script, translate(id, readFileSync(script, "utf8")));
    }
    return execute(id, command);
  };
  const startImport = (source: string, name: string) => {
    imports.push({ source, name });
    const digest = registry.get(source);
    if (!digest) throw new Error(`no image published at ${source}`);
    const existing = [...images.values()].find(
      (image) => image.name === name && image.sourceDigest === digest && image.status !== "failed",
    );
    if (existing) return existing;
    const id = `sbb-${String(images.size + 1).padStart(20, "0")}`;
    const ready: RenderImage["status"] = slowImports ? "running" : "succeeded";
    const image: RenderImage & { name: string; source: string } = {
      id,
      status: importFailure ? "failed" : ready,
      sourceDigest: digest,
      name,
      source,
    };
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, ".base-image"), `${source}@${digest}\n`);
    images.set(id, image);
    return image;
  };
  const client: RenderClient = {
    async create({
      name,
      snapshotId,
      snapshotName,
      image,
      lifetimeSec,
      exposePorts,
      sharedFilesystems,
      egressAllowlist,
      onCreated,
    }) {
      const id = `sbx-${sandboxes.size + 1}`;
      const exposedPorts = exposePorts?.map((port) => ({ port, url: `https://${id}--${port}.example` }));
      const info: RenderSandboxInfo = {
        id,
        status: "running",
        expiresAtMs: lifetimeSec ? Date.now() + lifetimeSec * 1000 : Infinity,
        ...(exposedPorts?.length ? { exposedPorts } : {}),
      };
      let resolvedSnapshot = snapshotId;
      if (!resolvedSnapshot && snapshotName) {
        const named = [...snapshots.values()]
          .filter((entry) => snapshotSources.get(entry.id)?.name === snapshotName)
          .sort(
            (a, b) => (snapshotSources.get(b.id)?.requestedAtMs ?? 0) - (snapshotSources.get(a.id)?.requestedAtMs ?? 0),
          )[0];
        if (!named)
          throw new SandboxSnapshotNotFoundError(
            `snapshot ${snapshotName} not found`,
            404,
            undefined,
            "snapshot_not_found",
          );
        if (named.status !== "available")
          throw new SandboxSnapshotNotReadyError(
            `snapshot ${snapshotName} is ${named.status}`,
            409,
            undefined,
            "snapshot_not_available",
          );
        resolvedSnapshot = named.id;
      }
      if (resolvedSnapshot) {
        if ((snapshots.get(resolvedSnapshot) ?? goldens.get(resolvedSnapshot))?.status !== "available")
          throw new Error("checkpoint unavailable");
        cpSync(join(root, resolvedSnapshot), home(id), { recursive: true });
      } else if (image) {
        if (!images.has(image))
          throw new SandboxImageNotFoundError(`image ${image} not found`, 404, undefined, "build_not_found");
        if (images.get(image)?.status !== "succeeded") throw new Error(`image ${image} is not ready`);
        cpSync(join(root, image), home(id), { recursive: true });
      } else {
        mkdirSync(home(id), { recursive: true });
      }
      sandboxes.set(id, info);
      labels.set(id, { ...(name ? { name } : {}), createdAtMs: Date.now() });
      if (egressAllowlist) allowlists.set(id, egressAllowlist);
      if (sharedFilesystems?.length) {
        sharedMounts.set(id, sharedFilesystems);
        for (const mount of sharedFilesystems) mkdirSync(join(root, "sfs", mount.name), { recursive: true });
      }
      createdFrom.push(resolvedSnapshot ?? image);
      try {
        await onCreated?.(id);
      } catch (error) {
        info.status = "terminated";
        terminated.push(id);
        throw error;
      }
      return { ...info };
    },
    async importImage(source, name) {
      const image = startImport(source, name);
      return {
        id: image.id,
        sandboxGroupId: "sbg-test",
        status: image.status,
        sourceDigest: image.sourceDigest,
        ...(image.status === "failed" ? { failureReason: importFailure } : {}),
      };
    },
    async waitImage(ref) {
      const image = images.get(ref.id);
      if (!image) throw new SandboxImageNotFoundError(`image ${ref.id} not found`, 404, undefined, "build_not_found");
      if (image.status === "failed")
        throw new SandboxImageFailedError(`image ${ref.id} failed`, ref.id, importFailure ?? "import failed");
      if (image.status !== "succeeded") throw new Error(`image ${ref.id} is still ${image.status}`);
      return {
        id: image.id,
        sandboxGroupId: ref.sandboxGroupId ?? "sbg-test",
        status: image.status,
        sourceDigest: image.sourceDigest,
      };
    },
    async deleteImage(name, sourceDigest) {
      for (const image of [...images.values()].filter((i) => i.name === name && i.sourceDigest === sourceDigest)) {
        const marker = `${image.source}@${image.sourceDigest}\n`;
        const holds = (id: string) =>
          existsSync(join(root, id, ".base-image")) && readFileSync(join(root, id, ".base-image"), "utf8") === marker;
        if ([...snapshots.keys(), ...sandboxes.keys()].some(holds))
          throw new SandboxImageInUseError(`image ${image.id} is in use`, 409);
        images.delete(image.id);
      }
    },
    async get(id) {
      const info = sandboxes.get(id);
      if (!info) return null;
      const egressAllowlist = allowlists.get(id);
      return { ...info, ...(egressAllowlist ? { egressAllowlist } : {}) };
    },
    async publicUrl(id, port) {
      const info = sandboxes.get(id);
      const exposed = info?.exposedPorts?.find((entry) => entry.port === port);
      if (!exposed)
        throw new SandboxPortNotExposedError(`port ${port} not exposed`, 404, undefined, "port_not_exposed");
      return exposed.url;
    },
    async listLive(name) {
      return [...sandboxes.values()]
        .filter(
          (info) => labels.get(info.id)?.name === name && info.status !== "terminated" && info.status !== "errored",
        )
        .map((info) => ({ id: info.id, createdAtMs: labels.get(info.id)!.createdAtMs }));
    },
    async terminate(id) {
      if (terminateError ?? terminateErrors.get(id)) throw terminateError ?? terminateErrors.get(id);
      terminated.push(id);
      const info = sandboxes.get(id);
      if (info) info.status = "terminated";
      rmSync(home(id), { recursive: true, force: true });
    },
    async suspend(id) {
      requireRunning(id).status = "suspended";
    },
    async execCommand(id, command) {
      requireRunning(id);
      commands.push(command);
      return execute(id, command);
    },
    async runScript(id, script) {
      requireRunning(id);
      commands.push(script);
      return execute(id, script);
    },
    async readFileBytes(id, path) {
      requireRunning(id);
      return existsSync(mapped(id, path)) ? readFileSync(mapped(id, path)) : null;
    },
    async writeFileBytes(id, path, data) {
      requireRunning(id);
      const dest = mapped(id, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    },
    async writeTarBytes(id, absDir, archive) {
      requireRunning(id);
      for (const entry of await parseTar(archive)) {
        const dest = mapped(id, join(absDir, entry.path));
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, entry.data, entry.mode !== undefined ? { mode: entry.mode } : undefined);
      }
    },
    async createSnapshot(id, name, kind) {
      requireRunning(id);
      if (checkpointError) throw checkpointError;
      const snapshotId = `snp-${snapshots.size + deleted.length + 1}`;
      const snapshot: RenderSnapshot = {
        id: snapshotId,
        sandboxGroupId: "sbg-test",
        status: "available",
        capturedAtMs: Date.now(),
      };
      cpSync(home(id), join(root, snapshotId), { recursive: true });
      snapshots.set(snapshotId, snapshot);
      snapshotSources.set(snapshotId, { sandboxId: id, name, kind, requestedAtMs: snapshot.capturedAtMs! });
      if (loseCheckpointReply) {
        snapshot.status = loseCheckpointReply;
        loseCheckpointReply = undefined;
        throw new Error("connection reset");
      }
      return { ...snapshot };
    },
    async findSnapshot(name) {
      const match = [...snapshots.values()]
        .filter((snapshot) => snapshot.status === "available" && snapshotSources.get(snapshot.id)?.name === name)
        .sort(
          (a, b) => (snapshotSources.get(b.id)?.requestedAtMs ?? 0) - (snapshotSources.get(a.id)?.requestedAtMs ?? 0),
        )[0];
      return match ? { ...match } : null;
    },
    async getSnapshot(snapshot) {
      const value = snapshots.get(snapshot.id);
      if (!value)
        throw new SandboxSnapshotNotFoundError(`Render checkpoint ${snapshot.id} is no longer available`, 404);
      return { ...value };
    },
    async waitSnapshot(snapshot) {
      const value = await client.getSnapshot(snapshot);
      if (value.status === "failed")
        throw new Error(`Render checkpoint ${value.id} failed: ${value.error || "no provider reason"}`);
      if (value.status === "creating") throw new Error(`Render checkpoint ${value.id} did not finish`);
      return value;
    },
    async deleteSnapshot(snapshot) {
      if (snapshots.get(snapshot.id)?.status === "creating") throw new Error("snapshot_creating");
      deleted.push(snapshot.id);
      snapshots.delete(snapshot.id);
      rmSync(join(root, snapshot.id), { recursive: true, force: true });
    },
  };
  return {
    client,
    sandboxes,
    snapshots,
    createdFrom,
    images,
    imports,
    startImport,
    commands,
    deleted,
    terminated,
    home,
    runProxyCommand,
    seedGolden(ref: string) {
      const id = `snp-golden-${goldens.size + 1}`;
      mkdirSync(join(root, id), { recursive: true });
      writeFileSync(join(root, id, ".base-image"), `${ref}\n`);
      goldens.set(id, { id, sandboxGroupId: "sbg-test", status: "available" });
      return id;
    },
    publishImage(source: string, digest: string) {
      registry.set(source, digest);
    },
    failImport(reason?: string) {
      importFailure = reason;
    },
    slowImports(on = true) {
      slowImports = on;
      if (!on) for (const image of images.values()) if (image.status === "running") image.status = "succeeded";
    },
    failCheckpoint(error?: Error) {
      checkpointError = error;
    },
    loseCheckpointReply(status: RenderSnapshot["status"] = "available") {
      loseCheckpointReply = status;
    },
    allowlistOf(sandboxId: string) {
      return allowlists.get(sandboxId);
    },
    sharedFilesystemsOf(sandboxId: string) {
      return sharedMounts.get(sandboxId);
    },
    nameOf(sandboxId: string) {
      return labels.get(sandboxId)?.name;
    },
    createdAtMs(sandboxId: string) {
      return labels.get(sandboxId)?.createdAtMs;
    },
    age(sandboxId: string, ms: number) {
      labels.get(sandboxId)!.createdAtMs -= ms;
    },
    snapshotSource(snapshotId: string) {
      return snapshotSources.get(snapshotId);
    },
    failTerminate(error?: Error, sandboxId?: string) {
      if (sandboxId) {
        if (error) terminateErrors.set(sandboxId, error);
        else terminateErrors.delete(sandboxId);
      } else terminateError = error;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface FakeRenderTokenRequest {
  sandboxId: string;
  operation: string;
  body: string;
}

export function serveFakeRenderApi(
  t: TestContext,
  fake: ReturnType<typeof createFakeRender>,
  intercept?: (request: Request) => Response | Promise<Response | undefined> | undefined,
) {
  interface FakeGroup {
    id: string;
    name: string;
    region: string;
    isDefault: boolean;
  }
  const tokenRequests: FakeRenderTokenRequest[] = [];
  const proxyCommands: string[] = [];
  let groups: FakeGroup[] = [{ id: "sbg-default", name: "Default", region: "virginia", isDefault: true }];
  let groupCreatedElsewhere: { name: string; region: string } | undefined;
  let groupCreates = 0;
  let groupSeq = 1;
  const sandboxGroups = new Map<string, string>();
  const imageGroups = new Map<string, string>();
  const nextGroupId = () => (groups.some((entry) => entry.id === "sbg-test") ? `sbg-test-${++groupSeq}` : "sbg-test");
  const uploads: Array<{ sandboxId: string; path: string; data: Buffer }> = [];
  const lifetimes = new Map<string, { timeoutSeconds: number; idleTimeoutSeconds: number }>();
  const sandboxJson = (id: string) => {
    const groupId = sandboxGroups.get(id) ?? "sbg-test";
    const groupRegion = groups.find((entry) => entry.id === groupId)?.region ?? "oregon";
    return {
      id,
      name: fake.nameOf(id) ?? null,
      sandboxGroupId: groupId,
      status: fake.sandboxes.get(id)!.status,
      plan: "starter",
      region: groupRegion,
      networkPolicy: fake.allowlistOf(id)
        ? { type: "allow-list", rules: fake.allowlistOf(id)!.map((domain) => ({ domain, protocol: "https" })) }
        : { type: "allow-all" },
      timeoutSeconds: 86400,
      idleTimeoutSeconds: 900,
      ...lifetimes.get(id),
      ...(fake.sandboxes.get(id)!.exposedPorts
        ? {
            exposedPorts: fake.sandboxes
              .get(id)!
              .exposedPorts!.map(({ port, url }) => ({ protocol: "tcp", port, url })),
          }
        : {}),
      ...(fake.sharedFilesystemsOf(id) ? { sharedFilesystems: fake.sharedFilesystemsOf(id) } : {}),
      createdAt: new Date(fake.createdAtMs(id)!).toISOString(),
    };
  };
  const snapshotJson = (snapshot: RenderSnapshot) => ({
    id: snapshot.id,
    name: fake.snapshotSource(snapshot.id)?.name ?? null,
    sandboxGroupId: snapshot.sandboxGroupId,
    sourceSandboxId: fake.snapshotSource(snapshot.id)?.sandboxId ?? "sbx-source",
    kind: fake.snapshotSource(snapshot.id)?.kind ?? "runtime",
    status: snapshot.status,
    plan: "starter",
    requestedAt: new Date().toISOString(),
    ...(snapshot.capturedAtMs ? { capturedAt: new Date(snapshot.capturedAtMs).toISOString() } : {}),
    ttlSeconds: 0,
    expiresAt: "9999-12-31T23:59:59Z",
  });
  const imageJson = (id: string, fallbackGroupId = "sbg-test") => {
    const stored = fake.images.get(id)!;
    const colon = stored.source.lastIndexOf(":");
    const [repository, reference] = [stored.source.slice(0, colon), stored.source.slice(colon + 1)];
    return {
      id,
      sandboxGroupId: imageGroups.get(id) ?? fallbackGroupId,
      name: stored.name,
      source: { repository, image: repository.split("/").pop(), reference },
      sourceDigest: stored.sourceDigest,
      status: stored.status,
      ...(stored.status === "failed" ? { failureReason: "import failed" } : {}),
      createdAt: new Date().toISOString(),
    };
  };
  const missing = () => Response.json({ message: "not found" }, { status: 404 });
  const api = async (request: Request, path: string, query: URLSearchParams): Promise<Response> => {
    let match: RegExpExecArray | null;
    if (request.method === "POST" && path === "/sandboxes") {
      const body = (await request.json()) as {
        name?: string;
        sandboxGroupId?: string;
        snapshotId?: string;
        snapshotName?: string;
        buildId?: string;
        timeoutSeconds?: number;
        idleTimeoutSeconds?: number;
        exposePorts?: number[];
        exposedPorts?: Array<{ port: number }>;
        sharedFilesystems?: SandboxSharedFilesystem[];
        networkPolicy?: { type: string; rules?: Array<{ domain: string }> };
      };
      const targetGroup = body.sandboxGroupId
        ? groups.find((entry) => entry.id === body.sandboxGroupId)
        : groups.find((entry) => entry.isDefault);
      if (!targetGroup) return missing();
      const ports = body.exposePorts ?? body.exposedPorts?.map((entry) => entry.port);
      try {
        const { id } = await fake.client.create({
          ...(body.name ? { name: body.name } : {}),
          ...(body.snapshotId ? { snapshotId: body.snapshotId } : {}),
          ...(body.snapshotName ? { snapshotName: body.snapshotName } : {}),
          ...(body.buildId ? { image: body.buildId } : {}),
          ...(ports ? { exposePorts: ports } : {}),
          ...(body.sharedFilesystems ? { sharedFilesystems: body.sharedFilesystems } : {}),
          ...(body.networkPolicy?.type === "allow-list"
            ? { egressAllowlist: (body.networkPolicy.rules ?? []).map((rule) => rule.domain) }
            : {}),
          lifetimeSec: body.timeoutSeconds ?? 86400,
        });
        sandboxGroups.set(id, targetGroup.id);
        lifetimes.set(id, {
          timeoutSeconds: body.timeoutSeconds ?? 86400,
          idleTimeoutSeconds: body.idleTimeoutSeconds ?? 900,
        });
        return Response.json(sandboxJson(id), { status: 201 });
      } catch (error) {
        if (error instanceof SandboxSnapshotNotFoundError || error instanceof SandboxImageNotFoundError)
          return Response.json({ message: error.message, code: error.code }, { status: 404 });
        if (error instanceof SandboxSnapshotNotReadyError)
          return Response.json({ message: error.message, code: error.code }, { status: 409 });
        throw error;
      }
    }
    if (path === "/sandboxes" && request.method === "GET") {
      const statuses = new Set(query.getAll("status"));
      const matching = [...fake.sandboxes.values()].filter(
        (info) => fake.nameOf(info.id) === query.get("name") && statuses.has(info.status),
      );
      const start = query.has("cursor") ? matching.findIndex((info) => info.id === query.get("cursor")) + 1 : 0;
      const page = matching.slice(start, start + Number(query.get("limit") ?? 20));
      return Response.json(page.map((info) => ({ sandbox: sandboxJson(info.id), cursor: info.id })));
    }
    if ((match = /^\/sandboxes\/([^/]+)\/ports\/([0-9]+)$/.exec(path)) && request.method === "GET") {
      const [, sandboxId, rawPort] = match;
      if (!fake.sandboxes.has(sandboxId!)) return missing();
      const exposed = fake.sandboxes.get(sandboxId!)!.exposedPorts?.find((entry) => entry.port === Number(rawPort));
      return exposed
        ? Response.json({ protocol: "tcp", port: exposed.port, url: exposed.url })
        : Response.json({ message: "port not exposed", code: "port_not_exposed" }, { status: 404 });
    }
    if ((match = /^\/sandboxes\/([^/]+)$/.exec(path)))
      return fake.sandboxes.has(match[1]!) ? Response.json(sandboxJson(match[1]!)) : missing();
    if ((match = /^\/sandboxes\/([^/]+)\/terminate$/.exec(path)) && request.method === "POST") {
      if (!fake.sandboxes.has(match[1]!)) return missing();
      await fake.client.terminate(match[1]!);
      return new Response(null, { status: 204 });
    }
    if ((match = /^\/sandboxes\/([^/]+)\/suspend$/.exec(path)) && request.method === "POST") {
      if (!fake.sandboxes.has(match[1]!)) return missing();
      await fake.client.suspend(match[1]!);
      return new Response(null, { status: 202 });
    }
    if ((match = /^\/sandboxes\/([^/]+)\/(runs|files)\/([a-z]+)\/token$/.exec(path))) {
      const [, sandboxId, kind, operation] = match as unknown as [string, string, string, string];
      tokenRequests.push({ sandboxId, operation, body: await request.text() });
      if (kind === "runs")
        return Response.json({
          uri: `https://${sandboxId}.sandbox.test/runs/${operation}`,
          method: "POST",
          token: "run-token",
          executionId: `exe-${tokenRequests.length}`,
        });
      const target = new URL(`https://${sandboxId}.sandbox.test/files`);
      target.searchParams.set("path", query.get("path")!);
      return Response.json({
        uri: target.toString(),
        method: operation === "upload" ? "PUT" : "GET",
        token: "file-token",
      });
    }
    if ((match = /^\/sandboxes\/([^/]+)\/snapshots$/.exec(path)) && request.method === "POST") {
      const body = (await request.json()) as { name: string; kind: SandboxSnapshotKind };
      const createdSnapshot = await fake.client.createSnapshot(match[1]!, body.name, body.kind);
      const groupId = sandboxGroups.get(match[1]!) ?? createdSnapshot.sandboxGroupId;
      fake.snapshots.set(createdSnapshot.id, { ...createdSnapshot, sandboxGroupId: groupId });
      return Response.json(snapshotJson({ ...createdSnapshot, sandboxGroupId: groupId }), {
        status: 201,
      });
    }
    const groupPayload = (entry: FakeGroup) => ({
      id: entry.id,
      ownerId: "tea-test",
      name: entry.name,
      region: entry.region,
      isDefault: entry.isDefault,
      concurrencyLimit: 20,
    });
    if (path === "/sandbox-groups" && request.method === "POST") {
      groupCreates++;
      if (groupCreatedElsewhere) {
        groups.push({
          id: nextGroupId(),
          name: groupCreatedElsewhere.name,
          region: groupCreatedElsewhere.region,
          isDefault: groups.length === 0,
        });
        groupCreatedElsewhere = undefined;
      }
      const body = (await request.json()) as { name: string; region?: string };
      if (groups.some((entry) => entry.name === body.name))
        return Response.json({ message: "name taken" }, { status: 409 });
      const created: FakeGroup = {
        id: nextGroupId(),
        name: body.name,
        region: body.region ?? "oregon",
        isDefault: groups.length === 0,
      };
      groups.push(created);
      return Response.json(groupPayload(created), { status: 201 });
    }
    if (path === "/sandbox-groups")
      return Response.json(groups.map((entry) => ({ sandboxGroup: groupPayload(entry), cursor: entry.id })));
    if ((match = /^\/sandbox-groups\/([^/]+)\/builds$/.exec(path)) && request.method === "POST") {
      const groupId = match[1]!;
      if (!groups.some((entry) => entry.id === groupId)) return missing();
      const body = (await request.json()) as { name: string; sourceImage: string };
      const imageId = fake.startImport(body.sourceImage, body.name).id;
      imageGroups.set(imageId, groupId);
      return Response.json(imageJson(imageId, groupId), { status: 201 });
    }
    if ((match = /^\/sandbox-groups\/([^/]+)\/builds$/.exec(path)) && request.method === "GET") {
      const groupId = match[1]!;
      if (!groups.some((entry) => entry.id === groupId)) return missing();
      return Response.json(
        [...fake.images.keys()]
          .filter(
            (id) => (imageGroups.get(id) ?? "sbg-test") === groupId && fake.images.get(id)!.name === query.get("name"),
          )
          .map((id) => ({ build: imageJson(id, groupId), cursor: id })),
      );
    }
    if ((match = /^\/sandbox-groups\/([^/]+)\/builds\/([^/]+)$/.exec(path))) {
      const [, groupId, buildId] = match;
      if (!groups.some((entry) => entry.id === groupId)) return missing();
      if (request.method === "DELETE") {
        const image = fake.images.get(buildId!);
        if (image) await fake.client.deleteImage(image.name, image.sourceDigest);
        return new Response(null, { status: 204 });
      }
      return fake.images.has(buildId!) ? Response.json(imageJson(buildId!, groupId)) : missing();
    }
    if ((match = /^\/sandbox-groups\/([^/]+)\/snapshots$/.exec(path)) && request.method === "GET") {
      const groupId = match[1]!;
      if (!groups.some((entry) => entry.id === groupId)) return missing();
      return Response.json(
        [...fake.snapshots.values()]
          .filter((snapshot) => snapshot.sandboxGroupId === groupId)
          .sort(
            (a, b) => (fake.snapshotSource(b.id)?.requestedAtMs ?? 0) - (fake.snapshotSource(a.id)?.requestedAtMs ?? 0),
          )
          .map((snapshot) => ({ snapshot: snapshotJson(snapshot), cursor: snapshot.id })),
      );
    }
    if ((match = /^\/sandbox-groups\/([^/]+)\/snapshots\/([^/]+)$/.exec(path))) {
      const ref: RenderSnapshot = { id: match[2]!, sandboxGroupId: match[1]!, status: "available" };
      if (request.method === "DELETE") {
        await fake.client.deleteSnapshot(ref);
        return new Response(null, { status: 204 });
      }
      if (!fake.snapshots.has(ref.id)) return missing();
      return Response.json(snapshotJson(await fake.client.getSnapshot(ref)));
    }
    throw new Error(`Unexpected Render API request ${request.method} ${path}`);
  };
  const sandboxProxy = async (request: Request, sandboxId: string, url: URL): Promise<Response> => {
    if (url.pathname.startsWith("/runs/")) {
      const { command } = (await request.json()) as { command: string };
      proxyCommands.push(command);
      const result = await fake.runProxyCommand(sandboxId, command);
      const output = (stream: string, data: string) =>
        data ? [`event: output\ndata: ${JSON.stringify({ stream, data })}\n\n`] : [];
      return new Response(
        [
          ...output("stdout", result.stdout),
          ...output("stderr", result.stderr),
          `event: exit\ndata: ${JSON.stringify({ exit_code: result.exitCode })}\n\n`,
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const path = url.searchParams.get("path")!;
    if (request.method === "PUT") {
      const data = Buffer.from(await request.arrayBuffer());
      uploads.push({ sandboxId, path, data });
      if (request.headers.get("content-type") === "application/x-tar")
        await fake.client.writeTarBytes(sandboxId, path, data);
      else await fake.client.writeFileBytes(sandboxId, path, data);
      return new Response(null, { status: 204 });
    }
    const data = await fake.client.readFileBytes(sandboxId, path);
    return data ? new Response(data) : missing();
  };
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const intercepted = await intercept?.(request);
    if (intercepted) return intercepted;
    if (url.hostname === "api.render.com") return api(request, url.pathname.replace(/^\/v1/, ""), url.searchParams);
    const proxy = /^(.+)\.sandbox\.test$/.exec(url.hostname);
    if (proxy) return sandboxProxy(request, proxy[1]!, url);
    throw new Error(`Unexpected request ${request.method} ${request.url}`);
  });
  return {
    tokenRequests,
    proxyCommands,
    uploads,
    removeSandboxGroups: () => {
      groups = [];
    },
    sandboxGroups: () => groups.map((entry) => ({ ...entry })),
    sandboxGroupOf: (sandboxId: string) => sandboxGroups.get(sandboxId),
    groupCreates: () => groupCreates,
    createSandboxGroupDuringNextRequest: (name: string) => {
      groupCreatedElsewhere = { name, region: "oregon" };
    },
  };
}
