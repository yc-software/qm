import { pollProcess } from "../src/sandbox/process-poll.ts";
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createModalSandbox, type StoredModalSandbox } from "../src/sandbox/modal-sandbox.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";
import { instrumentedSnapshotStore } from "./support/snapshot-stores.ts";
import { supportsBlobStaging, supportsProcessSessions } from "../src/sandbox/sandbox.ts";
import { type DurableMap } from "../src/persistence/durable-map.ts";
import { createMemoryBlobTransferStore } from "../src/persistence/blob-transfer.ts";
import { scopeId } from "../src/types.ts";
import { orgId } from "../src/config.ts";
import { mintCapabilityToken, EGRESS_PROXY_AUD } from "../src/auth/capability-token.ts";
import { installFakeModal, type FakeModal } from "./support/fake-modal.ts";
import { ModalSandboxGoneError, type ModalClient, type ModalSession } from "../src/sandbox/modal-client.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createMemorySnapshotStore } from "../src/sandbox/home-snapshot.ts";
import { testAdvisoryLock, testCountedAdvisoryLock, testMap } from "./support/test-database.ts";
import { sleep } from "../src/util/async.ts";

let fake: FakeModal;
let sandbox: Sandbox;
const scope = scopeId("personal", "tester");
const scopeName = (): string => sandboxScopeName("qmt", scope);

function make(extra: Record<string, unknown> = {}): Sandbox {
  return createModalSandbox({
    snapshots: createMemorySnapshotStore(),
    store: testMap(),
    ...singleProcessDeps(),
    client: fake.client,
    namePrefix: "qmt",
    ...extra,
  });
}

type Checkpoint = Awaited<ReturnType<ModalSession["snapshotHome"]>>;

function checkpointing(around: (snapshot: () => Promise<Checkpoint>) => Promise<Checkpoint>): ModalClient {
  const wrap = (session: ModalSession): ModalSession => ({
    ...session,
    snapshotHome: () => around(() => session.snapshotHome()),
  });
  return {
    ...fake.client,
    create: async (options) => wrap(await fake.client.create(options)),
    fromId: async (id) => wrap(await fake.client.fromId(id)),
  };
}

function gatedCommands(marker: string, gate: Promise<void>, onEnter: () => void): ModalClient {
  const wrap = (session: ModalSession): ModalSession => ({
    ...session,
    runCommand: async (command, runOpts) => {
      if (command.includes(marker)) {
        onEnter();
        await gate;
      }
      return session.runCommand(command, runOpts);
    },
  });
  return {
    ...fake.client,
    create: async (options) => wrap(await fake.client.create(options)),
    fromId: async (id) => wrap(await fake.client.fromId(id)),
  };
}

async function seedPortableHome(s: Sandbox, files: Record<string, string | Uint8Array>): Promise<void> {
  const h = await s.provision(scope);
  for (const [path, data] of Object.entries(files))
    if (typeof data === "string") await s.writeFile(h, path, data);
    else await s.writeFileBytes(h, path, data);
  await s.persistHomeSnapshot!(scope);
  fake.terminate(h.id);
}

beforeEach(() => {
  fake = installFakeModal();
  sandbox = make();
});
after(() => fake?.cleanup());

test("provision runs commands with env and cwd", async () => {
  const h = await sandbox.provision(scope, { env: { MY_VAR: "v1" } });
  assert.equal(h.coldStart, true);
  const r = await sandbox.run(h, "pwd; echo VAR=$MY_VAR");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /workspace/);
  assert.match(r.stdout, /VAR=v1/);
});

test("an already-aborted signal never executes a command", async () => {
  const handle = await sandbox.provision(scope);
  const before = fake.execScripts().length;
  const signal = AbortSignal.abort();
  await assert.rejects(sandbox.run(handle, "echo must-not-run", { signal }), /aborted/i);
  assert.equal(fake.execScripts().length, before);
});

test("streams and exit codes are exact", async () => {
  const h = await sandbox.provision(scope);
  const r = await sandbox.run(h, "echo out; echo err >&2; exit 3");
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), "out");
  assert.equal(r.stderr.trim(), "err");
});

test("file roundtrip incl. large binary and missing file", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFile(h, "a/b.txt", "hello\n");
  assert.equal(await sandbox.readFile(h, "a/b.txt"), "hello\n");
  assert.equal(await sandbox.readFile(h, "nope.txt"), null);
  const big = Buffer.alloc(1300 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 13) % 256;
  await sandbox.writeFileBytes(h, "big.bin", big);
  const back = await sandbox.readFileBytes(h, "big.bin");
  assert.ok(back && Buffer.from(back).equals(big));
});

test("empty file roundtrip", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFileBytes(h, "empty.bin", Buffer.alloc(0));
  const back = await sandbox.readFileBytes(h, "empty.bin");
  assert.ok(back);
  assert.equal(back.length, 0);
});

test("listDir and removeDir", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFile(h, "d/one.txt", "1");
  await sandbox.writeFile(h, "d/e/two.txt", "2");
  const listed = await sandbox.listDir(h, "d");
  assert.deepEqual(listed.sort(), ["d/e/two.txt", "d/one.txt"]);
  await sandbox.removeDir(h, "d");
  assert.equal(await sandbox.readFile(h, "d/one.txt"), null);
});

test("process sessions capability works end to end", async () => {
  assert.ok(supportsProcessSessions(sandbox));
  if (!supportsProcessSessions(sandbox)) return;
  const h = await sandbox.provision(scope);
  const { processId } = await sandbox.startProcess(h, "echo one; echo two");
  const { output, status } = await pollProcess(sandbox, h, processId, { deadlineMs: 5_000, waitMs: 100 });
  assert.equal(status.state, "exited");
  assert.match(output, /one/);
  assert.match(output, /two/);
});

test("force-through proxy env is set when a proxy url and token are present", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  const token = await mintCapabilityToken(
    { actorId: "tester", scopeId: scope, aud: EGRESS_PROXY_AUD, exp: Date.now() + 600_000 },
    "secret",
  );
  const h = await s.provision(scope, { egressToken: token });
  const r = await s.run(h, "echo PROXY=$HTTPS_PROXY; echo $GIT_HTTP_PROXY_AUTHMETHOD; echo NODE=$NODE_USE_ENV_PROXY");
  assert.match(r.stdout, /PROXY=https?:\/\/[^ ]*proxy\.example\.com/);
  assert.match(r.stdout, /^basic$/m);
  assert.match(r.stdout, /^NODE=1$/m);
});

test("large command output survives intact", async () => {
  const h = await sandbox.provision(scope);
  const r = await sandbox.run(h, "python3 -c \"print('x' * (900 * 1024), end='')\"");
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "x".repeat(900 * 1024));
});

test("sandbox is reused across provisions and warm start is reported", async () => {
  const a = await sandbox.provision(scope);
  const b = await sandbox.provision(scope);
  assert.equal(a.id, b.id);
  assert.equal(b.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("an existing live sandbox holding the scope name is adopted after a restart", async () => {
  await make().provision(scope);
  const h = await sandbox.provision(scope);
  assert.equal(h.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
  const r = await sandbox.run(h, "echo alive");
  assert.equal(r.stdout.trim(), "alive");
});

test("a create race with another core instance adopts the winner instead of erroring", async () => {
  let missOnce = true;
  const racing: ModalClient = {
    ...fake.client,
    fromName: async (name) => {
      if (missOnce) {
        missOnce = false;
        return null;
      }
      return fake.client.fromName(name);
    },
  };
  await make().provision(scope);
  const s = createModalSandbox({
    snapshots: createMemorySnapshotStore(),
    store: testMap(),
    ...singleProcessDeps(),
    client: racing,
    namePrefix: "qmt",
  });
  const h = await s.provision(scope);
  assert.equal(h.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
  const r = await s.run(h, "echo raced");
  assert.equal(r.stdout.trim(), "raced");
});

test("the durable store reconnects the same sandbox across backend instances", async () => {
  const store: DurableMap<StoredModalSandbox> = testMap();
  const s1 = make({ store });
  const a = await s1.provision(scope);
  await s1.writeFile(a, "keep.txt", "resident\n");
  const first = fake.current(a.id)?.sandboxId;
  const s2 = make({ store });
  const b = await s2.provision(scope);
  assert.equal(fake.current(b.id)?.sandboxId, first);
  assert.deepEqual([a.providerSandboxId, b.providerSandboxId], [first, first]);
  assert.equal(await s2.readFile(b, "keep.txt"), "resident\n");
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("scratch sandboxes are unnamed, ephemeral, and terminated at release", async () => {
  const h = await sandbox.provision(scope, { scratch: { key: "job-1" } });
  assert.equal(h.scratch, true);
  assert.equal(fake.createdCount(scopeName()), 0, "a scratch box must not claim the scope name");
  assert.equal(fake.runningCount(), 1);
  await sandbox.teardown(h);
  assert.equal(fake.runningCount(), 0);
});

test("teardown checkpoints the home and leaves the sandbox running", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const a = await s.provision(scope);
  await s.teardown(a);
  assert.equal(fake.current(a.id)?.state, "running", "no pause exists on modal — the warm path is staying up");
  assert.ok((await store.get(scope))?.nativeSnapshotId);
  const b = await s.provision(scope);
  assert.equal(b.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("destroy teardown terminates the sandbox and forgets the scope", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const h = await s.provision(scope);
  await s.teardown(h, { destroy: true });
  assert.equal(fake.current(h.id), null);
  assert.equal(await store.get(scope), null);
});

test("a terminated sandbox falls back to a fresh one with home hydrated from the snapshot", async () => {
  const a = await sandbox.provision(scope);
  await sandbox.writeFile(a, "keep.txt", "survives the kill\n");
  await sandbox.teardown(a);
  fake.terminate(a.id);
  const b = await sandbox.provision(scope);
  assert.equal(fake.createdCount(scopeName()), 2);
  assert.equal(await sandbox.readFile(b, "keep.txt"), "survives the kill\n");
  const r = await sandbox.run(b, "echo revived");
  assert.equal(r.stdout.trim(), "revived");
});

test("a sandbox that dies mid-turn is revived transparently for the next command", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  fake.terminate(h.id);
  const r = await sandbox.run(h, "echo back");
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "back");
  assert.equal(fake.createdCount(scopeName()), 2);
});

test("a sandbox older than rotateAfterMs is rotated at provision with files intact, without a portable store", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store, snapshots: undefined });
  const a = await s.provision(scope);
  await s.writeFile(a, "keep.txt", "survives rotation\n");
  await s.teardown(a);
  await store.merge(scope, { createdAtMs: Date.now() - 21 * 3600_000 });
  const b = await s.provision(scope);
  assert.equal(fake.createdCount(scopeName()), 2, "the stale box is replaced before modal's 24h wall kills it");
  assert.equal(b.coldStart, false);
  assert.equal(await s.readFile(b, "keep.txt"), "survives rotation\n");
  assert.equal(fake.runningCount(), 1, "the stale box was terminated, not leaked");
});

test("rotation snapshots changes written since the last teardown snapshot", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const a = await s.provision(scope);
  await s.teardown(a);
  await s.writeFile(a, "late.txt", "written after teardown\n");
  await store.merge(scope, { createdAtMs: Date.now() - 21 * 3600_000 });
  const b = await s.provision(scope);
  assert.equal(await s.readFile(b, "late.txt"), "written after teardown\n");
});

test("teardown checkpoints are throttled by nativeSnapshotIntervalMs", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store, nativeSnapshotIntervalMs: 60 * 60_000 });
  const a = await s.provision(scope);
  await s.teardown(a);
  const first = (await store.get(scope))?.nativeSnapshotId;
  const b = await s.provision(scope);
  await s.teardown(b);
  assert.equal(
    (await store.get(scope))?.nativeSnapshotId,
    first,
    "second teardown inside the interval skips the checkpoint",
  );
});

test("reapDeepIdle leaves recently active scopes alone and keeps the checkpoint of an already-gone box", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const h = await s.provision(scope);
  await s.teardown(h);
  const active = await s.reapDeepIdle!(72 * 3600_000);
  assert.equal(active.reaped, 0);
  assert.equal(fake.current(scopeName())?.state, "running");
  fake.terminate(scopeName());
  await store.merge(scope, { lastActivityMs: Date.now() - 7 * 3600_000 });
  const gone = await s.reapDeepIdle!(72 * 3600_000);
  assert.equal(gone.reaped, 0);
  assert.ok((await store.get(scope))?.nativeSnapshotId, "a gone box keeps its checkpoint reference");
});

test("a reaper holding a stale record never forgets the replacement another core recorded", async () => {
  const store = testMap<StoredModalSandbox>();
  await make({ store }).provision(scope);
  await store.merge(scope, { nativeSnapshotId: undefined });
  const live = (await store.get(scope))!;
  const stale: DurableMap<StoredModalSandbox> = {
    ...store,
    entries: async () => [[scope, { ...live, sandboxId: "sb-retired" }]],
  };
  await make({ store: stale }).reapDeepIdle!(72 * 3600_000);
  assert.equal((await store.get(scope))?.sandboxId, live.sandboxId);
});

async function replacedUnderCore(): Promise<{
  store: DurableMap<StoredModalSandbox>;
  errors: string[];
  core: Sandbox;
  h: Awaited<ReturnType<Sandbox["provision"]>>;
}> {
  const store = testMap<StoredModalSandbox>();
  const errors: string[] = [];
  const core = make({ store, onError: (e: { code: string }) => errors.push(e.code) });
  const h = await core.provision(scope);
  await core.writeFile(h, "where.txt", "A");
  const other = make({ store });
  const otherScope = scopeId("personal", "other");
  const b = await other.provision(otherScope);
  await other.writeFile(b, "where.txt", "B");
  await store.merge(scope, { sandboxId: fake.current(b.id)!.sandboxId });
  return { store, errors, core, h };
}

test("commands follow the sandbox the record names, not a live sandbox this core cached earlier", async () => {
  const { core, h } = await replacedUnderCore();
  assert.equal(await core.readFile(h, "where.txt"), "B");
});

test("teardown never checkpoints a cached sandbox the record no longer names", async () => {
  const { store, errors, core, h } = await replacedUnderCore();
  await core.teardown(h);
  assert.deepEqual(errors, []);
  assert.equal((await store.get(scope))?.recoveryError, undefined);
});

test("computerStatus probes the guest", async () => {
  await sandbox.provision(scope);
  assert.ok(sandbox.computerStatus);
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.guestResponsive, true);
  assert.equal(status.provisioned, true);
  assert.match(status.machine, /modal sandbox sb-/);
});

test("computerStatus reports a gone sandbox as unprovisioned, not wedged", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  fake.terminate(h.id);
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.guestResponsive, false);
  assert.equal(status.provisioned, false, "a sandbox the platform says is gone needs a re-provision, not a restart");
});

test("profile advertises provider-managed persistence and process sessions", () => {
  assert.equal(sandbox.profile.backend, "modal");
  assert.equal(sandbox.profile.writablePersistence, "provider_managed");
  assert.equal(sandbox.profile.processSessions, true);
  assert.equal(sandbox.profile.egressEnforcement, "none");
  assert.equal(make({ egressProxyUrl: "https://proxy.example.com" }).profile.egressEnforcement, "domain");
});

test("file reads and writes revive a sandbox that died mid-turn", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFile(h, "pre.txt", "before death\n");
  await sandbox.teardown(h);
  fake.terminate(h.id);
  const h2 = await sandbox.provision(scope);
  fake.terminate(h2.id);
  await sandbox.writeFile(h2, "post.txt", "after revival\n");
  assert.equal(await sandbox.readFile(h2, "post.txt"), "after revival\n");
  assert.equal(await sandbox.readFile(h2, "pre.txt"), "before death\n");
  assert.equal(await sandbox.readFile(h2, "never-existed.txt"), null);
});

test("computerStatus never provisions a sandbox", async () => {
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.guestResponsive, false);
  assert.equal(status.provisioned, false);
  assert.match(status.machine, /no sandbox provisioned yet/);
  assert.equal(fake.totalCreated(), 0, "a status probe must not create a sandbox");
});

test("a scratch sandbox that dies mid-turn is revived as scratch, not as a durable scope sandbox", async () => {
  const h = await sandbox.provision(scope, { scratch: { key: "job-revive" } });
  fake.terminateAllRunning();
  const r = await sandbox.run(h, "echo scratch-back");
  assert.equal(r.stdout.trim(), "scratch-back");
  assert.equal(fake.createdCount(scopeName()), 0, "the revived box must not claim the scope name");
  assert.equal(fake.totalCreated(), 2);
});

test("a scope with only an older portable home is restored from it and then natively checkpointed", async () => {
  const store = testMap<StoredModalSandbox>();
  const portable = instrumentedSnapshotStore();
  const s = make({ store, snapshots: portable.store });
  await seedPortableHome(s, { "legacy.txt": "from the portable era\n" });
  assert.equal((await store.get(scope))?.nativeSnapshotId, undefined);
  const b = await s.provision(scope);
  assert.equal(b.coldStart, false);
  assert.equal(await s.readFile(b, "legacy.txt"), "from the portable era\n");
  await s.teardown(b);
  assert.ok((await store.get(scope))?.nativeSnapshotId);
  assert.equal(portable.puts(), 1, "routine checkpoints never write the portable store");
});

test("a failing snapshot store fails the legacy portable restore instead of cold-starting empty", async () => {
  const flaky = instrumentedSnapshotStore();
  const s = make({ snapshots: flaky.store });
  await seedPortableHome(s, { "precious.txt": "irreplaceable\n" });
  flaky.failReads(true);
  await assert.rejects(() => s.provision(scope), /hydration failed/);
  flaky.failReads(false);
  const b = await s.provision(scope);
  assert.equal(await s.readFile(b, "precious.txt"), "irreplaceable\n", "snapshot survives the outage");
});

test("blob staging is advertised only when the channel is actually wired", async () => {
  assert.equal(
    supportsBlobStaging(make()),
    false,
    "without blobTransfer/secret/apiBaseUrl the capability must not be claimed — copyHome probes for it",
  );
  const wired = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  assert.equal(supportsBlobStaging(wired), true, "wired up, modal can move bytes by reference");
});

test("stageOut posts to core's blob endpoint by streaming, never by buffering in the guest", async () => {
  const sb = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  const h = await sb.provision(scope);
  await assert.rejects(() => sb.stageOut!(h, "outbox/big.bin"), /modal stageOut/);

  const script = fake.execScripts().find((s: string) => s.includes("/v1/blobs"))!;
  assert.ok(script, "the stageOut curl reached the guest");
  assert.match(script, /--upload-file/, "streams from disk rather than buffering in the guest");
  assert.doesNotMatch(script, /--data-binary/, "the OOM shape must never come back");
  assert.match(script, /-X POST/, "--upload-file alone would send PUT");
  assert.match(script, /x-content-sha256/, "core verifies the upload end-to-end");
});

test("stageIn pulls a blob into the guest atomically (temp then mv)", async () => {
  const sb = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  const h = await sb.provision(scope);
  await assert.rejects(() => sb.stageIn!(h, "inbox/big.bin", "f".repeat(32)), /modal stageIn/);

  const script = fake.execScripts().find((s: string) => s.includes("/v1/blobs/"))!;
  assert.match(script, /-o .*\.part/, "downloads to a temp file");
  assert.match(script, /mv -f /, "and only then moves it into place");
  assert.match(script, /curl -fsS/, "-f so an HTTP error fails loudly instead of writing the error body");
});

test("persistHomeSnapshot writes the live home to the snapshot store on demand", async () => {
  const store = testMap<StoredModalSandbox>();
  const counting = instrumentedSnapshotStore();
  const s = make({ store, snapshots: counting.store });
  const h = await s.provision(scope);
  await s.writeFile(h, "keep.txt", "persist me\n");
  assert.ok(s.persistHomeSnapshot);
  await s.persistHomeSnapshot!(scope);
  assert.equal(counting.puts(), 1);
});

test("rotation aborts and keeps the old box when the pre-rotation checkpoint fails", async () => {
  let fail = false;
  const store = testMap<StoredModalSandbox>();
  const client = checkpointing(async (snapshot) => {
    if (fail) throw new Error("provider checkpoint unavailable");
    return snapshot();
  });
  const s = make({ store, client, rotationHoldMs: 0 });
  const a = await s.provision(scope);
  await s.writeFile(a, "keep.txt", "must not vanish\n");
  await s.teardown(a);
  await store.merge(scope, { createdAtMs: Date.now() - 21 * 3600_000 });
  fail = true;
  const b = await s.provision(scope);
  assert.equal(
    fake.createdCount(scopeName()),
    1,
    "a failed checkpoint must abort the rotation, never terminate the box",
  );
  assert.equal((await s.run(b, "cat keep.txt")).stdout, "must not vanish\n");
  fail = false;
  const c = await s.provision(scope);
  assert.equal(fake.createdCount(scopeName()), 2, "rotation resumes once checkpoints recover");
  assert.equal(await s.readFile(c, "keep.txt"), "must not vanish\n");
});

test("reapDeepIdle spares a box running a detached background job", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const h = await s.provision(scope);
  assert.ok(supportsProcessSessions(s));
  if (!supportsProcessSessions(s)) return;
  await s.startProcess(h, "sleep 3");
  await s.teardown(h);
  await store.merge(scope, { lastActivityMs: Date.now() - 7 * 3600_000 });
  const r = await s.reapDeepIdle!(72 * 3600_000);
  assert.equal(r.reaped, 0, "a live detached process keeps the box out of the reaper's hands");
  assert.equal(fake.current(scopeName())?.state, "running");
});

test("unhydrated named homes are refused before adoption and never overwrite checkpoints", async () => {
  await fake.client.create({ name: scopeName() });
  const counting = instrumentedSnapshotStore();
  const s = make({ snapshots: counting.store });
  await assert.rejects(s.provision(scope), /never finished hydrating/);
  assert.equal(counting.puts(), 0);
  assert.equal(fake.current(scopeName())?.state, "running");
});

test("rotation aborts and keeps the old box when terminating it fails", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const a = await s.provision(scope);
  await s.writeFile(a, "keep.txt", "still here\n");
  await s.teardown(a);
  await store.merge(scope, { createdAtMs: Date.now() - 21 * 3600_000 });
  fake.failTerminateOnce();
  const b = await s.provision(scope);
  assert.equal(fake.createdCount(scopeName()), 1, "a failed terminate must not orphan a live box into a name conflict");
  assert.equal((await s.run(b, "cat keep.txt")).stdout, "still here\n");
  const c = await s.provision(scope);
  assert.equal(
    fake.createdCount(scopeName()),
    1,
    "the rotation hold keeps the scope on the old box instead of thrashing",
  );
  assert.equal(await s.readFile(c, "keep.txt"), "still here\n");
});

test("portable homes larger than the file chunk size export and restore through chunked transfers", async () => {
  const s = make({ fileChunkBytes: 8 * 1024 });
  const big = Buffer.alloc(50 * 1024 + 7);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 256;
  await seedPortableHome(s, { "big.bin": big });
  const b = await s.provision(scope);
  const back = await s.readFileBytes(b, "big.bin");
  assert.ok(back && Buffer.from(back).equals(big), "chunked snapshot + hydrate round-trips the exact bytes");
});

test("teardown of a box the turn never used skips the checkpoint only while the stored home is clean", async () => {
  let checkpoints = 0;
  let fail = false;
  const client = checkpointing(async (snapshot) => {
    if (fail) throw new Error("provider checkpoint unavailable");
    checkpoints++;
    return snapshot();
  });
  const store = testMap<StoredModalSandbox>();
  const s = make({ store, client, nativeSnapshotIntervalMs: 0 });
  await s.teardown(await s.provision(scope), { homeUnchanged: true });
  assert.equal(checkpoints, 1, "a home that was never checkpointed is saved even by an unused turn");
  await s.teardown(await s.provision(scope), { homeUnchanged: true });
  assert.equal(checkpoints, 1, "a clean home is not re-saved by an unused turn");
  fail = true;
  await s.teardown(await s.provision(scope));
  assert.equal(checkpoints, 1);
  assert.equal((await store.get(scope))?.homeDirty, true, "a used turn whose checkpoint failed leaves the home dirty");
  fail = false;
  await s.teardown(await s.provision(scope), { homeUnchanged: true });
  assert.equal(checkpoints, 2, "the next unused turn catches up the missed checkpoint");
  assert.equal((await store.get(scope))?.homeDirty, false);
});

test("native checkpoints restore across rotation and core restarts without transferring a tar", async () => {
  const store = testMap<StoredModalSandbox>();
  const portable = instrumentedSnapshotStore();
  const first = make({ store, snapshots: portable.store });
  const handle = await first.provision(scope);
  await first.writeFile(handle, "uncommitted.txt", "keep me");
  await first.teardown(handle);
  const checkpoint = (await store.get(scope))?.nativeSnapshotId;
  assert.ok(checkpoint);
  assert.equal(portable.puts(), 0);
  await store.merge(scope, { createdAtMs: 0 });
  const restarted = make({ store, snapshots: portable.store });
  const next = await restarted.provision(scope);
  assert.equal(await restarted.readFile(next, "uncommitted.txt"), "keep me");
  assert.equal(portable.puts(), 0);
  assert.ok(!fake.execScripts().some((script) => script.includes("tar --null")));
  const status = await restarted.computerStatus!(scope);
  assert.equal(status.recovery?.strategy, "provider_snapshot");
  assert.ok(status.recovery?.checkpointExpiresAtMs);
});

test("native checkpoint references survive deep-idle reaping", async () => {
  const store = testMap<StoredModalSandbox>();
  const first = make({ store });
  const handle = await first.provision(scope);
  await first.writeFile(handle, "work.txt", "durable checkpoint");
  await store.merge(scope, { lastActivityMs: 1 });
  assert.equal((await first.reapDeepIdle!(1)).reaped, 1);
  assert.ok((await store.get(scope))?.nativeSnapshotId);
  const restarted = make({ store });
  const restored = await restarted.provision(scope);
  assert.equal(await restarted.readFile(restored, "work.txt"), "durable checkpoint");
});

test("expired native checkpoints block replacement without falling back to stale portable data", async () => {
  const store = testMap<StoredModalSandbox>();
  const first = make({ store });
  const handle = await first.provision(scope);
  await first.teardown(handle);
  fake.terminate(scopeName());
  await store.merge(scope, { nativeSnapshotExpiresAtMs: 1 });
  const restarted = make({ store });
  await assert.rejects(restarted.provision(scope), /checkpoint has expired/);
  assert.equal(fake.createdCount(scopeName()), 1);
  assert.match((await store.get(scope))?.recoveryError ?? "", /expired/);
});

test("native checkpoint failure preserves the previous reference and keeps the source running", async () => {
  const store = testMap<StoredModalSandbox>();
  let fail = false;
  const wrapped = checkpointing(async (snapshot) => {
    if (fail) throw new Error("provider checkpoint unavailable");
    return snapshot();
  });
  const first = make({ store, client: wrapped, rotationHoldMs: 0 });
  const handle = await first.provision(scope);
  await first.teardown(handle);
  const checkpoint = (await store.get(scope))?.nativeSnapshotId;
  fail = true;
  await store.merge(scope, { createdAtMs: 0 });
  await first.provision(scope);
  assert.equal(fake.createdCount(scopeName()), 1);
  assert.equal((await store.get(scope))?.nativeSnapshotId, checkpoint);
  assert.match((await store.get(scope))?.recoveryError ?? "", /unavailable/);
});

test("maintenance refreshes the checkpoint of an active home", async () => {
  const store = testMap<StoredModalSandbox>();
  const first = make({ store });
  const handle = await first.provision(scope);
  await first.teardown(handle);
  const initial = (await store.get(scope))?.nativeSnapshotId;
  assert.ok(initial);
  await store.merge(scope, { lastSnapshotMs: 1 });
  await first.writeFile(handle, "background.txt", "new background output");
  await first.reapDeepIdle!(3600_000);
  assert.notEqual((await store.get(scope))?.nativeSnapshotId, initial);
  fake.terminate(scopeName());
  const restarted = make({ store });
  const recovered = await restarted.provision(scope);
  assert.equal(await restarted.readFile(recovered, "background.txt"), "new background output");
});

test("a late checkpoint from another core cannot replace a newer committed checkpoint", async () => {
  const store = testMap<StoredModalSandbox>();
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls = 0;
  const client = checkpointing(async (snapshot) => {
    const checkpoint = await snapshot();
    if (++calls === 1) {
      started();
      await wait;
    }
    return checkpoint;
  });
  const first = make({ store, client });
  const second = make({ store, client });
  const one = await first.provision(scope);
  const two = await second.provision(scope);
  const older = first.teardown(one);
  await entered;
  await store.merge(scope, { lastSnapshotAttemptMs: 1 });
  await second.teardown(two);
  const newest = (await store.get(scope))?.nativeSnapshotId;
  release();
  await older;
  assert.equal((await store.get(scope))?.nativeSnapshotId, newest);
  assert.equal((await store.get(scope))?.snapshotGeneration, 2);
});

test("maintenance checkpoints an idle scope with a live background job without reaping it", async () => {
  const store = testMap<StoredModalSandbox>();
  const first = make({ store, client: fake.client });
  const handle = await first.provision(scope);
  assert.ok(supportsProcessSessions(first));
  if (!supportsProcessSessions(first)) return;
  await first.startProcess(handle, "sleep 5");
  await first.teardown(handle);
  const checkpoint = (await store.get(scope))?.nativeSnapshotId;
  await first.writeFile(handle, "background.txt", "new output");
  await store.merge(scope, { lastActivityMs: Date.now() - 7 * 3600_000, lastSnapshotMs: 1 });
  const result = await first.reapDeepIdle!(72 * 3600_000);
  assert.equal(result.reaped, 0);
  assert.equal(fake.current(scopeName())?.state, "running");
  assert.notEqual((await store.get(scope))?.nativeSnapshotId, checkpoint);
});

test("interrupted hydration cannot expose a partially restored home through stored adoption", async () => {
  const store = testMap<StoredModalSandbox>();
  const first = make({ store });
  const handle = await first.provision(scope);
  await first.writeFile(handle, "working.txt", "do not overwrite");
  await store.merge(scope, { hydrationPending: true });
  const restarted = make({ store });
  await assert.rejects(restarted.provision(scope), /hydration was interrupted/);
  assert.equal(fake.createdCount(scopeName()), 1);
  const status = await restarted.computerStatus!(scope);
  assert.match(status.recovery?.error ?? "", /computer restart/);
  assert.equal((await store.get(scope))?.hydrationPending, true);
});

test("explicit restart of interrupted hydration retains the checkpoint and retries it", async () => {
  const store = testMap<StoredModalSandbox>();
  const first = make({ store });
  const handle = await first.provision(scope);
  await first.writeFile(handle, "working.txt", "last complete checkpoint");
  await first.teardown(handle);
  const checkpoint = (await store.get(scope))!.nativeSnapshotId;
  await first.writeFile(handle, "working.txt", "incomplete replacement content");
  await store.merge(scope, { hydrationPending: true });
  const restarted = make({ store });
  await restarted.restartComputer!(scope);
  assert.equal((await store.get(scope))!.nativeSnapshotId, checkpoint);
  const restored = await restarted.provision(scope);
  assert.equal(await restarted.readFile(restored, "working.txt"), "last complete checkpoint");
});

for (const path of ["stored", "name-conflict"] as const) {
  test(`unhydrated homes cannot enter through ${path} adoption`, async () => {
    const session = await fake.client.create({ name: scopeName() });
    const store = testMap<StoredModalSandbox>();
    if (path === "stored") await store.put(scope, { sandboxId: session.sandboxId, createdAtMs: Date.now() });
    let first = true;
    const client = {
      ...fake.client,
      async fromName(name: string) {
        if (path === "name-conflict" && first) {
          first = false;
          return null;
        }
        return fake.client.fromName(name);
      },
    };
    const backend = make({ store, client });
    await assert.rejects(backend.provision(scope), /never finished hydrating/);
    assert.equal(fake.current(scopeName())?.state, "running");
    assert.equal(fake.createdCount(scopeName()), 1);
  });
}

test("destroyScope deletes expired native state without provisioning and retains metadata on failure", async () => {
  const store = testMap<StoredModalSandbox>();
  const record: StoredModalSandbox = {
    sandboxId: "expired-machine",
    createdAtMs: 0,
    nativeSnapshotId: "expired-checkpoint",
    nativeSnapshotExpiresAtMs: 1,
    hydrationPending: true,
  };
  await store.put(scope, record);
  const deleted: string[] = [];
  let fail = true;
  const backend = make({
    store,
    client: {
      ...fake.client,
      async create() {
        throw new Error("must not provision");
      },
      async fromId() {
        throw new Error("must not reconnect");
      },
      async fromName() {
        throw new Error("must not discover");
      },
      async terminate(id: string) {
        deleted.push(id);
        if (fail) throw new Error("provider temporarily unavailable");
        throw new ModalSandboxGoneError(id, "already gone");
      },
    },
  });
  await assert.rejects(backend.destroyScope!(scope), /temporarily unavailable/);
  assert.deepEqual(await store.get(scope), record);
  fail = false;
  await backend.destroyScope!(scope);
  await backend.destroyScope!(scope);
  assert.equal(await store.get(scope), null);
  assert.deepEqual(deleted, ["expired-machine", "expired-machine"]);
});

test("destroyScope clears a live Modal session cache after deleting its stored machine", async () => {
  const store = testMap<StoredModalSandbox>();
  const backend = make({ store });
  const first = await backend.provision(scope);
  const firstId = (await store.get(scope))!.sandboxId;
  await backend.destroyScope!(scope);
  assert.equal(await store.get(scope), null);
  const second = await backend.provision(scope);
  assert.equal(second.coldStart, true);
  assert.notEqual((await store.get(scope))!.sandboxId, firstId);
  assert.equal(fake.createdCount(first.id), 2);
});

test("repeated destroy teardown never targets an unrelated default scope", async () => {
  const store = testMap<StoredModalSandbox>();
  const backend = make({ store });
  await backend.provision("default");
  const defaultRecord = await store.get("default");
  assert.ok(defaultRecord);
  const handle = await backend.provision(scope);
  await backend.teardown(handle, { destroy: true });
  await backend.teardown(handle, { destroy: true });
  assert.deepEqual(await store.get("default"), defaultRecord);
  assert.equal(await store.get(scope), null);
});

test("warm commands and process controls do not wait for a checkpoint", { timeout: 10000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = make({
    store: testMap<StoredModalSandbox>(),
    client: checkpointing(async (snapshot) => {
      entered.resolve();
      await release.promise;
      return snapshot();
    }),
  });
  const handle = await s.provision(scope);
  await s.writeFile(handle, "keep.txt", "before snapshot");
  const saving = s.teardown(handle);
  try {
    await entered.promise;
    assert.equal((await s.run(handle, "echo responsive")).stdout.trim(), "responsive");
    assert.equal(await s.readFile(handle, "keep.txt"), "before snapshot");
    assert.ok(supportsProcessSessions(s));
    assert.deepEqual(await s.listProcesses(handle), []);
  } finally {
    release.resolve();
    await saving;
  }
});

test("ordinary calls never rotate an aged warm sandbox", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store, rotateAfterMs: 1 });
  const handle = await s.provision(scope);
  await store.merge(scope, { createdAtMs: 0 });
  const id = (await store.get(scope))!.sandboxId;
  await s.run(handle, "echo same machine");
  await s.writeFile(handle, "keep.txt", "same machine");
  assert.equal((await store.get(scope))!.sandboxId, id);
  assert.equal(fake.createdCount(scopeName()), 1);
  await s.provision(scope);
  assert.notEqual((await store.get(scope))!.sandboxId, id);
});

test("checkpoint writers from separate cores share the durable lifecycle lock", { timeout: 10000 }, async () => {
  const store = testMap<StoredModalSandbox>();
  const advisoryLock = testAdvisoryLock();
  const counting = instrumentedSnapshotStore();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let writers = 0;
  let maximum = 0;
  const snapshots = {
    ...counting.store,
    createUpload: async (id: string) => {
      writers++;
      maximum = Math.max(maximum, writers);
      const upload = await counting.store.createUpload(id);
      return {
        ...upload,
        complete: async () => {
          await upload.complete();
          writers--;
        },
      };
    },
  };
  const client = checkpointing(async (snapshot) => {
    writers++;
    maximum = Math.max(maximum, writers);
    entered.resolve();
    await release.promise;
    writers--;
    return snapshot();
  });
  const first = make({ store, snapshots, advisoryLock, client });
  const second = make({ store, snapshots, advisoryLock, client });
  const a = await first.provision(scope);
  const b = await second.provision(scope);
  const saving = first.teardown(a);
  await entered.promise;
  const exporting = second.persistHomeSnapshot!(scope);
  try {
    assert.equal((await second.run(b, "echo second core")).stdout.trim(), "second core");
    await Promise.race([exporting, new Promise((resolve) => setTimeout(resolve, 200))]);
  } finally {
    release.resolve();
    await Promise.all([saving, exporting]);
  }
  assert.equal(maximum, 1);
  assert.equal(counting.puts(), 1);
  assert.ok((await store.get(scope))?.nativeSnapshotId);
});

test("failed native checkpoints wait for the interval across cleanup and maintenance", async () => {
  const store = testMap<StoredModalSandbox>();
  let attempts = 0;
  let fail = false;
  const client = checkpointing(async (snapshot) => {
    attempts++;
    if (fail) throw new Error("Timeout expired");
    return snapshot();
  });
  const s = make({ store, client });
  const h = await s.provision(scope);
  await s.teardown(h);
  const saved = (await store.get(scope))!.nativeSnapshotId;
  fail = true;
  await store.merge(scope, { lastSnapshotMs: 1, lastSnapshotAttemptMs: 1 });
  await s.teardown(h);
  assert.equal(attempts, 2);
  await s.teardown(h);
  await s.reapDeepIdle!(6 * 3600_000);
  assert.equal(attempts, 2);
  const restarted = make({ store, client });
  await restarted.reapDeepIdle!(6 * 3600_000);
  assert.equal(attempts, 2);
  assert.equal((await store.get(scope))!.nativeSnapshotId, saved);
  assert.equal((await store.get(scope))!.recoveryError, "Timeout expired");
  await store.merge(scope, { lastSnapshotAttemptMs: 1 });
  await s.teardown(h);
  assert.equal(attempts, 3);
});

test("a live sandbox that lost its hydration marker reports the refused checkpoint once", async () => {
  const codes: string[] = [];
  const s = make({ snapshotIntervalMs: 1, onError: (e: { code: string }) => codes.push(e.code) });
  await s.run(await s.provision(scope), "rm -f ~/.qm-hydrated");
  for (const wait of [5, 5, 5]) await sleep(wait).then(() => s.reapDeepIdle!(72 * 3600_000));
  assert.deepEqual(codes, ["periodic_snapshot_failed"]);
});

test("a write landing during a deep-idle checkpoint keeps the sandbox running", { timeout: 10000 }, async () => {
  const store = testMap<StoredModalSandbox>();
  const advisoryLock = testAdvisoryLock();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let block = false;
  const client = checkpointing(async (snapshot) => {
    const checkpoint = await snapshot();
    if (block) {
      entered.resolve();
      await release.promise;
    }
    return checkpoint;
  });
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const first = make({ store, client, advisoryLock });
    const second = make({ store, client, advisoryLock });
    const one = await first.provision(scope);
    const two = await second.provision(scope);
    await first.teardown(one);
    mock.timers.tick(7 * 3600_000);
    block = true;
    const reaping = first.reapDeepIdle!(6 * 3600_000);
    await entered.promise;
    try {
      await second.writeFile(two, "after-checkpoint.txt", "must survive");
    } finally {
      release.resolve();
    }
    assert.equal((await reaping).reaped, 0);
    assert.equal(fake.current(scopeName())?.state, "running");
    assert.equal(await second.readFile(two, "after-checkpoint.txt"), "must survive");
    assert.equal(fake.createdCount(scopeName()), 1);
  } finally {
    mock.timers.reset();
  }
});

test(
  "concurrent commands on one scope hold no Postgres session connection while they run",
  { timeout: 15000 },
  async () => {
    const sessions = testCountedAdvisoryLock();
    const parallel = 8;
    let running = 0;
    const allRunning = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const client = gatedCommands("parallel-subagent", gate.promise, () => {
      if (++running === parallel) allRunning.resolve();
    });
    const s = make({ client, advisoryLock: sessions.lock });
    try {
      const h = await s.provision(scope);
      const runs = Array.from({ length: parallel }, (_, i) => s.run(h, `echo parallel-subagent ${i}`));
      try {
        await allRunning.promise;
        assert.equal(sessions.held(), 0);
      } finally {
        gate.resolve();
      }
      const outputs = await Promise.all(runs);
      assert.deepEqual(
        outputs.map((r) => r.stdout.trim()),
        Array.from({ length: parallel }, (_, i) => `parallel-subagent ${i}`),
      );
    } finally {
      await sessions.close();
    }
  },
);

test("the deep-idle reaper spares a sandbox in the middle of a long command", { timeout: 10000 }, async () => {
  const store = testMap<StoredModalSandbox>();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const s = make({ store, client: gatedCommands("long-build", gate.promise, () => entered.resolve()) });
  mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  try {
    const h = await s.provision(scope);
    await s.teardown(h);
    const building = s.run(h, "echo long-build");
    await entered.promise;
    const fresh = async (): Promise<boolean> => Date.now() - (await store.get(scope))!.lastActivityMs! <= 10 * 60_000;
    for (let minute = 0; minute < 60; minute += 5) {
      mock.timers.tick(5 * 60_000);
      for (let attempt = 0; attempt < 100 && !(await fresh()); attempt++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(await fresh(), "the running command keeps the activity fresh");
    }
    assert.equal((await s.reapDeepIdle!(1)).reaped, 0);
    assert.equal(fake.current(scopeName())?.state, "running");
    gate.resolve();
    assert.equal((await building).stdout.trim(), "long-build");
  } finally {
    gate.resolve();
    mock.timers.reset();
  }
});

test("turn env reaches commands through the exec env parameter, never as inlined exports", async () => {
  const h = await sandbox.provision(scope, { env: { MY_TOKEN: "hunter2" } });
  const r = await sandbox.run(h, "echo TOKEN=$MY_TOKEN");
  assert.match(r.stdout, /TOKEN=hunter2/);
  assert.ok(!fake.execScripts().some((script) => script.includes("hunter2")));
});

test("scope and scratch sandboxes carry ownership tags", async () => {
  const h = await sandbox.provision(scope);
  assert.deepEqual(fake.tagsOf(fake.current(h.id)!.sandboxId), {
    "qm-org": orgId(),
    "qm-prefix": "qmt",
    "qm-kind": "scope",
  });
  const scratch = await sandbox.provision(scope, { scratch: { key: "worker-1" } });
  const scratchIds: string[] = [];
  for await (const id of fake.client.listRunning!({ "qm-kind": "scratch" })) scratchIds.push(id);
  assert.equal(scratchIds.length, 1);
  assert.deepEqual(fake.tagsOf(scratchIds[0]!), { "qm-org": orgId(), "qm-prefix": "qmt", "qm-kind": "scratch" });
  await sandbox.teardown(scratch);
});

test("a near-expiry checkpoint of a reaped scope is renewed before Modal deletes it", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  const handle = await s.provision(scope);
  await s.writeFile(handle, "work.txt", "idle for a month");
  await store.merge(scope, { lastActivityMs: 1 });
  assert.equal((await s.reapDeepIdle!(1)).reaped, 1);
  const parked = (await store.get(scope))!;
  assert.ok(parked.nativeSnapshotId);
  const day = 24 * 3600_000;
  await store.merge(scope, { nativeSnapshotExpiresAtMs: Date.now() + 20 * day, lastSnapshotMs: Date.now() - 10 * day });
  await s.reapDeepIdle!(1);
  assert.equal((await store.get(scope))!.nativeSnapshotId, parked.nativeSnapshotId, "far from expiry: untouched");
  await store.merge(scope, { nativeSnapshotExpiresAtMs: Date.now() + 3600_000, lastSnapshotMs: Date.now() - 29 * day });
  await s.reapDeepIdle!(1);
  const renewed = (await store.get(scope))!;
  assert.notEqual(renewed.nativeSnapshotId, parked.nativeSnapshotId);
  assert.ok(renewed.nativeSnapshotExpiresAtMs! > Date.now() + 29 * day);
  assert.equal(renewed.lastActivityMs, 1, "renewal is maintenance, not user activity");
  assert.equal(renewed.hydrationPending, false);
  assert.equal(fake.current(scopeName()), null, "the renewal sandbox is terminated again");
  assert.equal(fake.runningCount(), 0);
  const restarted = make({ store });
  const restored = await restarted.provision(scope);
  assert.equal(await restarted.readFile(restored, "work.txt"), "idle for a month");
});

test("checkpoint renewal skips expired and short-lived checkpoints instead of looping", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store });
  await s.provision(scope);
  await store.merge(scope, { lastActivityMs: 1 });
  await s.reapDeepIdle!(1);
  const parked = (await store.get(scope))!;
  await store.merge(scope, { nativeSnapshotExpiresAtMs: Date.now() + 40_000, lastSnapshotMs: Date.now() - 20_000 });
  await s.reapDeepIdle!(1);
  assert.equal((await store.get(scope))!.nativeSnapshotId, parked.nativeSnapshotId, "still in the first half-life");
  await store.merge(scope, { nativeSnapshotExpiresAtMs: 1 });
  await s.reapDeepIdle!(1);
  assert.equal((await store.get(scope))!.nativeSnapshotId, parked.nativeSnapshotId, "expired: nothing to renew");
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("a sandbox approaching Modal's lifetime limit is checkpointed and retired even while busy", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store, client: { ...fake.client, lifetimeMs: 24 * 3600_000 } });
  const handle = await s.provision(scope);
  await s.writeFile(handle, "job.txt", "in flight");
  assert.ok(supportsProcessSessions(s));
  if (!supportsProcessSessions(s)) return;
  await s.startProcess(handle, "sleep 30");
  assert.equal((await s.reapDeepIdle!(72 * 3600_000)).reaped, 0, "a fresh busy sandbox is left alone");
  await store.merge(scope, { expiresAtMs: Date.now() + 60_000 });
  assert.equal((await s.reapDeepIdle!(72 * 3600_000)).reaped, 1);
  assert.equal(fake.current(scopeName()), null);
  assert.ok((await store.get(scope))!.nativeSnapshotId);
  const next = await s.provision(scope);
  assert.equal(await s.readFile(next, "job.txt"), "in flight");
  assert.ok((await store.get(scope))!.expiresAtMs! > Date.now() + 23 * 3600_000);
});

test("untracked scope sandboxes are terminated after a grace period while scratch and other deployments are kept", async () => {
  const store = testMap<StoredModalSandbox>();
  const s = make({ store, orphanGraceMs: 40 });
  const handle = await s.provision(scope);
  const tracked = fake.current(handle.id)!.sandboxId;
  const orphan = fake.createUntracked({ "qm-org": orgId(), "qm-prefix": "qmt", "qm-kind": "scope" });
  const scratch = fake.createUntracked({ "qm-org": orgId(), "qm-prefix": "qmt", "qm-kind": "scratch" });
  const foreign = fake.createUntracked({ "qm-org": orgId(), "qm-prefix": "other", "qm-kind": "scope" });
  assert.equal((await s.reapDeepIdle!(72 * 3600_000)).reaped, 0, "first sighting starts the grace period");
  assert.equal(fake.runningCount(), 4);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await s.reapDeepIdle!(72 * 3600_000)).reaped, 1);
  const running = new Set<string>();
  for await (const id of fake.client.listRunning!({})) running.add(id);
  assert.deepEqual(running, new Set([tracked, scratch, foreign]));
  assert.equal(running.has(orphan), false);
});

test("forced scratch destruction surfaces failure and retries the same live session", async () => {
  const handle = await sandbox.provision(scope, { scratch: { key: "destroy-retry" } });
  fake.failTerminateOnce();
  await assert.rejects(sandbox.teardown(handle, { destroy: true }));
  assert.equal(fake.runningCount(), 1);
  await sandbox.teardown(handle, { destroy: true });
  assert.equal(fake.runningCount(), 0);
});

test("released scratch handles cannot recreate a persistent sandbox", async () => {
  const handle = await sandbox.provision(scope, { scratch: { key: "released-handle" } });
  await sandbox.teardown(handle, { destroy: true });
  await assert.rejects(sandbox.run(handle, "true"), /handle has been released/);
});

test("a computer's memory size reaches every Modal create, and a resize restart recreates at once or keeps the old size", async () => {
  const sizes: Array<number | undefined> = [];
  const s = make({
    client: {
      ...fake.client,
      create: async (options: Parameters<ModalClient["create"]>[0]) => {
        sizes.push(options.memoryGb);
        if (options.memoryGb === 999) throw new Error("memory exceeds the largest worker");
        return fake.client.create(options);
      },
    },
  });
  const h = await s.provision(scope, { memoryGb: 4 });
  fake.terminate(h.id);
  assert.equal((await s.run(h, "true")).code, 0);
  await s.restartComputer!(scope, 8);
  await assert.rejects(s.restartComputer!(scope, 999), /largest worker/);
  assert.equal((await s.run(h, "true")).code, 0);
  assert.deepEqual(sizes, [4, 4, 8, 999, 8]);
  assert.equal(s.profile.sizesMemory, true);
});

test("a computer's chosen image reaches every Modal create for it, including a resize restart", async () => {
  const images: unknown[] = [];
  const s = make({
    imageFor: async (id: string) => (id === scope ? "toolchain" : undefined),
    client: {
      ...fake.client,
      create: async (options: Parameters<ModalClient["create"]>[0]) => {
        images.push(options.image);
        return fake.client.create(options);
      },
    },
  });
  await s.provision(scope);
  await s.restartComputer!(scope, 8);
  await s.provision(scopeId("personal", "other"));
  assert.deepEqual(images, ["toolchain", "toolchain", undefined]);
});
