import { test } from "node:test";
import assert from "node:assert/strict";
import { createSandboxRouter, NoDefaultSandboxError, type SandboxBackendName } from "../src/sandbox/sandbox-routing.ts";
import type { SandboxResource, SandboxResources } from "../src/sandbox/sandbox-resources.ts";
import {
  CapabilityUnsupportedError,
  SandboxProvisionCleanupError,
  supportsScopeProfile,
} from "../src/sandbox/sandbox.ts";
import type {
  Sandbox,
  SandboxHandle,
  ExecResult,
  AgentComputerProfile,
  ProvisionOptions,
} from "../src/sandbox/sandbox.ts";
import type { ScopeId } from "../src/types.ts";
import { probedCommand } from "./support/probed-command.ts";
import { personalScope } from "../src/types.ts";

type Fake = Sandbox & { calls: string[]; provisioned: Array<{ owner: string; opts?: ProvisionOptions }> };

function fakeBackend(name: string): Fake {
  const calls: string[] = [];
  const provisioned: Fake["provisioned"] = [];
  const profile: AgentComputerProfile = { backend: name, writablePersistence: "resident_disk", processSessions: true };
  const s: Partial<Sandbox> & { calls: string[]; provisioned: Fake["provisioned"] } = {
    calls,
    provisioned,
    profile,
    async provision(owner: string, opts?: ProvisionOptions): Promise<SandboxHandle> {
      provisioned.push({ owner, ...(opts ? { opts } : {}) });
      calls.push(`provision:${owner}`);
      return { id: `${name}-box`, rootDir: `/${name}/workspace` };
    },
    async run(_h, command): Promise<ExecResult> {
      calls.push(`run:${probedCommand(command)}`);
      return { stdout: name, stderr: "", code: 0, timedOut: false };
    },
    async teardown() {
      calls.push("teardown");
    },
    async readFile() {
      return null;
    },
    async writeFile() {},
    async writeFileBytes() {},
    async readFileBytes() {
      return null;
    },
    async listDir() {
      return [];
    },
    async removeDir() {},
    async startProcess() {
      return { processId: "p" };
    },
    async readProcess() {
      return { chunks: "", cursor: 0, status: { state: "exited" as const, code: 0 } };
    },
    async writeStdin() {},
    async signalProcess() {},
    async listProcesses() {
      return [];
    },
  };
  return s as Fake;
}

const resource = (id: string, backend: SandboxBackendName, ownerScopeId = personalScope("a")): SandboxResource => ({
  id,
  backend,
  ownerScopeId: ownerScopeId as ScopeId,
  backingScopeId: `sandbox:${id}`,
  name: id,
  createdBy: "u",
  createdAt: "2026-10-01T00:00:00Z",
  legacy: false,
  state: "ready",
});

function stubResources(defaults: Record<string, SandboxResource | null>, extra: SandboxResource[] = []) {
  const byId = new Map<string, SandboxResource>();
  for (const r of [...Object.values(defaults), ...extra]) if (r) byId.set(r.id, r);
  const locks: Array<{ id: string; lock?: "shared" | "exclusive" }> = [];
  const restarts: SandboxResource[] = [];
  let held = 0;
  const stub = {
    locks,
    restarts,
    restartMachine: async (record: SandboxResource) => void restarts.push(record),
    isLocked: () => held > 0,
    resolve: async (scopeId: string) => defaults[scopeId] ?? null,
    defaultBackend: async () => "aws" as const,
    get: async (id: string) => {
      const r = byId.get(id);
      if (!r) throw new Error(`sandbox ${id} not found`);
      return r;
    },
    use: async <T>({ id }: { id: string }, action: () => Promise<T>, lock?: "shared" | "exclusive") => {
      locks.push({ id, lock });
      held++;
      try {
        return await action();
      } finally {
        held--;
      }
    },
  };
  return stub as typeof stub & SandboxResources;
}

function build(defaults: Record<string, SandboxResource | null>, extra: SandboxResource[] = []) {
  const aws = fakeBackend("aws");
  const sprites = fakeBackend("sprites");
  const resources = stubResources(defaults, extra);
  const errors: Array<{ code: string; message: string; scopeLabel?: string }> = [];
  const router = createSandboxRouter({
    backends: { aws, sprites },
    defaultBackend: "aws",
    resources,
    onError: (e) => errors.push(e),
  });
  return { router, aws, sprites, resources, errors };
}

test("provision uses the scope's default resource: backend, backing scope, lock, and handle tags", async () => {
  const r = resource("r1", "sprites");
  const { router, aws, sprites, resources } = build({ [personalScope("a")]: r });
  const h = await router.provision(personalScope("a"));
  assert.equal(h.backend, "sprites");
  assert.equal(h.resourceId, "r1");
  assert.equal(h.scopeId, personalScope("a"));
  assert.equal(sprites.provisioned[0]!.owner, "sandbox:r1", "owner remapped to the backing scope");
  assert.deepEqual(resources.locks, [{ id: "r1", lock: undefined }]);
  assert.deepEqual(aws.calls, []);
});

test("a background job started for a run carries the run's tag beside its own env", async () => {
  const { router, sprites } = build({ [personalScope("a")]: resource("r1", "sprites") });
  const envs: Array<Record<string, string> | undefined> = [];
  sprites.startProcess = async (_h, _c, o) => {
    envs.push(o?.env);
    return { processId: "p" };
  };
  const h = { ...(await router.provision(personalScope("a"))), runId: "run-1" };
  await router.startProcess!(h, "sleep 9", { env: { A: "1" } });
  await router.startRegisteredProcess!(h, "sleep 9", async () => {});
  assert.deepEqual(envs, [{ A: "1", QM_RUN_ID: "run-1" }, { QM_RUN_ID: "run-1" }]);
});

test("a backend error that echoes the command never carries the handle's env values", async () => {
  const { router, sprites } = build({ [personalScope("a")]: resource("r1", "sprites") });
  const echo = async (h: SandboxHandle) => {
    throw new Error("exec failed", { cause: new Error(`cannot start 'export TOKEN=${h.env!.TOKEN}': too long`) });
  };
  Object.assign(sprites, { run: echo, startProcess: echo, teardown: echo });
  const h = { ...(await router.provision(personalScope("a"))), env: { TOKEN: "fake-token-0123456789" } };
  const { resourceId: _, ...untracked } = h;
  const { run, startProcess, teardown } = router;
  for (const start of [run(h, "x"), startProcess!(h, "x"), run(untracked, "x"), teardown(untracked)])
    await assert.rejects(start, (e: Error) => {
      assert.equal(e.message, "exec failed <- Error: cannot start 'export TOKEN=<redacted:TOKEN>': too long");
      return !`${e.stack} ${e.cause}`.includes("fake-token");
    });
});

test("an explicit sandboxId wins over the scope default", async () => {
  const def = resource("def", "aws");
  const pick = resource("pick", "sprites");
  const { router, aws } = build({ [personalScope("a")]: def }, [pick]);
  const h = await router.provision(personalScope("a"), { sandboxId: "pick" });
  assert.equal(h.backend, "sprites");
  assert.equal(h.resourceId, "pick");
  assert.deepEqual(aws.calls, []);
});

test("no default resource refuses provision with NoDefaultSandboxError and touches no backend", async () => {
  const { router, aws, sprites } = build({});
  await assert.rejects(router.provision(personalScope("none")), NoDefaultSandboxError);
  assert.deepEqual([...aws.calls, ...sprites.calls], []);
});

test("an inventory read failure propagates instead of falling back to the default backend", async () => {
  const { router, aws, resources } = build({});
  resources.resolve = async () => {
    throw new Error("db down");
  };
  await assert.rejects(router.provision(personalScope("x")), /db down/);
  assert.deepEqual(aws.calls, []);
});

test("a resource on an unconstructed backend refuses to substitute", async () => {
  const { router, aws } = build({ [personalScope("x")]: resource("x", "local") });
  await assert.rejects(router.provision(personalScope("x")), /unavailable: local/);
  assert.deepEqual(aws.calls, []);
});

test("scratch picks the default resource's backend but stays isolated from the persistent box", async () => {
  const { router, sprites, resources } = build({ [personalScope("a")]: resource("r1", "sprites") });
  const scratch = { scratch: { key: "turn" } } as ProvisionOptions;
  const h = await router.provision(personalScope("a"), scratch);
  assert.equal(h.backend, "sprites");
  assert.equal(h.scopeId, personalScope("a"));
  assert.equal(h.resourceId, undefined, "scratch must not claim the persistent resource");
  assert.deepEqual(resources.locks, [], "scratch must not take the resource lock");
  assert.equal(sprites.provisioned[0]!.owner, personalScope("a"), "scratch keeps its original owner");
  assert.equal(sprites.provisioned[0]!.opts, scratch);
});

test("scratch honours an explicit sandboxId for backend choice only", async () => {
  const { router, aws, sprites, resources } = build({ [personalScope("a")]: resource("def", "aws") }, [
    resource("pick", "sprites"),
  ]);
  const h = await router.provision(personalScope("a"), { scratch: { key: "t" }, sandboxId: "pick" });
  assert.equal(h.backend, "sprites");
  assert.equal(h.resourceId, undefined);
  assert.deepEqual(resources.locks, []);
  assert.equal(sprites.provisioned[0]!.owner, personalScope("a"));
  assert.deepEqual(aws.calls, []);
});

test("scratch with no selected computer uses the installation provider without creating a default", async () => {
  const { router, aws, sprites, resources } = build({});
  const handle = await router.provision(personalScope("none"), { scratch: { key: "t" } });
  assert.equal(handle.backend, "aws");
  assert.equal(handle.resourceId, undefined);
  assert.equal(aws.provisioned.length, 1);
  assert.deepEqual(sprites.calls, []);
  assert.deepEqual(resources.locks, []);
  assert.equal(await resources.resolve(personalScope("none")), null);
});

test("failed scratch initialization keeps its selected backend for cleanup", async () => {
  const { router, sprites } = build({ [personalScope("p")]: resource("p", "sprites") });
  sprites.provision = async () => {
    throw new SandboxProvisionCleanupError(
      { id: "partial", rootDir: "/workspace", scratch: true },
      new Error("cleanup"),
      new Error("provision"),
    );
  };
  let pending: SandboxHandle | undefined;
  await assert.rejects(router.provision(personalScope("p"), { scratch: { key: "turn" } }), (e: Error) => {
    assert.ok(e instanceof SandboxProvisionCleanupError);
    pending = e.handle;
    assert.equal(pending.backend, "sprites");
    return true;
  });
  await router.teardown(pending!, { destroy: true });
  assert.deepEqual(sprites.calls, ["teardown"]);
});

test("a handle's later calls follow its backend under the resource lock", async () => {
  const { router, aws, sprites, resources } = build({ [personalScope("m")]: resource("m", "sprites") });
  const h = await router.provision(personalScope("m"));
  resources.locks.length = 0;
  assert.equal((await router.run(h, "whoami")).stdout, "sprites");
  await router.teardown(h);
  assert.ok(sprites.calls.includes("run:whoami") && sprites.calls.includes("teardown"));
  assert.ok(!aws.calls.some((c) => c.startsWith("run")));
  assert.deepEqual(
    resources.locks.map((l) => l.id),
    ["m", "m"],
  );
});

test("profileFor reports the resolved resource's provider, explicit id first", async () => {
  const { router } = build({ [personalScope("m")]: resource("m", "sprites") }, [resource("x", "aws")]);
  assert.ok(supportsScopeProfile(router));
  if (!supportsScopeProfile(router)) return;
  assert.equal((await router.profileFor(personalScope("m"))).backend, "sprites");
  assert.equal((await router.profileFor(personalScope("m"), "x")).backend, "aws");
});

test("profileFor with no default resource advertises the default backend for bootstrap", async () => {
  const { router } = build({});
  if (!supportsScopeProfile(router)) return assert.fail("router must expose profileFor");
  assert.equal((await router.profileFor(personalScope("none"))).backend, "aws");
});

test("fleet sweeps are absent when no backend implements them", async () => {
  const { router } = build({});
  assert.equal(router.reapDeepIdle, undefined);
  assert.equal(router.computerStatus, undefined);
  assert.equal(router.restartComputer, undefined);
});

test("reapDeepIdle is exposed when a backend implements it, and sums across backends", async () => {
  const aws = fakeBackend("aws");
  (aws as unknown as { reapDeepIdle: unknown }).reapDeepIdle = async () => ({ reaped: 3 });
  const router = createSandboxRouter({
    backends: { aws, sprites: fakeBackend("sprites") },
    defaultBackend: "aws",
    resources: stubResources({}),
  });
  assert.deepEqual(await router.reapDeepIdle!(1000), { reaped: 3 });
});

function capabilitySplit(onError?: (e: { code: string; message: string; scopeLabel?: string }) => void) {
  const aws = fakeBackend("aws");
  (aws as unknown as { exportFiles: unknown }).exportFiles = async () => [];
  const sprites = fakeBackend("sprites");
  delete (sprites as Partial<Sandbox>).exportFiles;
  const router = createSandboxRouter({
    backends: { aws, sprites },
    defaultBackend: "aws",
    resources: stubResources({
      [personalScope("f")]: resource("f", "aws"),
      [personalScope("s")]: resource("s", "sprites", personalScope("s")),
    }),
    ...(onError ? { onError } : {}),
  });
  return router;
}

test("a capability held by SOME backends stays exposed and dispatches per handle", async () => {
  const router = capabilitySplit();
  assert.equal(typeof router.exportFiles, "function");
  assert.deepEqual(await router.exportFiles!(await router.provision(personalScope("f"))), []);
  const onSprites = await router.provision(personalScope("s"));
  await assert.rejects(
    async () => router.exportFiles!(onSprites),
    (e: unknown) =>
      e instanceof CapabilityUnsupportedError && /does not support exportFiles/.test((e as Error).message),
  );
});

test("a capability refusal reaches the operator error stream, scope-labelled and de-duped", async () => {
  const errors: Array<{ code: string; message: string; scopeLabel?: string }> = [];
  const router = capabilitySplit((e) => errors.push(e));
  const handle = await router.provision(personalScope("s"));
  for (let i = 0; i < 3; i++) await assert.rejects(async () => router.exportFiles!(handle));
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.code, "capability_unsupported");
  assert.equal(errors[0]!.scopeLabel, personalScope("s"));
  assert.match(errors[0]!.message, /sprites.*exportFiles/);
});

test("a throwing error sink cannot replace the typed refusal callers catch", async () => {
  const router = capabilitySplit(() => {
    throw new Error("error store is down");
  });
  const handle = await router.provision(personalScope("s"));
  await assert.rejects(
    async () => router.exportFiles!(handle),
    (e: unknown) => e instanceof CapabilityUnsupportedError,
  );
});

function computerBackends() {
  const aws = fakeBackend("aws");
  const sprites = fakeBackend("sprites");
  (sprites as unknown as { computerStatus: unknown }).computerStatus = async (scopeId: string) => {
    sprites.calls.push(`computerStatus:${scopeId}`);
    return { machine: "started", guestResponsive: true };
  };
  (sprites as unknown as { restartComputer: unknown }).restartComputer = async (scopeId: string) => {
    sprites.calls.push(`restartComputer:${scopeId}`);
  };
  return { aws, sprites };
}

test("parking backends lock the computer exclusively only to park it, not to keep it warm", async () => {
  const { router, sprites, resources } = build({ [personalScope("a")]: resource("r1", "sprites") });
  sprites.profile.parksOnTeardown = true;
  const h = await router.provision(personalScope("a"));
  await router.teardown(h, { keepWarm: true });
  await router.teardown(h);
  assert.deepEqual(resources.locks.slice(1), [
    { id: "r1", lock: undefined },
    { id: "r1", lock: "exclusive" },
  ]);
});

test("computer status targets the resource's backing scope, and restart hands its record to the inventory", async () => {
  const { aws, sprites } = computerBackends();
  const resources = stubResources({ [personalScope("s")]: resource("s", "sprites") });
  const router = createSandboxRouter({ backends: { aws, sprites }, defaultBackend: "aws", resources });
  assert.deepEqual(await router.computerStatus!(personalScope("s")), { machine: "started", guestResponsive: true });
  await router.restartComputer!(personalScope("s"));
  assert.deepEqual(sprites.calls, ["computerStatus:sandbox:s"]);
  assert.deepEqual(resources.locks, [{ id: "s", lock: undefined }]);
  assert.deepEqual(resources.restarts, [await resources.get("s")]);
});

test("computer status/restart with no default resource refuse with NoDefaultSandboxError", async () => {
  const { aws, sprites } = computerBackends();
  const router = createSandboxRouter({
    backends: { aws, sprites },
    defaultBackend: "aws",
    resources: stubResources({}),
  });
  await assert.rejects(async () => router.computerStatus!(personalScope("none")), NoDefaultSandboxError);
  await assert.rejects(async () => router.restartComputer!(personalScope("none")), NoDefaultSandboxError);
  assert.deepEqual(sprites.calls, []);
});

test("computer status/restart on a backend without them is a typed refusal", async () => {
  const { aws, sprites } = computerBackends();
  const router = createSandboxRouter({
    backends: { aws, sprites },
    defaultBackend: "sprites",
    resources: stubResources({ [personalScope("a")]: resource("a", "aws") }),
  });
  await assert.rejects(async () => router.computerStatus!(personalScope("a")), CapabilityUnsupportedError);
  await assert.rejects(async () => router.restartComputer!(personalScope("a")), CapabilityUnsupportedError);
});
