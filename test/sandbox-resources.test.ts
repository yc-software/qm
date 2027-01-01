import { spawnSync } from "node:child_process";
import { defaultSandboxLoadLine, sandboxLoadLine } from "../src/core/orchestrator/prompt-blocks.ts";
import type { LoadSample } from "../src/sandbox/load-probe.ts";
import { createBackgroundBroker } from "../src/connectors/background-exec-broker.ts";
import { supportsProcessSessions } from "../src/sandbox/sandbox.ts";
import { createTurnSandboxes, type TurnSandboxContext } from "../src/core/orchestrator/sandboxes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSandboxResources,
  capabilityComputerRefusal,
  createTurnSandboxAccess,
  preferredBackend,
  type SandboxResource,
  type SandboxResources,
  type SandboxDefault,
} from "../src/sandbox/sandbox-resources.ts";
import { createSandboxRouter, type SandboxBackendName } from "../src/sandbox/sandbox-routing.ts";
import {
  upgradeLegacySandboxes,
  legacySandboxBackendForScope,
  legacySandboxId,
  type LegacyRoute,
  type SandboxResourceUpgradeMarker,
} from "../src/sandbox/sandbox-resource-upgrade.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { createPostgresProcessRegistry } from "../src/processes/process-registry.ts";
import { testAdvisoryLock, testCountedAdvisoryLock, testDatabaseUrl, testMap } from "./support/test-database.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { probedCommand } from "./support/probed-command.ts";
import { startedBy } from "./support/live-run.ts";
import { sleep } from "../src/util/async.ts";
import { randomUUID } from "node:crypto";
import { withTenant } from "../src/tenants/context.ts";

async function jobComputers(resources: SandboxResources): Promise<SandboxResource[]> {
  const found: SandboxResource[] = [];
  await resources.eachJobComputer(async (computer) => void found.push(computer));
  return found;
}

function turnSandboxes(sandbox: Sandbox, sandboxResources: SandboxResources, overrides: object = {}) {
  return createTurnSandboxes({
    deps: { sandbox, sandboxResources },
    input: { origin: { kind: "user" } },
    actor: { id: "alice", type: "internal" },
    session: { id: "s" },
    resolution: { writableScopeId: "personal:alice", readOnlyScopeIds: [] },
    scopeId: "personal:alice",
    memoryScopeId: "personal:alice",
    transferId: "t",
    turnSessionKey: "s",
    connectorEnv: {},
    visibleSkills: [],
    visibleSkillsForTurn: async () => [],
    perf: { credsMs: 0 },
    ...overrides,
  } as unknown as TurnSandboxContext);
}

function fixture(configure?: (backend: Sandbox) => void, legacyScopes = ["personal:alice"]) {
  const records = testMap<SandboxResource>();
  const defaults = testMap<SandboxDefault>();
  const routes = testMap<LegacyRoute>();
  const marker = testMap<SandboxResourceUpgradeMarker>();
  const disks = new Map<string, Map<string, string>>();
  const provisioned: string[] = [];
  const backend: Sandbox = {
    profile: { backend: "local", writablePersistence: "resident_disk", processSessions: false },
    async provision(id) {
      provisioned.push(id);
      if (!disks.has(id)) disks.set(id, new Map());
      return { id, rootDir: "/workspace" };
    },
    async run(handle) {
      return { stdout: handle.id, stderr: "", code: 0, timedOut: false };
    },
    async readFile(handle, path) {
      return disks.get(handle.id)?.get(path) ?? null;
    },
    async writeFile(handle, path, data) {
      disks.get(handle.id)!.set(path, data);
    },
    async readFileBytes() {
      return null;
    },
    async writeFileBytes() {},
    async listDir() {
      return [];
    },
    async removeDir() {},
    async teardown() {},
    async destroyScope(id) {
      disks.delete(id);
    },
    async computerStatus(scopeId) {
      return { machine: scopeId, guestResponsive: true };
    },
    async restartComputer(scopeId) {
      provisioned.push(`restart:${scopeId}`);
    },
  };
  configure?.(backend);
  const lock = testAdvisoryLock();
  const upgrade =
    (overrides: Partial<Parameters<typeof upgradeLegacySandboxes>[0]> = {}) =>
    () =>
      upgradeLegacySandboxes({
        availableBackends: ["local"],
        records,
        defaults,
        marker,
        lock,
        routes: () => routes.entries(),
        legacyScopes: async () => legacyScopes,
        legacyBackend: () => "local",
        ...overrides,
      });
  const options = {
    upgrade: upgrade(),
    records,
    loads: testMap<LoadSample>(),
    defaults,
    backends: { local: backend },
    defaultBackend: "local",
    lock,
    canUseScope: async (actor: string, scope: string) =>
      actor === "admin" || scope === `personal:${actor}` || (actor === "alice" && scope === "channel:team"),
  } satisfies Parameters<typeof createSandboxResources>[0];
  const resources = createSandboxResources(options);
  const router = createSandboxRouter({ backends: { local: backend }, defaultBackend: "local", resources });
  const renamed = (name: SandboxBackendName, sandbox = backend) => {
    const backends = { [name]: sandbox };
    const resources = createSandboxResources({ ...options, backends, defaultBackend: name });
    return { resources, router: createSandboxRouter({ backends, defaultBackend: name, resources }) };
  };
  return { records, defaults, routes, resources, router, provisioned, backend, options, marker, upgrade, renamed };
}

test("blank sandbox identities coexist and default changes never copy files or redirect existing handles", async () => {
  const { resources, router } = fixture();
  const old = await router.provision("personal:alice");
  await router.writeFile(old, "secret", "old disk");
  const first = await resources.create("alice", "personal:alice", "local", "build");
  const second = await resources.create("alice", "personal:alice", "local", "analysis");
  const a = await router.provision("personal:alice", { sandboxId: first.id });
  const b = await router.provision("personal:alice", { sandboxId: second.id });
  assert.notEqual(a.id, b.id);
  assert.equal(await router.readFile(a, "secret"), null);
  await router.writeFile(a, "output", "A");
  await resources.setDefault("alice", "personal:alice", first.id);
  assert.equal((await router.provision("personal:alice")).id, a.id);
  await resources.setDefault("alice", "personal:alice", second.id);
  assert.equal((await router.provision("personal:alice")).id, b.id);
  assert.equal((await router.run(a, "pwd")).stdout, a.id);
  assert.equal(await router.readFile(a, "output"), "A");
  assert.equal(await router.readFile(b, "output"), null);
  assert.equal(await router.readFile(old, "secret"), "old disk");
  assert.equal(a.scopeId, "personal:alice");
  assert.equal(a.resourceId, first.id);
});

test("a computer keeps the thread it was made from for QM's own posts, out of the agent's list", async () => {
  const { resources, records } = fixture();
  const origin = { type: "slack", target: "C1:1.1" };
  const none = undefined;
  const made = await resources.create(
    "alice",
    "personal:alice",
    "local",
    "feature",
    none,
    none,
    none,
    none,
    none,
    none,
    origin,
  );
  assert.deepEqual((await records.get(made.id))?.origin, origin);
  const listed = (await resources.list("alice", "personal:alice")).sandboxes.find((s) => s.id === made.id);
  assert.equal(listed?.origin, undefined);
});

test("a closed backend takes no new computers, and its existing ones keep working", async () => {
  const { options, resources, backend } = fixture();
  const kept = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", kept.id);
  const closed = createSandboxResources({
    ...options,
    backends: { local: backend, aws: backend },
    defaultBackend: "aws",
    closedBackends: ["local"],
  });
  await assert.rejects(closed.create("alice", "personal:alice", "local"), /takes no new computers/);
  assert.equal((await closed.status("alice", kept.id)).guestResponsive, true);
  assert.equal(await preferredBackend(closed, "personal:alice"), "aws");
});

test("a tenant sharing the deployment cannot create a computer on a provider that cannot keep tenants apart", async () => {
  const { options, backend, provisioned } = fixture();
  const resources = createSandboxResources({
    ...options,
    upgrade: undefined,
    backends: { local: backend, e2b: backend },
  });
  await withTenant(randomUUID(), async () => {
    assert.equal(resources.profiles().length, 1);
    await assert.rejects(resources.create("alice", "personal:alice", "e2b"), /does not keep tenants apart/);
  });
  assert.deepEqual(provisioned, []);
});

test("provisioning a running computer does not wait behind a long-running command on it", async () => {
  const { resources, router } = fixture();
  const handle = await router.provision("personal:alice");
  const command = Promise.withResolvers<void>();
  const running = resources.use({ id: handle.resourceId!, backend: "local" }, () => command.promise);

  assert.equal((await router.provision("personal:alice")).id, handle.id);
  command.resolve();
  await running;
});

test("a command on a computer reads its inventory record once", async () => {
  const { records, router } = fixture();
  const handle = await router.provision("personal:alice");
  let reads = 0;
  const get = records.get.bind(records);
  records.get = async (id) => {
    reads++;
    return get(id);
  };
  assert.equal((await router.run(handle, "pwd")).stdout, handle.id);
  assert.equal(reads, 1);
});

test("explicit sandbox profiles follow selected storage rather than the parent's default provider", async () => {
  const { backend, options } = fixture();
  const modal: Sandbox = { ...backend, profile: { ...backend.profile, backend: "modal" } };
  const backends = { local: backend, modal };
  const resources = createSandboxResources({ ...options, backends });
  const router = createSandboxRouter({ backends, defaultBackend: "local", resources });
  const worker = await resources.create("alice", "personal:alice", "modal", "Worker");
  assert.equal((await router.profileFor!("personal:alice")).backend, "local");
  assert.equal((await router.profileFor!("personal:alice", worker.id)).backend, "modal");
  await assert.rejects(router.profileFor!("personal:alice", ""), /sandbox not found/);
  await assert.rejects(router.provision("personal:alice", { sandboxId: "" }), /sandbox not found/);
  assert.equal((await router.profileFor!("personal:alice")).backend, "local");
});

test("unset defaults remain unset durably while explicit execution remains usable", async () => {
  const { resources, router, defaults } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", null);
  assert.equal((await defaults.get("personal:alice"))?.sandboxId, null);
  await assert.rejects(
    router.provision("personal:alice"),
    /get one as the sandbox tool describes, then retry before reporting blocked/,
  );
  const explicit = await router.provision("personal:alice", { sandboxId: record.id });
  assert.equal(explicit.resourceId, record.id);
  const listed = await resources.list("alice", "personal:alice");
  assert.equal(listed.defaultSandboxId, null);
  assert.equal(listed.defaultMode, "none");
  assert.equal(await resources.resolve("personal:new"), null);
});

test("legacy adoption is deterministic and reconnects the existing backing identity", async () => {
  const { resources, router, records, backend } = fixture();
  const old = await backend.provision("personal:alice");
  await backend.writeFile(old, "file", "keep");
  const lists = await Promise.all(Array.from({ length: 8 }, () => resources.list("alice", "personal:alice")));
  const id = lists[0]!.defaultSandboxId!;
  assert.equal(id, legacySandboxId("personal:alice", "local"));
  assert.ok(lists.every((list) => list.defaultSandboxId === id));
  assert.equal((await records.all()).length, 1);
  assert.equal((await records.get(id))?.backingScopeId, "personal:alice");
  const adopted = await router.provision("personal:alice");
  assert.equal(adopted.resourceId, id);
  assert.equal(await router.readFile(adopted, "file"), "keep");
});

test("scope ACL protects inventory and target access and prevents cross-scope default credential relocation", async () => {
  const { resources } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await assert.rejects(resources.access("bob", record.id), /permission/);
  await assert.rejects(resources.list("bob", "personal:alice"), /permission/);
  await assert.rejects(resources.create("bob", "personal:alice", "local"), /permission/);
  await assert.rejects(resources.setDefault("bob", "personal:alice", record.id), /permission/);
  await assert.rejects(resources.setDefault("admin", "personal:bob", record.id), /belong to this scope/);
  assert.equal((await resources.access("admin", record.id)).id, record.id);
});

test("status and restart resolve the selected backing machine rather than legacy scope", async () => {
  const { resources, router, provisioned } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", record.id);
  assert.equal((await router.computerStatus!("personal:alice")).machine, record.backingScopeId);
  await router.restartComputer!("personal:alice");
  assert.deepEqual(provisioned, [record.backingScopeId, `restart:${record.backingScopeId}`]);
});

test("a person's use of a computer outlasts a failed first boot and a retry it races", async () => {
  const booting = Promise.withResolvers<void>();
  const boot = Promise.withResolvers<void>();
  const { options, records } = fixture((backend) => {
    const provision = backend.provision.bind(backend);
    backend.provision = async (id, opts) => {
      if (id === "sandbox-c1") {
        booting.resolve();
        await boot.promise;
      }
      return provision(id, opts);
    };
  }, []);
  let markOnRead = "";
  const resources = createSandboxResources({
    ...options,
    records: {
      ...records,
      async get(id) {
        const found = await records.get(id);
        if (id === markOnRead) await records.update(id, (current) => ({ ...current, personUsed: true }));
        return found;
      },
    },
  });
  const creating = resources.create("alice", "channel:team", "local", "computer", "c1");
  await booting.promise;
  await resources.notePersonUse("c1");
  boot.reject(new Error("boot failed"));
  await assert.rejects(creating, /boot failed/);
  const failed = (await records.get("c1"))!;
  assert.equal(failed.personUsed, true);
  await records.put("c2", { ...failed, id: "c2", backingScopeId: "sandbox-c2", personUsed: undefined });
  markOnRead = "c2";
  assert.equal((await resources.create("alice", "channel:team", "local", "computer", "c2")).personUsed, true);
});

const sizedBackend = (sizes: Array<number | undefined>) => (backend: Sandbox) => {
  backend.profile.sizesMemory = true;
  const provision = backend.provision.bind(backend);
  backend.provision = async (id, opts) => {
    sizes.push(opts?.memoryGb);
    return provision(id, opts);
  };
  backend.restartComputer = async (_scopeId, memoryGb) => {
    sizes.push(memoryGb);
  };
};

test("a computer's memory size is stored and reaches every later provision and restart", async () => {
  const sizes: Array<number | undefined> = [];
  const { resources, router } = fixture(sizedBackend(sizes));
  const computer = await resources.create("alice", "personal:alice", "local", "big", undefined, undefined, {
    memoryGb: 6,
  });
  await resources.setDefault("alice", "personal:alice", computer.id);
  await router.provision("personal:alice");
  await router.restartComputer!("personal:alice");
  await resources.restart("alice", computer.id, 8);
  await router.provision("personal:alice");
  await resources.restart("alice", computer.id);
  assert.deepEqual(sizes, [6, 6, 6, 8, 8, 8]);
});

test("a resize the backend refuses keeps the computer's old size", async () => {
  const sizes: Array<number | undefined> = [];
  const { resources, router } = fixture((backend) => {
    sizedBackend(sizes)(backend);
    backend.restartComputer = async (_scopeId, memoryGb) => {
      sizes.push(memoryGb);
      throw new Error("memory must not exceed 1Ti");
    };
  });
  const computer = await resources.create("alice", "personal:alice", "local", "big", undefined, undefined, {
    memoryGb: 6,
  });
  await resources.setDefault("alice", "personal:alice", computer.id);
  await assert.rejects(resources.restart("alice", computer.id, 2000), /must not exceed 1Ti/);
  await router.provision("personal:alice");
  assert.deepEqual(sizes, [6, 2000, 6]);
});

test("a named image is stored on the computer, resolved for its provider, and refused where it is not set up", async () => {
  const { options, backend } = fixture();
  const sprites = { ...backend, profile: { ...backend.profile, backend: "sprites" } };
  const resources = createSandboxResources({
    ...options,
    images: { toolchain: { local: "registry/toolchain:1", e2b: "toolchain" }, gpu: { e2b: "gpu" } },
    backends: { local: backend, sprites },
  });
  const create = (backendName: string, image: string) =>
    resources.create("alice", "personal:alice", backendName, "dev", undefined, undefined, { image });
  const computer = await create("local", "toolchain");
  assert.equal(computer.image, "toolchain");
  assert.equal(await resources.imageFor(computer.backingScopeId), "registry/toolchain:1");
  assert.equal(await resources.imageFor("sandbox-unknown"), undefined);
  const imported = { ...computer, id: "legacy-1", backingScopeId: "personal:bob", legacy: true };
  await options.records.put(imported.id, imported);
  assert.equal(await resources.imageFor(imported.backingScopeId, imported.id), "registry/toolchain:1");
  assert.deepEqual(
    (await resources.list("alice", "personal:alice")).providers.map((p) => [p.name, p.images]),
    [
      ["local", ["toolchain"]],
      ["sprites", undefined],
    ],
  );
  await assert.rejects(
    create("sprites", "toolchain"),
    /^Error: image toolchain is not set up for sprites; it is available on local$/,
  );
  await assert.rejects(create("local", "gpu"), /^Error: image gpu is not set up for local$/);
  await assert.rejects(create("local", "nope"), /^Error: unknown image nope; configured images: toolchain, gpu$/);
});

test("restart moves a computer between images once its machine stopped, and refuses what it cannot boot", async () => {
  let failure: Error | undefined;
  let restarts = 0;
  const { options, backend, records } = fixture((sandbox) => {
    sandbox.restartComputer = async () => {
      restarts++;
      if (failure) throw failure;
    };
  });
  const sprites = { ...backend, profile: { ...backend.profile } };
  backend.profile.changesImageOnRestart = true;
  const images = { large: { local: "registry/large:1" }, gpu: { e2b: "gpu" } };
  const locked: string[] = [];
  const lock: typeof options.lock = {
    ...options.lock,
    withLock: (key, action, ...rest) => (locked.push(key), options.lock.withLock(key, action, ...rest)),
  };
  const resources = createSandboxResources({ ...options, lock, images, backends: { local: backend, sprites } });
  const { id } = await resources.create("alice", "personal:alice", "local");
  const other = await resources.create("alice", "personal:alice", "sprites");
  const restart = (image?: string | null, target = id) => resources.restart("alice", target, undefined, image);
  const isOn = async (image?: string) => assert.equal((await records.get(id))?.image, image);
  await assert.rejects(restart("nope"), /unknown image nope/);
  await assert.rejects(restart("gpu"), /not set up for local; restart with image null/);
  await assert.rejects(restart(null, other.id), /cannot change the image on sprites/);
  assert.equal(restarts, 0);
  locked.length = 0;
  failure = new Error("home not saved");
  await assert.rejects(restart("large"), failure);
  assert.deepEqual(locked, [`sandbox-resource:${id}`]);
  await isOn();
  failure = undefined;
  await restart("large");
  await restart();
  await isOn("large");
  await restart(null);
  await isOn();
});

test("a restart may change the image: a missing one is refused before anything stops; elsewhere the backend decides", async () => {
  let stopped = 0;
  const { backend, records, resources, router } = fixture((sandbox) => {
    sandbox.restartComputer = async () => void stopped++;
  });
  const { id } = (await resources.resolve("personal:alice"))!;
  await records.update(id, (current) => ({ ...current, image: "large" }));
  await router.restartComputer!("personal:alice");
  backend.profile.changesImageOnRestart = true;
  await assert.rejects(async () => router.restartComputer!("personal:alice"), /unknown image large/);
  assert.equal(stopped, 1);
});

test("every run reopens a computer once it was restarted, even by a restart that failed", async () => {
  const { backend, provisioned, resources, router } = fixture();
  const { id } = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", id);
  const runs = [turnSandboxes(router, resources), turnSandboxes(router, resources)];
  const opened = async () => {
    provisioned.length = 0;
    await Promise.all(runs.flatMap((run) => [run.provision(), run.provision(), run.provisionResource(id)]));
    return provisioned.length;
  };
  assert.deepEqual([await opened(), await opened()], [4, 0]);
  backend.restartComputer = async () => {
    await runs[0]!.provision();
    throw new Error("stuck");
  };
  await assert.rejects(resources.restart("alice", id), /stuck/);
  assert.deepEqual([await opened(), await opened()], [4, 0]);
});

test("a memory size is refused on a backend that takes none", async () => {
  const { resources, records } = fixture();
  await assert.rejects(
    resources.create("alice", "personal:alice", "local", "big", undefined, undefined, { memoryGb: 4 }),
    /local computers take no memory size/,
  );
  assert.equal(
    (await records.all()).some((record) => record.name === "big"),
    false,
  );
  const computer = await resources.create("alice", "personal:alice", "local");
  await assert.rejects(resources.restart("alice", computer.id, 4), /local computers take no memory size/);
  assert.equal((await records.get(computer.id))?.memoryGb, undefined);
});

test("listing an untouched scope never invents a legacy machine", async () => {
  const { resources, provisioned } = fixture(undefined, []);
  assert.deepEqual(await resources.list("alice", "personal:alice"), {
    sandboxes: [],
    defaultSandboxId: null,
    defaultMode: "none",
    providers: [{ name: "local", actions: ["create", "status", "restart", "retire"] }],
  });
  assert.deepEqual(provisioned, []);
  await assert.rejects(resources.create("alice", "personal:alice", "__proto__"), /unavailable/);
  await assert.rejects(resources.create("alice", "personal:alice", "toString"), /unavailable/);
});

test("turn default changes invalidate cached provisioning while explicit calls dedupe and cleanup each computer once", async () => {
  const { resources, router, backend } = fixture();
  const released: string[] = [];
  backend.teardown = async (handle) => {
    released.push(handle.id);
  };
  const a = await resources.create("alice", "personal:alice", "local");
  const b = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", a.id);
  const turn = turnSandboxes(router, resources, { connectorEnv: { AGENT_API_TOKEN: "scope-token" } });
  const old = await turn.provision();
  await resources.setDefault("alice", "personal:alice", b.id);
  turn.invalidateProvision();
  const next = await turn.provision();
  assert.notEqual(old.id, next.id);
  assert.equal((await router.run(old, "still old")).stdout, old.id);
  const [x, y] = await Promise.all([turn.provisionResource(a.id), turn.provisionResource(a.id)]);
  assert.equal(x, y);
  await turn.reclaimBox();
  assert.deepEqual(released.sort(), [a.backingScopeId, b.backingScopeId].sort());
});

test("retirement refuses the default, does not queue behind an in-flight command, and prevents future execution", async () => {
  const { resources, router, backend } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", record.id);
  await assert.rejects(resources.retire("alice", record.id), /default/);
  const handle = await router.provision("personal:alice");
  await resources.setDefault("alice", "personal:alice", null);
  let finish!: () => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  backend.run = async () => {
    started();
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { stdout: "done", stderr: "", code: 0, timedOut: false };
  };
  let destroyed = false;
  backend.destroyScope = async () => {
    destroyed = true;
  };
  const command = router.run(handle, "work");
  await running;
  try {
    await resources.retire("alice", record.id);
    assert.equal(destroyed, true);
  } finally {
    finish();
    await command;
  }
  await assert.rejects(router.run(handle, "no resurrection"), /retired/);
  await assert.rejects(resources.setDefault("alice", "personal:alice", record.id), /retired/);
});

test("every handle operation rejects a retired or moved computer before reaching a backend that could revive the machine", async () => {
  let backendCalls = 0;
  const hit = async (): Promise<never> => {
    backendCalls++;
    throw new Error("backend reached");
  };
  const { records, resources, router } = fixture((backend) => {
    backend.profile.processSessions = true;
    backend.startProcess = hit;
    backend.readProcess = hit;
    backend.writeStdin = hit;
    backend.signalProcess = hit;
    backend.listProcesses = async () => [];
    backend.exportFiles = hit;
    backend.stageIn = hit;
    backend.stageOut = hit;
    backend.importFiles = hit;
  });
  const record = await resources.create("alice", "personal:alice", "local");
  const handle = await router.provision("personal:alice", { sandboxId: record.id });
  const operations: Array<() => Promise<unknown>> = [
    () => router.run(handle, "work"),
    () => router.readFile(handle, "file"),
    () => router.readFileBytes(handle, "file"),
    () => router.writeFile(handle, "file", "data"),
    () => router.writeFileBytes(handle, "file", new Uint8Array()),
    () => router.listDir(handle, "."),
    () => router.removeDir(handle, "dir"),
    () => router.teardown(handle),
    () => router.startProcess!(handle, "work"),
    () => router.readProcess!(handle, "process"),
    () => router.writeStdin!(handle, "process", "input"),
    () => router.signalProcess!(handle, "process", "TERM"),
    () => router.listProcesses!(handle),
    () => router.exportFiles!(handle),
    () => router.stageIn!(handle, "file", "blob"),
    () => router.stageOut!(handle, "file"),
    () => router.importFiles!(handle, []),
  ];
  await records.update(record.id, (current) => ({ ...current, backend: "aws" }));
  for (const operation of operations) await assert.rejects(operation(), /moved from local to aws/);
  await records.update(record.id, (current) => ({ ...current, backend: "local" }));
  await resources.retire("alice", record.id);
  operations.push(
    () => resources.status("alice", record.id),
    () => resources.restart("alice", record.id),
  );
  for (const operation of operations) await assert.rejects(operation(), /retired/);
  assert.equal(backendCalls, 0);
});

for (const fail of [false, true])
  test(`retirement waits for outstanding creation ${fail ? "failure" : "success"} and remains terminal`, async () => {
    const { resources, records, backend } = fixture();
    const provision = backend.provision;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first = true;
    backend.provision = async (_owner, options) => {
      if (first) {
        first = false;
        entered();
        await gate;
        if (fail) throw new Error("create failed");
      }
      return provision("personal:alice", options);
    };
    const creating = resources.create("alice", "personal:alice", "local");
    const completed = creating.then(
      () => undefined,
      (error) => {
        assert.match(String(error), /create failed/);
      },
    );
    await started;
    const record = (await records.all())[0]!;
    let retired = false;
    const retiring = resources.retire("alice", record.id).then(() => {
      retired = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(retired, false);
    assert.equal((await records.get(record.id))?.state, "provisioning");
    release();
    await Promise.all([completed, retiring]);
    assert.equal((await records.get(record.id))?.state, "retired");
    await assert.rejects(
      resources.use(record, async () => {}),
      /retired/,
    );
  });

test("activation preserves routes, cold identities and explicit nulls without calling a provider", async () => {
  const { options, records, defaults, routes, marker, provisioned, upgrade } = fixture(undefined, []);
  await routes.put("personal:routed", { backend: "modal" });
  await defaults.put("personal:unset", { sandboxId: null });
  const managed: SandboxResource = {
    id: "managed",
    backend: "local",
    ownerScopeId: "personal:selected",
    backingScopeId: "sandbox-managed",
    name: "managed",
    createdBy: "selected",
    createdAt: "2026-01-01",
    legacy: false,
    state: "ready",
  };
  await records.put(managed.id, managed);
  await defaults.put(managed.ownerScopeId, { sandboxId: managed.id });
  const resources = createSandboxResources({
    ...options,
    upgrade: upgrade({
      availableBackends: ["local", "modal"],
      legacyScopes: async () => ["personal:old-session", "personal:unset"],
      legacySandboxes: async () => [
        { scopeId: "personal:routed", backend: "modal" },
        { scopeId: "personal:routed", backend: "e2b" },
        { scopeId: "sandbox-managed", backend: "local" },
      ],
    }),
  });
  const routed = await resources.resolve("personal:routed");
  assert.equal(routed?.backend, "modal");
  assert.equal(routed?.backingScopeId, "personal:routed");
  assert.equal(routed?.state, "unverified");
  assert.ok(await resources.resolve("personal:old-session"));
  assert.equal(await resources.resolve("personal:unset"), null);
  assert.equal((await resources.resolve(managed.ownerScopeId))?.id, "managed");
  assert.equal(await resources.resolve("personal:new-after-activation"), null);
  assert.ok(await marker.get("explicit-defaults"));
  const inventory = await resources.list("admin", "personal:routed");
  assert.ok(inventory.sandboxes.some((r) => r.backend === "e2b" && r.backingScopeId === "personal:routed"));
  assert.ok(!inventory.sandboxes.some((r) => r.legacy && r.backingScopeId === "sandbox-managed"));
  assert.deepEqual(inventory.sandboxes.find((r) => r.id === routed!.id)?.availableActions, []);
  assert.deepEqual(provisioned, []);
  assert.equal((await routes.get("personal:routed"))?.backend, "modal");
  await routes.put("personal:later", { backend: "local" });
  const restarted = createSandboxResources(options);
  assert.equal(await restarted.resolve("personal:later"), null);
  assert.equal((await restarted.resolve("personal:routed"))?.id, routed?.id);
});

test("activation retries partial durable writes without losing defaults or creating machines", async () => {
  const { options, defaults, marker, records, provisioned } = fixture(undefined, ["personal:first", "personal:second"]);
  const put = defaults.putIfAbsent;
  let fail = true;
  defaults.putIfAbsent = async (id, value) => {
    if (id === "personal:second" && fail) throw new Error("database interrupted");
    return put(id, value);
  };
  const resources = createSandboxResources(options);
  await assert.rejects(resources.resolve("personal:first"), /database interrupted/);
  assert.equal(await marker.get("explicit-defaults"), null);
  const first = await defaults.get("personal:first");
  await defaults.put("personal:first", { sandboxId: null });
  fail = false;
  await Promise.all([resources.resolve("personal:first"), resources.resolve("personal:second")]);
  assert.ok(first?.sandboxId);
  assert.equal(await resources.resolve("personal:first"), null);
  assert.equal((await records.all()).length, 2);
  assert.ok(await marker.get("explicit-defaults"));
  assert.deepEqual(provisioned, []);
});

test("boot activation freezes legacy scope adoption before a new session arrives", async () => {
  const known = ["personal:old"];
  const { options, defaults, provisioned } = fixture(undefined, known);
  const resources = createSandboxResources(options);
  await resources.initialize();
  known.push("personal:new-session");
  assert.equal(await resources.resolve("personal:new-session"), null);
  assert.equal(await defaults.get("personal:new-session"), null);
  assert.ok((await resources.resolve("personal:old"))?.id);
  assert.deepEqual(provisioned, []);
});

test("retirement deletes an inferred missing computer without provisioning, status or restore", async () => {
  const { resources, backend, provisioned } = fixture();
  await resources.initialize();
  const record = await resources.resolve("personal:alice");
  assert.equal(record?.state, "unverified");
  await resources.setDefault("alice", "personal:alice", null);
  const destroyed: string[] = [];
  backend.provision = async () => {
    throw new Error("must not restore");
  };
  backend.computerStatus = async () => {
    throw new Error("must not probe");
  };
  backend.destroyScope = async (scope) => {
    destroyed.push(scope);
  };
  await resources.retire("alice", record!.id);
  await resources.retire("alice", record!.id);
  assert.deepEqual(destroyed, ["personal:alice"]);
  assert.deepEqual(provisioned, []);
});

test("unsupported retirement is hidden and refuses before inventory mutation", async () => {
  const { resources, records } = fixture((backend) => {
    delete backend.destroyScope;
  });
  const record = await resources.create("alice", "personal:alice", "local");
  const before = await records.get(record.id);
  const list = await resources.list("alice", "personal:alice");
  assert.ok(!list.providers[0]!.actions.includes("retire"));
  assert.ok(!list.sandboxes.find((r) => r.id === record.id)!.availableActions!.includes("retire"));
  await assert.rejects(resources.retire("alice", record.id), /retirement unavailable/);
  assert.deepEqual(await records.get(record.id), before);
});

test("failed retirement stays unroutable and retries cleanup by backing scope after a core restart", async () => {
  const { resources, backend, records, options } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  backend.destroyScope = async () => {
    throw new Error("provider unavailable");
  };
  await assert.rejects(resources.retire("alice", record.id), /provider unavailable/);
  assert.equal((await records.get(record.id))?.cleanupPending, true);
  assert.equal((await records.get(record.id))?.state, "retired");
  await assert.rejects(resources.setDefault("alice", "personal:alice", record.id), /retired/);
  assert.deepEqual(
    (await resources.list("alice", "personal:alice")).sandboxes.find((r) => r.id === record.id)?.availableActions,
    ["retire"],
  );
  const destroyed: string[] = [];
  backend.destroyScope = async (scope) => {
    destroyed.push(scope);
  };
  backend.provision = async () => {
    throw new Error("must not restore");
  };
  const restarted = createSandboxResources(options);
  await restarted.retire("alice", record.id);
  assert.deepEqual(destroyed, [record.backingScopeId]);
  assert.equal((await records.get(record.id))?.cleanupPending, false);
  assert.equal((await records.get(record.id))?.error, undefined);
});

test("a pending retirement without an error remains retryable after a crash", async () => {
  const { resources, records, options, backend } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await records.put(record.id, { ...record, state: "retired", cleanupPending: true });
  let destroyed = false;
  backend.destroyScope = async () => {
    destroyed = true;
  };
  await createSandboxResources(options).retire("alice", record.id);
  assert.equal(destroyed, true);
  assert.equal((await records.get(record.id))?.cleanupPending, false);
});

test("retirement preserves core live-work and owning-scope guards before direct deletion", async () => {
  const { resources, records, options, backend } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  let destroyed = false;
  backend.destroyScope = async () => {
    destroyed = true;
  };
  const guarded = createSandboxResources({
    ...options,
    beforeRetire: async () => {
      throw new Error("live background work");
    },
  });
  await assert.rejects(guarded.retire("mallory", record.id), /permission/);
  await assert.rejects(guarded.retire("alice", record.id), /live background work/);
  assert.equal(destroyed, false);
  assert.equal((await records.get(record.id))?.state, "ready");
});

test("retirement waits for background startup to commit its live registry row", async () => {
  const { options, backend } = fixture((sandbox) => {
    sandbox.profile.processSessions = true;
    sandbox.startProcess = async () => ({ processId: "job" });
    sandbox.readProcess = async () => ({ chunks: "", cursor: 0, status: { state: "running" } });
    sandbox.writeStdin = async () => {};
    sandbox.signalProcess = async () => {};
    sandbox.listProcesses = async () => [];
  });
  const url = testDatabaseUrl();
  const registry = createPostgresProcessRegistry(url);
  const resources = createSandboxResources({
    ...options,
    beforeRetire: async (record) => {
      if ((await registry.listLive()).some((r) => r.sandboxId === record.id)) throw new Error("live background work");
    },
  });
  const router = createSandboxRouter({ resources, backends: { local: backend }, defaultBackend: "local" });
  assert.ok(supportsProcessSessions(router));
  const record = await resources.create("alice", "personal:alice", "local");
  const handle = await router.provision("personal:alice", { sandboxId: record.id });
  const entering = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const register = registry.register.bind(registry);
  registry.register = async (row) => {
    entering.resolve();
    await release.promise;
    return register(row);
  };
  const alice = await startedBy(url, "alice");
  const broker = createBackgroundBroker({ sandbox: router, registry, scopeId: "personal:alice", pollMs: 0, ...alice });
  const starting = broker.start(handle, "sleep 60", "Run background tests");
  await entering.promise;
  let destroyed = false;
  backend.destroyScope = async () => {
    destroyed = true;
  };
  const retiring = assert.rejects(resources.retire("alice", record.id), /live background work/);
  try {
    assert.equal(await Promise.race([retiring.then(() => "retired"), sleep(100).then(() => "waiting")]), "waiting");
  } finally {
    release.resolve();
  }
  await Promise.all([starting, retiring]);
  assert.equal(destroyed, false);
  assert.equal((await registry.get("job"))?.sandboxId, record.id);
});

test("failed background registration kills its process and releases the resource lock", async () => {
  const { resources, router, backend } = fixture((sandbox) => {
    sandbox.profile.processSessions = true;
    sandbox.startProcess = async () => ({ processId: "unregistered" });
    sandbox.readProcess = async () => ({ chunks: "", cursor: 0, status: { state: "running" } });
    sandbox.writeStdin = async () => {};
    sandbox.signalProcess = async () => {};
    sandbox.listProcesses = async () => [];
  });
  assert.ok(supportsProcessSessions(router));
  const record = await resources.create("alice", "personal:alice", "local");
  const handle = await router.provision("personal:alice", { sandboxId: record.id });
  const registry = createPostgresProcessRegistry(testDatabaseUrl());
  registry.register = async () => {
    throw new Error("registry unavailable");
  };
  const signals: string[] = [];
  backend.signalProcess = async (_handle, id, signal) => {
    signals.push(`${id}:${signal}`);
  };
  const broker = createBackgroundBroker({ sandbox: router, registry, scopeId: "personal:alice", pollMs: 0 });
  await assert.rejects(broker.start(handle, "sleep 60", "Run background tests"), /registry unavailable/);
  assert.deepEqual(signals, ["unregistered:KILL"]);
  await resources.retire("alice", record.id);
  assert.equal((await resources.get(record.id)).cleanupPending, false);
});

test("resource activation honors scope defaults and preserves explicit legacy provider routes", async () => {
  const { options, routes, backend, upgrade } = fixture(undefined, [
    "personal:alice",
    "channel:room",
    "personal:existing",
  ]);
  await routes.put("personal:existing", { backend: "aws" });
  const scopeDefaults = { personal: "modal", channel: "sprites" } as const;
  const resources = createSandboxResources({
    ...options,
    upgrade: upgrade({
      availableBackends: ["aws", "modal", "sprites"],
      legacyBackend: (scope) => legacySandboxBackendForScope(scope, "sprites", scopeDefaults),
    }),
    backends: { modal: backend, sprites: backend, aws: backend },
    defaultBackend: "sprites",
  });
  assert.equal((await resources.resolve("personal:alice"))?.backend, "modal");
  assert.equal((await resources.resolve("channel:room"))?.backend, "sprites");
  assert.equal((await resources.resolve("personal:existing"))?.backend, "aws");
  assert.equal(await resources.resolve("personal:new"), null);
  assert.equal(await resources.defaultBackend(), "sprites");
  assert.equal(legacySandboxBackendForScope("org", "sprites", scopeDefaults), "sprites");
});

for (const waiting of ["command", "checkpoint"] as const) {
  test(`restart never queues behind an in-flight ${waiting}`, { timeout: 10000 }, async () => {
    const { resources, router, backend } = fixture();
    const record = await resources.create("alice", "personal:alice", "local");
    await resources.setDefault("alice", "personal:alice", record.id);
    const handle = await router.provision("personal:alice");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    backend.teardown = hold;
    backend.run = async (_handle, command) => {
      if (probedCommand(command) === "long") await hold();
      return { stdout: probedCommand(command), stderr: "", code: 0, timedOut: false };
    };
    const long = waiting === "command" ? router.run(handle, "long") : router.teardown(handle);
    let restarted = false;
    backend.restartComputer = async () => {
      restarted = true;
    };
    try {
      await entered.promise;
      assert.equal((await router.run(handle, "responsive")).stdout, "responsive");
      assert.equal((await resources.status("alice", record.id)).guestResponsive, true);
      if (waiting === "command") await resources.restart("alice", record.id);
      else await router.restartComputer!("personal:alice");
      assert.equal(restarted, true);
    } finally {
      release.resolve();
      await long;
    }
    await resources.setDefault("alice", "personal:alice", null);
    await resources.retire("alice", record.id);
    await assert.rejects(router.run(handle, "retired"), /retired/);
  });
}

test("provisioning and destructive cleanup proceed while a command is in flight", { timeout: 10000 }, async () => {
  const { backend, resources, router } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  const handle = await router.provision("personal:alice", { sandboxId: record.id });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  backend.run = async () => {
    entered.resolve();
    await release.promise;
    return { stdout: "done", stderr: "", code: 0, timedOut: false };
  };
  const running = router.run(handle, "long");
  await entered.promise;
  let provisioned = false;
  let destroyed = false;
  backend.provision = async () => {
    provisioned = true;
    return handle;
  };
  backend.teardown = async () => {
    destroyed = true;
  };
  try {
    await router.provision("personal:alice", { sandboxId: record.id });
    await router.teardown(handle, { destroy: true });
    assert.equal(provisioned, true);
    assert.equal(destroyed, true);
  } finally {
    release.resolve();
    await running;
  }
});

test("parking teardown does not queue behind an in-flight command", { timeout: 10000 }, async () => {
  const { backend, renamed } = fixture();
  const parking: Sandbox = { ...backend, profile: { ...backend.profile, parksOnTeardown: true } };
  const { resources, router } = renamed("e2b", parking);
  const record = await resources.create("alice", "personal:alice", "e2b");
  const handle = await router.provision("personal:alice", { sandboxId: record.id });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  parking.run = async () => {
    entered.resolve();
    await release.promise;
    return { stdout: "done", stderr: "", code: 0, timedOut: false };
  };
  let parked = false;
  parking.teardown = async () => {
    parked = true;
  };
  const running = router.run(handle, "long");
  await entered.promise;
  try {
    await router.teardown(handle);
    assert.equal(parked, true);
  } finally {
    release.resolve();
    await running;
  }
});

test("a parking teardown keeps the computer warm when another run holds it by the time it parks", async () => {
  const { backend, renamed } = fixture();
  const parking: Sandbox = { ...backend, profile: { ...backend.profile, parksOnTeardown: true } };
  const { resources, router } = renamed("e2b", parking);
  const record = await resources.create("alice", "personal:alice", "e2b");
  const handle = await router.provision("personal:alice", { sandboxId: record.id });
  const teardowns: unknown[] = [];
  parking.teardown = async (_handle, opts) => {
    teardowns.push(opts ?? {});
  };
  await resources.hold(record.id, "late-run");
  await router.teardown(handle);
  await resources.release(record.id, "late-run", async () => false);
  await router.teardown(handle);
  assert.deepEqual(teardowns, [{ keepWarm: true }, {}]);
  parking.provision = () => Promise.reject(new Error("not prepared"));
  await assert.rejects(router.provision("personal:alice", { sandboxId: record.id, runId: "bad" }), /not prepared/);
  await router.teardown(handle);
  assert.deepEqual(teardowns.at(-1), {});

  const [entered, opened] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  parking.provision = async () => (entered.resolve(), await opened.promise, handle);
  const opening = router.provision("personal:alice", { sandboxId: record.id, runId: "opening-run" });
  await entered.promise;
  const parked = router.teardown(handle);
  opened.resolve();
  await Promise.all([opening, parked]);
  assert.deepEqual(teardowns.at(-1), { keepWarm: true });
});

test("concurrent routed commands hold no Postgres session connection while they run", { timeout: 10000 }, async () => {
  const sessions = testCountedAdvisoryLock();
  const { options, backend } = fixture();
  const resources = createSandboxResources({ ...options, lock: sessions.lock });
  const router = createSandboxRouter({ backends: { local: backend }, defaultBackend: "local", resources });
  const parallel = 8;
  let running = 0;
  const allRunning = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  backend.run = async (_handle, command) => {
    if (++running === parallel) allRunning.resolve();
    await gate.promise;
    return { stdout: command, stderr: "", code: 0, timedOut: false };
  };
  try {
    const handle = await router.provision("personal:alice");
    const commands = Array.from({ length: parallel }, (_, i) => router.run(handle, `command ${i}`));
    try {
      await allRunning.promise;
      assert.equal(sessions.held(), 0);
    } finally {
      gate.resolve();
    }
    assert.equal((await Promise.all(commands)).length, parallel);
  } finally {
    await sessions.close();
  }
});

test("a verified speaker's current turn can create only its own new scope computer without directory mutations", async () => {
  const { resources, router } = fixture(undefined, []);
  const scope = "channel:external-slack:T1:policy:C1";
  await resources.initialize();
  assert.equal(await resources.resolve(scope), null);
  await assert.rejects(resources.create("alice", scope, "local"), /permission/);
  let current = true;
  const turn = resources.forTurn({ actorId: "alice", scopeId: scope, isCurrent: async () => current });
  const computer = await turn.create("alice", scope, "local", "external work");
  await turn.setDefault("alice", scope, computer.id);
  const handle = await router.provision(scope);
  assert.equal(handle.scopeId, scope);
  await router.writeFile(handle, "result", "safe-output");
  assert.equal(await router.readFile(handle, "result"), "safe-output");
  await assert.rejects(turn.create("bob", scope, "local"), /permission/);
  await assert.rejects(turn.create("alice", "personal:bob", "local"), /permission/);
  current = false;
  await assert.rejects(turn.access("alice", computer.id), /permission/);
  await assert.rejects(turn.setDefault("alice", scope, computer.id), /permission/);
});

test("legacy import refuses an unavailable selected provider before writing any adoption state", async () => {
  const { options, upgrade, records, defaults, marker } = fixture();
  const resources = createSandboxResources({ ...options, upgrade: upgrade({ availableBackends: [] }) });
  await assert.rejects(resources.initialize(), /personal:alice: backend local is not configured/);
  assert.deepEqual(await records.all(), []);
  assert.deepEqual(await defaults.all(), []);
  assert.equal(await marker.get("explicit-defaults"), null);
  await createSandboxResources(options).initialize();
  assert.ok((await defaults.get("personal:alice"))?.sandboxId);
});

test("legacy import does not validate obsolete provider choices after explicit selection or clearing", async () => {
  const { options, upgrade, defaults, marker } = fixture(undefined, ["personal:cleared", "personal:selected"]);
  await defaults.put("personal:cleared", { sandboxId: null });
  await defaults.put("personal:selected", { sandboxId: "newer-computer" });
  await createSandboxResources({ ...options, upgrade: upgrade({ availableBackends: [] }) }).initialize();
  assert.deepEqual(await defaults.get("personal:cleared"), { sandboxId: null });
  assert.deepEqual(await defaults.get("personal:selected"), { sandboxId: "newer-computer" });
  assert.ok(await marker.get("explicit-defaults"));
});

test("a computer stays held until its last live run releases it, and ended runs stop counting", async () => {
  const { resources } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await resources.hold(record.id, "a");
  await resources.hold(record.id, "b");
  await resources.hold(record.id, "b");
  const live = new Set(["a", "b"]);
  const isLive = async (runId: string) => live.has(runId);
  assert.equal(await resources.release(record.id, "a", isLive), true);
  live.delete("b");
  assert.equal(await resources.release(record.id, undefined, isLive), false);
  assert.deepEqual((await resources.get(record.id)).holders, []);
  const listed = (await resources.list("alice", "personal:alice")).sandboxes.find((s) => s.id === record.id);
  assert.equal(listed?.holders, undefined);
});

test("two concurrent turns on one parking computer: only the last turn to finish parks it", async () => {
  const { backend, renamed } = fixture();
  const parking: Sandbox = { ...backend, profile: { ...backend.profile, parksOnTeardown: true } };
  const { resources, router } = renamed("e2b", parking);
  const record = await resources.create("alice", "personal:alice", "e2b");
  await resources.setDefault("alice", "personal:alice", record.id);
  const teardowns: unknown[] = [];
  parking.teardown = async (_handle, opts) => {
    teardowns.push(opts ?? {});
  };
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  const start = async (sessionId: string) => {
    await runs.enqueue({ sessionId, request: { origin: { kind: "direct" }, text: "x" } as never });
    return ((await runs.claim("worker", 60_000))[0] ?? null)!;
  };
  const turn = (runId: string, sessionId: string) =>
    turnSandboxes(router, resources, {
      deps: { sandbox: router, sandboxResources: resources, runs },
      input: { origin: { kind: "user" }, runId },
      session: { id: sessionId },
      transferId: runId,
      turnSessionKey: sessionId,
    });
  const a = await start("sa");
  const b = await start("sb");
  const first = turn(a.id, "sa");
  const second = turn(b.id, "sb");
  await Promise.all([first.provision(), second.provision()]);
  await first.reclaimBox();
  await runs.complete(a.id, a.leaseToken!, { status: "ok", reply: "done" });
  assert.deepEqual(teardowns, [{ keepWarm: true }]);
  await second.reclaimBox();
  assert.deepEqual(teardowns, [{ keepWarm: true }, {}]);
  assert.deepEqual((await resources.get(record.id)).holders, []);
});

test("same-name skills from distinct sources keep their materialized assets separate", async () => {
  const { resources, router } = fixture();
  const record = await resources.create("alice", "personal:alice", "local");
  await resources.setDefault("alice", "personal:alice", record.id);
  const turn = turnSandboxes(router, resources, {
    visibleSkillsForTurn: async (sources: readonly string[] = ["org:example", "personal:alice"]) =>
      sources.map((source) => ({
        skill: {
          id: source,
          scopeId: source,
          version: 1,
          manifest: {
            name: "helper",
            body: "Run skills/helper/value.py",
            files: [{ path: "value.py", content: source }],
          },
        },
        shadowed: [],
      })),
  });
  const a = await turn.useSkill("helper", "SKILL.md", undefined, "org:example");
  const b = await turn.useSkill("helper", "SKILL.md", undefined, "personal:alice");
  const again = await turn.useSkill("helper", "SKILL.md", undefined, "org:example");
  assert.notEqual(a.dir, b.dir);
  assert.equal(a.dir, again.dir);
  const handle = await turn.provision();
  assert.equal(await router.readFile(handle, `${a.dir!.replace("/workspace/", "")}/value.py`), "org:example");
  assert.equal(await router.readFile(handle, `${b.dir!.replace("/workspace/", "")}/value.py`), "personal:alice");
});

test("a job computer is invisible and untargetable for everyone, and only the job sweep retires it", async () => {
  const { resources, router } = fixture();
  const job = await resources.create("alice", "personal:alice", "local", "background job", undefined, true);
  assert.ok(!(await resources.list("alice", "personal:alice")).sandboxes.some((s) => s.id === job.id));
  const refusal = /belongs to a background job that uses private credentials/;
  for (const actor of ["alice", "admin"]) {
    await assert.rejects(resources.access(actor, job.id), refusal);
    await assert.rejects(resources.status(actor, job.id), refusal);
    await assert.rejects(resources.restart(actor, job.id), refusal);
    await assert.rejects(resources.retire(actor, job.id), refusal);
  }
  await assert.rejects(resources.setDefault("alice", "personal:alice", job.id), refusal);
  const handle = await router.provision("personal:alice", { sandboxId: job.id });
  assert.equal(handle.resourceId, job.id);
  assert.deepEqual(
    (await jobComputers(resources)).map((s) => s.id),
    [job.id],
  );
  await resources.retireJobComputer(job.id, (await resources.get(job.id)).state);
  assert.deepEqual(await jobComputers(resources), []);
  await assert.rejects(router.provision("personal:alice", { sandboxId: job.id }), /sandbox not found/);
});

test("retiring a job computer is skipped when its state moved on, and its backing scope is marked as a job's", async () => {
  const { resources } = fixture();
  const job = await resources.create("alice", "personal:alice", "local", "background job", undefined, true);
  assert.ok(job.backingScopeId.startsWith("job-"));
  await resources.retireJobComputer(job.id, "provisioning");
  assert.deepEqual(
    (await jobComputers(resources)).map((s) => s.id),
    [job.id],
    "a box that became ready since the sweep looked is left alone",
  );
  await resources.retireJobComputer(job.id, "ready");
  assert.deepEqual(await jobComputers(resources), []);
  const room = await resources.create("alice", "personal:alice", "local", "room");
  assert.ok(room.backingScopeId.startsWith("sandbox-"));
});

test("a job computer whose destroy fails keeps its record for retry, and is refused where it cannot be retired", async () => {
  let failures = 1;
  const { resources } = fixture((backend) => {
    const destroy = backend.destroyScope!.bind(backend);
    backend.destroyScope = async (id) => {
      if (failures-- > 0) throw new Error("provider unavailable");
      await destroy(id);
    };
  });
  const job = await resources.create("alice", "personal:alice", "local", "background job", undefined, true);
  await assert.rejects(resources.retireJobComputer(job.id, "ready"), /provider unavailable/);
  assert.deepEqual(
    (await jobComputers(resources)).map((s) => [s.id, s.state, Boolean(s.error)]),
    [[job.id, "retired", true]],
  );
  await resources.retireJobComputer(job.id, (await resources.get(job.id)).state);
  assert.deepEqual(await jobComputers(resources), []);
  await assert.rejects(resources.get(job.id), /sandbox not found/);
  const { resources: cannotRetire } = fixture((backend) => {
    delete backend.destroyScope;
  });
  await assert.rejects(
    cannotRetire.create("alice", "personal:alice", "local", "background job", undefined, true),
    /need a computer that local can retire/,
  );
});

const shellRun = (backend: Sandbox, stdoutOf?: (command: string) => string) => {
  backend.run = async (_handle, command) => {
    if (stdoutOf) return { stdout: stdoutOf(command), stderr: "", code: 0, timedOut: false };
    const r = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status ?? -1, timedOut: false };
  };
};

test("every resource-bound command reports the computer's load without disturbing its output or exit code", async () => {
  const { router, options } = fixture((backend) => shellRun(backend));
  const handle = await router.provision("personal:alice");
  const r = await router.run(handle, "printf 'no newline'; exit 3");
  assert.equal(r.stdout, "no newline");
  assert.equal(r.code, 3);
  assert.ok(r.load && r.load.memTotalMb > 0 && r.load.diskTotalGb > 0 && r.load.load1 >= 0);
  assert.deepEqual(await options.loads.get(handle.resourceId!), r.load);
});

test("a computer without an io pressure gauge reports it unavailable rather than a number", async () => {
  const { router } = fixture((backend) =>
    shellRun(backend, () => "out\n\n__QM_LOAD__ - 0.42 2048 8192 10485760 104857600 - - - -\n"),
  );
  const r = await router.run(await router.provision("personal:alice"), "true");
  assert.equal(r.stdout, "out\n");
  assert.equal(r.load?.ioFull60, null);
  assert.deepEqual(
    {
      load1: r.load?.load1,
      mem: [r.load?.memUsedMb, r.load?.memTotalMb],
      disk: [r.load?.diskUsedGb, r.load?.diskTotalGb],
    },
    { load1: 0.42, mem: [2048, 8192], disk: [10, 100] },
  );
});

test("a garbled load line is dropped without costing the command its output", async () => {
  const { router } = fixture((backend) => shellRun(backend, () => "survived\n__QM_LOAD__ 5 x\n"));
  const r = await router.run(await router.provision("personal:alice"), "true");
  assert.equal(r.stdout, "survived");
  assert.equal(r.load, undefined);
});

test("output a background job prints after the load line, and an unterminated heredoc, survive the probe", async () => {
  const { router } = fixture((backend) => shellRun(backend));
  const handle = await router.provision("personal:alice");
  const late = await router.run(handle, "(sleep 0.3; echo LATE) & echo early");
  assert.equal(late.stdout, "early\nLATE\n");
  assert.ok(late.load);
  const heredoc = await router.run(handle, "cat <<EOF\nhi");
  assert.equal(heredoc.stdout.trim(), "hi");
  assert.equal(heredoc.code, 0);
});

test("load samples are written at most once per ten seconds per computer", async (t) => {
  const { router, options } = fixture((backend) => shellRun(backend, () => "\n__QM_LOAD__ 1 1 1 2 1 2 - - - -\n"));
  const handle = await router.provision("personal:alice");
  const puts: number[] = [];
  const put = options.loads.put.bind(options.loads);
  options.loads.put = async (id, sample) => {
    puts.push(sample.sampledAt);
    await put(id, sample);
  };
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  await router.run(handle, "true");
  t.mock.timers.tick(5_000);
  await router.run(handle, "true");
  t.mock.timers.tick(6_000);
  await router.run(handle, "true");
  assert.deepEqual(puts, [1_000_000, 1_011_000]);
});

test("sustained io pressure is reported once per episode, then re-arms after it clears", async () => {
  let io = "88";
  const events: string[] = [];
  const f = fixture((backend) => shellRun(backend, () => `\n__QM_LOAD__ ${io} 25 1 2 1 2 - - - -\n`));
  const router = createSandboxRouter({
    backends: { local: f.backend },
    defaultBackend: "local",
    resources: f.resources,
    onError: (e) => void events.push(e.code),
  });
  const handle = await router.provision("personal:alice");
  await router.run(handle, "a");
  await router.run(handle, "b");
  assert.deepEqual(events, ["io_pressure_high"]);
  io = "5";
  await router.run(handle, "c");
  io = "88";
  await router.run(handle, "d");
  assert.deepEqual(events, ["io_pressure_high", "io_pressure_high"]);
});

test("the Sandboxes line names pressure on the default and blames the other runs live there", async () => {
  const { router, resources } = fixture((backend) =>
    shellRun(backend, () => "\n__QM_LOAD__ 62.4 7.5 7680 8192 52428800 104857600 - - 4 +run-1,run-2,run-3\n"),
  );
  const handle = await router.provision("personal:alice");
  await router.run(handle, "true");
  const name = (await resources.get(handle.resourceId!)).name || handle.resourceId!.slice(0, 8);
  const line = await defaultSandboxLoadLine(resources, "personal:alice", "run-3");
  for (const fact of [`"${name}"`, "memory 94%", "disk is stalling", "2 other agents"])
    assert.ok(line.includes(fact), fact);
});

test("the Sandboxes line stays quiet for a busy but healthy computer and for a stale sample", () => {
  const resource = { id: "abcdef123456", name: "" };
  const sample: LoadSample = {
    sampledAt: 0,
    ioFull60: null,
    load1: 3.5,
    memUsedMb: 512,
    memTotalMb: 4096,
    diskUsedGb: 20,
    diskTotalGb: 100,
    cpus: 2,
    liveRuns: ["run-1", "run-2", "run-3"],
  };
  assert.equal(sandboxLoadLine(resource, sample, 60_000), "");
  const disk = sandboxLoadLine(resource, { ...sample, diskUsedGb: 93.2 }, 60_000, "run-3");
  for (const fact of ['"abcdef12"', "disk 93%", "6.8 GB free", "2 other agents"]) assert.ok(disk.includes(fact), fact);
  const load = sandboxLoadLine(resource, { ...sample, load1: 9.1, liveRuns: ["run-3"] }, 60_000, "run-3");
  assert.ok(load.includes("load 9.1 on 2 CPUs") && !load.includes("other agents"), load);
  assert.equal(sandboxLoadLine(resource, { ...sample, diskUsedGb: 93.2 }, 11 * 60_000), "");
});

test("a run's commands and background jobs carry its tag, so another run on the computer counts them", async () => {
  const { router } = fixture((backend) => shellRun(backend));
  const mine = await router.provision("personal:alice");
  const theirs = await router.provision("personal:alice");
  mine.runId = `run-mine-${process.pid}`;
  theirs.runId = `run-theirs-${process.pid}`;
  await router.run(theirs, "sleep 3 >/dev/null 2>&1 &");
  const r = await router.run(mine, "true");
  assert.deepEqual(
    r.load?.liveRuns?.filter((id) => id.endsWith(`-${process.pid}`)),
    [theirs.runId],
  );
  assert.ok(r.load?.cpus && r.load.cpus >= 1);
});

test("the recorded load sample takes mem and disk totals from the created size, falling back to the kernel's", async () => {
  const hostLine = "\n__QM_LOAD__ - 0.00 1540 463713 1048584 536870912 - - - -\n";
  const kernel = fixture((backend) => shellRun(backend, () => hostLine));
  const bare = await kernel.router.provision("personal:alice");
  await kernel.router.run(bare, "true");
  const fallback = await kernel.resources.load(bare.resourceId!);
  assert.deepEqual([fallback?.memTotalMb, fallback?.diskTotalGb], [463713, 512]);

  const sized = fixture(
    (backend) => {
      shellRun(backend, () => hostLine);
      backend.profile.spec = { memoryMb: 2048, diskGb: 10 };
    },
    ["personal:alice", "personal:bob"],
  );
  const handle = await sized.router.provision("personal:alice");
  await sized.router.run(handle, "true");
  const sample = await sized.resources.load(handle.resourceId!);
  assert.deepEqual([sample?.memUsedMb, sample?.memTotalMb, sample?.diskTotalGb], [1540, 2048, 10]);

  const resized = await sized.router.provision("personal:bob");
  await sized.options.records.update(resized.resourceId!, (current) => ({ ...current, memoryGb: 8 }));
  await sized.router.run(resized, "true");
  assert.equal((await sized.resources.load(resized.resourceId!))?.memTotalMb, 8192);
});

test("a computer for members only refuses a guest's turn and is never a default", async () => {
  const { resources } = fixture((backend) => (backend.profile.internalOnly = true));
  const scope = "channel:team";
  const box = await resources.create("alice", scope, "local");
  assert.equal(box.internalOnly, true);
  const placed = /never a default, background-job or swarm computer/;
  await assert.rejects(resources.setDefault("alice", scope, box.id), placed);
  await assert.rejects(resources.create("alice", scope, "local", "job", undefined, true), placed);
  const at = { deps: { sandboxResources: resources }, scopeId: scope, resolution: { writableScopeId: scope } };
  const turn = (type: "internal" | "guest", botActor = false, internalAudience = true) =>
    createTurnSandboxAccess({ ...at, actor: { id: "alice", type }, botActor, internalAudience } as never);
  assert.equal((await turn("internal").accessResource(box.id)).resource.id, box.id);
  for (const sender of [turn("guest"), turn("internal", true)])
    await assert.rejects(sender.accessResource(box.id), /this turn's sender is not one/);
  assert.deepEqual(await turn("guest").usableResources([await resources.get(box.id)]), []);
  await assert.rejects(turn("internal", false, false).accessResource(box.id), /someone from outside/);
  const guestTurn = { actsAsMember: false, internalAudience: true, webhook: false };
  const asked = [undefined, undefined, undefined, undefined, undefined, true, guestTurn] as const;
  await assert.rejects(resources.create("alice", scope, "local", ...asked), /this turn's sender is not one/);
});

test("a computer that acts as its creator is made by them in a member turn, then used by any member of its conversation", async () => {
  let local!: Sandbox;
  const { resources } = fixture((backend) => {
    local = backend;
  });
  const shared = await resources.create("alice", "channel:team", "local");
  await resources.create("admin", "personal:alice", "local", "theirs", "reserved-1");
  local.profile.actsAsCreator = true;
  const refused = /acts as the person who created it/;
  const member = { actsAsMember: true, internalAudience: true, webhook: false };
  assert.equal((await resources.access("admin", shared.id)).id, shared.id);
  assert.equal(await resources.creatorOf(shared.backingScopeId), undefined);
  assert.equal(await resources.createdBy(shared.backingScopeId), "alice");
  assert.equal(await resources.createdBy("sandbox-missing"), undefined);
  assert.equal(await resources.ownerOf(shared.backingScopeId), "channel:team");
  assert.equal(await resources.ownerOf("channel:team"), "channel:team");
  await assert.rejects(resources.ownerOf("default"), /known computer owner/);
  await assert.rejects(resources.ownerOf("sandbox-missing"), /known computer owner/);
  await assert.rejects(
    resources.create(
      "alice",
      "personal:alice",
      "local",
      "mine",
      "reserved-1",
      undefined,
      undefined,
      undefined,
      true,
      member,
    ),
    /reservation ownership mismatch/,
  );

  const make = (actor: string, scope: string, turn?: typeof member, jobOnly?: boolean, swarmId?: string) =>
    resources.create(actor, scope, "local", "box", undefined, jobOnly, undefined, swarmId, true, turn);
  await assert.rejects(make("alice", "channel:team"), refused);
  await assert.rejects(make("alice", "channel:team", { ...member, actsAsMember: false }), refused);
  await assert.rejects(make("alice", "channel:team", { ...member, webhook: true }), refused);
  await assert.rejects(make("alice", "channel:team", { ...member, internalAudience: false }), /someone from outside/);
  await assert.rejects(make("alice", "channel:team", member, true), refused);
  await assert.rejects(make("alice", "channel:team", member, undefined, "swarm-1"), refused);
  const team = await make("alice", "channel:team", member);
  const mine = await make("alice", "personal:alice", member);
  assert.equal(team.actsAsCreator, true);
  assert.equal(await resources.creatorOf(team.backingScopeId), "alice");

  assert.equal((await resources.access("admin", team.id)).id, team.id);
  assert.equal((await resources.access("alice", mine.id)).id, mine.id);
  await assert.rejects(resources.access("admin", mine.id), refused);
  await assert.rejects(resources.setDefault("alice", "channel:team", team.id), refused);
  const actionsFor = async (actor: string, scope: string, id: string) =>
    (await resources.list(actor, scope)).sandboxes.find((box) => box.id === id)?.availableActions;
  assert.deepEqual(await actionsFor("admin", "channel:team", team.id), ["status", "restart", "retire"]);
  assert.deepEqual(await actionsFor("admin", "personal:alice", mine.id), ["retire"]);

  const turn = (
    actor: string,
    scopeId: string,
    extra: { type?: "internal" | "guest"; botActor?: boolean; internalAudience?: boolean; webhook?: boolean } = {},
  ) =>
    createTurnSandboxAccess({
      deps: {
        sandboxResources: resources,
        config: { resolveSharingPostureDurable: async () => "open" } as never,
        isCurrentSharedScopeMember: async () => true,
      },
      actor: { id: actor, type: extra.type ?? "internal" },
      resolution: { writableScopeId: scopeId, egress: undefined } as never,
      scopeId,
      openResourceAccess: true,
      internalAudience: extra.internalAudience ?? true,
      ...(extra.botActor ? { botActor: true } : {}),
      ...(extra.webhook ? { webhook: true } : {}),
    });
  assert.equal((await turn("admin", "channel:team").accessResource(team.id)).resource.id, team.id);
  assert.equal((await turn("alice", "channel:team").accessResource(team.id)).resource.id, team.id);
  assert.deepEqual(
    (await turn("admin", "channel:team").usableResources([await resources.get(team.id)])).map((box) => box.id),
    [team.id],
  );
  for (const outsider of [
    turn("admin", "channel:team", { type: "guest" }),
    turn("admin", "channel:team", { botActor: true }),
  ]) {
    await assert.rejects(outsider.accessResource(team.id), refused);
    assert.deepEqual(await outsider.usableResources([await resources.get(team.id)]), []);
  }
  await assert.rejects(turn("system:cron", "channel:team").accessResource(team.id));
  await assert.rejects(
    turn("admin", "channel:team", { internalAudience: false }).accessResource(team.id),
    /someone from outside/,
  );
  await assert.rejects(turn("alice", "channel:team", { webhook: true }).accessResource(team.id), refused);
  await assert.rejects(turn("alice", "personal:alice").accessResource(team.id));
  await assert.rejects(turn("alice", "channel:team").accessResource(mine.id));
  assert.equal((await turn("alice", "personal:alice").accessResource(mine.id)).resource.id, mine.id);
  await assert.rejects(turn("admin", "personal:alice").accessResource(mine.id), refused);
  assert.equal(turn("alice", "channel:team").memberTurn.actsAsMember, true);
  assert.equal(turn("alice", "channel:team", { type: "guest" }).memberTurn.actsAsMember, false);

  await resources.retire("admin", mine.id);
  assert.equal((await resources.get(mine.id)).state, "retired");
});

test("a provider's live limit caps its computers per conversation and in total, and frees a place on retirement", async () => {
  const { resources } = fixture((backend) => {
    backend.profile.internalOnly = true;
    backend.profile.liveLimit = { group: "devbox", perScope: 2, total: 3 };
  }, []);
  const member = { actsAsMember: true, internalAudience: true, webhook: false };
  const make = (scope: string) =>
    resources.create("admin", scope, "local", "box", undefined, undefined, undefined, undefined, true, member);
  const first = await make("channel:team");
  await make("channel:team");
  await assert.rejects(make("channel:team"), /this conversation already has 2 live computers/);
  await make("channel:other");
  await assert.rejects(make("channel:third"), /the organization already has 3 live computers/);
  await resources.retire("admin", first.id);
  await make("channel:team");
});

test("a computer its provider has long since removed for idleness stops counting against the live limit", async () => {
  const { resources, options } = fixture((backend) => {
    backend.profile.internalOnly = true;
    backend.profile.liveLimit = { group: "devbox", perScope: 1, idleMs: 60_000 };
  }, []);
  const member = { actsAsMember: true, internalAudience: true, webhook: false };
  const make = () =>
    resources.create("admin", "channel:team", "local", "box", undefined, undefined, undefined, undefined, true, member);
  const stale = await make();
  await assert.rejects(make(), /already has 1 live computer/);
  await options.records.update(stale.id, (current) => ({
    ...current,
    createdAt: new Date(Date.now() - 120_000).toISOString(),
  }));
  await options.loads.put(stale.id, { sampledAt: Date.now() - 30_000 } as LoadSample);
  await assert.rejects(make(), /already has 1 live computer/);
  await options.loads.put(stale.id, { sampledAt: Date.now() - 90_000 } as LoadSample);
  await make();
});

test("a token's request may use a creator-run computer only from its own conversation, as a member, with no outsiders and no webhook", async () => {
  const record = { actsAsCreator: true, ownerScopeId: "channel:team" } as SandboxResource;
  const member = { actorId: "bob", scopeId: "channel:team", actAsActor: true, internalAudience: true };
  assert.equal(capabilityComputerRefusal(record, member), undefined);
  for (const refused of [
    { ...member, scopeId: "personal:bob" },
    { ...member, botActor: true },
    { ...member, actAsActor: false },
    { ...member, origin: "webhook" },
  ])
    assert.match(capabilityComputerRefusal(record, refused) ?? "", /acts as the person who created it/);
  assert.match(capabilityComputerRefusal(record, { ...member, internalAudience: false }) ?? "", /someone from outside/);
  const pool = { internalOnly: true, ownerScopeId: "channel:team" } as SandboxResource;
  assert.equal(capabilityComputerRefusal(pool, { ...member, origin: "webhook" }), undefined);
});
