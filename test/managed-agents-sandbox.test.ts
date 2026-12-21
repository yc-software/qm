import { test, after, beforeEach, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollProcess } from "../src/sandbox/process-poll.ts";
import {
  createManagedAgentsSandbox,
  QM_TEMPLATE_TOOLS,
  type StoredManagedAgentsSandbox,
} from "../src/sandbox/managed-agents-sandbox.ts";
import { managedAgentsSessionState, ManagedAgentsHitlRejectedError } from "../src/sandbox/managed-agents-client.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";
import type { HomeSnapshotStore } from "../src/sandbox/home-snapshot.ts";
import { supportsProcessSessions } from "../src/sandbox/sandbox.ts";
import { type DurableMap } from "../src/persistence/durable-map.ts";
import { scopeId } from "../src/types.ts";
import { prepareExecutionFiles } from "../src/credentials/execute-files.ts";
import { installFakeManagedAgents, type FakeManagedAgents } from "./support/fake-managed-agents.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { assertJobResume, instrumentedSnapshotStore, testSnapshotStore } from "./support/snapshot-stores.ts";
import { testMap } from "./support/test-database.ts";

let fake: FakeManagedAgents;
let sandbox: Sandbox;
const scope = scopeId("personal", "tester");
const scopeName = (): string => sandboxScopeName("qmt", scope);

function make(extra: Record<string, unknown> = {}): Sandbox {
  return createManagedAgentsSandbox({
    snapshots: testSnapshotStore(),
    store: testMap(),
    client: fake.client,
    namePrefix: "qmt",
    ...extra,
  });
}

beforeEach(() => {
  fake = installFakeManagedAgents();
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

test("one session per scope is reused across provisions", async () => {
  const first = await sandbox.provision(scope);
  await sandbox.teardown(first, { keepWarm: true });
  const second = await sandbox.provision(scope);
  assert.equal(second.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("the session is named after the scope so an operator can find it", async () => {
  await sandbox.provision(scope);
  const current = fake.current(scopeName());
  assert.ok(current, "expected a session registered under the scope name");
  assert.ok(scopeName().length <= 64, "Managed Agents caps session names at 64 characters");
  assert.doesNotMatch(scopeName(), /^[0-9a-f]{8}-[0-9a-f]{4}-/, "Managed Agents rejects UUID-shaped session names");
});

test("teardown captures a provider checkpoint before pausing", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ snapshots: undefined, store });
  const h = await sandbox.provision(scope);
  await sandbox.run(h, "echo hi > kept.txt");
  await sandbox.teardown(h);
  const calls = fake.checkpointCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.label, "qm teardown");
  assert.equal(calls[0]?.sessionId, fake.current(scopeName())?.sessionId);
  const stored = await store.get(scope);
  assert.equal(stored?.checkpointId, calls[0]?.checkpointId);
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.recovery?.checkpointId, stored?.checkpointId);
  assert.equal(status.lifecycleState, "paused");
  assert.equal(fake.pauseCalls().length, 1);
});

test("restart rolls a paused session back to its checkpoint without resuming the old microVM", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  const restored: string[] = [];
  sandbox = make({
    snapshots: undefined,
    store,
    onError: (e: { code: string }) => {
      if (e.code === "checkpoint_restored") restored.push(e.code);
    },
  });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  const before = await store.get(scope);
  assert.ok(before?.checkpointId);
  assert.equal(before.preservationState, "paused");
  const resumes = fake.resumeCalls().length;
  const disconnects = fake.guestDisconnects().length;
  await sandbox.restartComputer!(scope);
  const after = await store.get(scope);
  assert.equal(after?.sessionId, before.sessionId);
  assert.notEqual(after?.sandboxId, before.sandboxId);
  assert.equal(after?.preservationState, "running");
  assert.equal(after?.checkpointId, before.checkpointId);
  assert.deepEqual(fake.rollbackCalls(), [{ sessionId: before.sessionId, checkpointId: before.checkpointId }]);
  assert.equal(fake.resumeCalls().length, resumes);
  assert.equal(fake.guestDisconnects().length, disconnects);
  assert.equal(fake.createdCount(scopeName()), 1);
  assert.deepEqual(restored, ["checkpoint_restored"]);
  const again = await sandbox.provision(scope);
  assert.equal(again.coldStart, false);
  assert.equal(fake.current(scopeName())?.sandboxId, after?.sandboxId);
});

test("restart drops a warm guest's port-forward before rolling back", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ snapshots: undefined, store });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h, { keepWarm: true });
  const disconnects = fake.guestDisconnects().length;
  await sandbox.restartComputer!(scope);
  assert.equal(fake.guestDisconnects().length, disconnects + 1);
  assert.equal(fake.rollbackCalls().length, 1);
  assert.equal((await store.get(scope))?.preservationState, "running");
});

test("restart without a checkpoint does not call rollback", async () => {
  sandbox = make({ snapshots: undefined });
  await sandbox.provision(scope);
  await assert.rejects(() => sandbox.restartComputer!(scope), /no checkpoint to restore/);
  assert.equal(fake.rollbackCalls().length, 0);
});

test("a failed rollback keeps the stored sandbox and the same session", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ snapshots: undefined, store });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  const before = await store.get(scope);
  fake.failNextRollback(scopeName());
  await assert.rejects(() => sandbox.restartComputer!(scope), /rollback/);
  assert.equal((await store.get(scope))?.sandboxId, before?.sandboxId);
  assert.equal(fake.rollbackCalls().length, 0);
  const again = await sandbox.provision(scope);
  assert.equal(again.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("a checkpoint failure is recorded and the session still pauses", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ snapshots: undefined, store });
  const h = await sandbox.provision(scope);
  fake.failNextCheckpoint(scopeName());
  await sandbox.teardown(h);
  assert.equal(fake.checkpointCalls().length, 0);
  assert.equal(fake.pauseCalls().length, 1);
  assert.equal(fake.current(scopeName())?.state, "paused");
  const status = await sandbox.computerStatus!(scope);
  assert.match(status.recovery?.error ?? "", /create checkpoint/);
});

test("checkpoint capture is throttled across a pause and resume", async () => {
  sandbox = make({ snapshots: undefined });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  const again = await sandbox.provision(scope);
  await sandbox.teardown(again);
  assert.equal(fake.checkpointCalls().length, 1);
});

test("a newer checkpoint replaces the previous one", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ snapshots: undefined, store, snapshotIntervalMs: -1 });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  const first = (await store.get(scope))?.checkpointId;
  const again = await sandbox.provision(scope);
  await sandbox.teardown(again);
  const second = (await store.get(scope))?.checkpointId;
  assert.ok(first);
  assert.ok(second);
  assert.notEqual(first, second);
  assert.deepEqual(fake.deletedCheckpoints(), [first]);
  assert.deepEqual((await store.get(scope))?.pendingCheckpointDeletes ?? [], []);
});

test("a failed checkpoint delete is remembered and retried without another capture", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  const fast = make({ snapshots: undefined, store, snapshotIntervalMs: -1 });
  const h = await fast.provision(scope);
  await fast.teardown(h);
  const first = (await store.get(scope))?.checkpointId;
  assert.ok(first);
  fake.failNextCheckpointDelete(scopeName());
  const again = await fast.provision(scope);
  await fast.teardown(again);
  assert.deepEqual((await store.get(scope))?.pendingCheckpointDeletes, [first]);
  assert.deepEqual(fake.deletedCheckpoints(), []);

  const slow = make({ snapshots: undefined, store });
  const resumed = await slow.provision(scope);
  const captures = fake.checkpointCalls().length;
  await slow.teardown(resumed, { homeUnchanged: true });
  assert.equal(fake.checkpointCalls().length, captures);
  assert.deepEqual(fake.deletedCheckpoints(), [first]);
  assert.deepEqual((await store.get(scope))?.pendingCheckpointDeletes ?? [], []);
});

test("with a home backup store, teardown backs up the home and takes no checkpoint", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ store });
  const h = await sandbox.provision(scope);
  await sandbox.run(h, "echo hi > ~/kept.txt");
  await sandbox.teardown(h);
  assert.equal(fake.checkpointCalls().length, 0);
  assert.equal((await store.get(scope))?.homeDirty, false);
  assert.equal(fake.pauseCalls().length, 1);
});

test("with a home backup store, restart backs up the home and replaces the session at the new size", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ store });
  const h = await sandbox.provision(scope, { size: { memoryGb: 2 } });
  assert.equal(fake.current(scopeName())?.sizeSlug, "mars-2vcpu-2gb");
  await sandbox.run(h, "echo before > ~/kept.txt");
  await sandbox.teardown(h, { keepWarm: true });
  await sandbox.run(h, "echo after > ~/kept.txt");
  const before = await store.get(scope);
  await sandbox.restartComputer!(scope, { memoryGb: 6 });
  assert.equal(fake.rollbackCalls().length, 0);
  assert.equal((await store.get(scope))?.checkpointId, undefined);
  const again = await sandbox.provision(scope, { size: { memoryGb: 6 } });
  assert.equal(fake.createdCount(scopeName()), 2);
  assert.equal(fake.current(scopeName())?.sizeSlug, "mars-4vcpu-8gb");
  assert.notEqual((await store.get(scope))?.sessionId, before?.sessionId);
  assert.equal(again.coldStart, false);
  assert.equal((await sandbox.run(again, "cat ~/kept.txt")).stdout.trim(), "after");
});

test("an interrupted job creation resumes without replacing the computer", () =>
  assertJobResume(testMap<StoredManagedAgentsSandbox>(), make));

test("a surviving partial restore is discarded without saving before provisioning retries", async () => {
  const store = testMap<StoredManagedAgentsSandbox>();
  const flaky = instrumentedSnapshotStore();
  const options = {
    store,
    snapshots: flaky.store,
    client: {
      ...fake.client,
      kill: async () => {
        throw new Error("cleanup failed");
      },
    },
  };
  flaky.failReads(true);
  await assert.rejects(make(options).provision(scope), /hydration failed/);
  flaky.failReads(false);
  const restarted = make(options);
  await assert.rejects(restarted.provision(scope), /cleanup failed/);
  await assert.rejects(restarted.persistHomeSnapshot!(scope), /cleanup failed/);
  const retry = make({ store, snapshots: flaky.store });
  assert.equal((await retry.provision(scope)).coldStart, true);
  assert.equal((await store.get(scope))?.hydrationPending, undefined);
  assert.equal(flaky.puts(), 0);
});

test("a failed home snapshot is reported once and waits out the interval before it retries", async () => {
  const uploads: number[] = [];
  const failures: string[] = [];
  const snapshots: HomeSnapshotStore = {
    open: async () => null,
    createUpload: async () => {
      uploads.push(1);
      throw new Error("snapshot upload failed");
    },
  };
  sandbox = make({ snapshots, onError: (e: { code: string }) => failures.push(e.code) });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  const again = await sandbox.provision(scope);
  await sandbox.teardown(again);
  assert.equal(fake.checkpointCalls().length, 0);
  assert.equal(uploads.length, 1);
  assert.deepEqual(failures, ["teardown_snapshot_failed"]);
});

test("teardown pauses the session and the next provision resumes it", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.run(h, "echo hi > kept.txt");
  await sandbox.teardown(h);
  assert.deepEqual(fake.pauseCalls().length, 1);
  assert.equal(fake.current(scopeName())?.state, "paused");

  const again = await sandbox.provision(scope);
  assert.equal(fake.resumeCalls().length, 1);
  const r = await sandbox.run(again, "cat kept.txt");
  assert.match(r.stdout, /hi/);
  assert.equal(fake.createdCount(scopeName()), 1);
});

test("resuming a session whose pause failed clears the stale pause error", async () => {
  const store = testMap<StoredManagedAgentsSandbox>();
  const create = async (options: Parameters<typeof fake.client.create>[0]) => ({
    ...(await fake.client.create(options)),
    pause: async () => Promise.reject(new Error("provider pause unavailable")),
  });
  const first = make({ client: { ...fake.client, create }, store });
  for (const next of [first, make({ client: { ...fake.client, create }, store })]) {
    await assert.rejects(first.teardown(await first.provision(scope)), /pause unavailable/);
    await next.computerStatus?.(scope);
    await next.provision(scope);
    const stored = await store.get(scope);
    assert.deepEqual([stored?.preservationState, stored?.preservationError], ["running", undefined]);
  }
});

test("keepWarm teardown leaves the session running for background work", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h, { keepWarm: true });
  assert.equal(fake.pauseCalls().length, 0);
  assert.equal(fake.current(scopeName())?.state, "ready");
});

test("a lost session is re-adopted by name when the durable record is gone", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ store });
  await sandbox.provision(scope);
  const before = fake.current(scopeName());
  await store.delete(scope);

  const again = await sandbox.provision(scope);
  assert.equal(again.coldStart, false);
  assert.equal(fake.createdCount(scopeName()), 1);
  assert.equal(fake.current(scopeName())?.sessionId, before?.sessionId);
});

test("a destroyed session is replaced on the next provision", async () => {
  await sandbox.provision(scope);
  fake.destroy(scopeName());
  const again = await sandbox.provision(scope);
  assert.ok(again.id);
  assert.equal(fake.createdCount(scopeName()), 2);
});

test("destroying a scope disconnects the live guest rather than only deleting the session", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.run(h, "true");
  const live = fake.current(scopeName());
  assert.ok(live, "expected a live session before destroying the scope");
  await sandbox.destroyScope!(scope);
  assert.deepEqual(fake.guestDisconnects(), [live.sessionId]);
  assert.equal(fake.current(scopeName()), null);
});

test("a command lost mid-flight is surfaced rather than silently retried", async () => {
  const h = await sandbox.provision(scope);
  fake.loseNextCommand(scopeName());
  await assert.rejects(() => sandbox.run(h, "echo nope"), /was lost while a command was running/);
});

test("a Managed Agents approval rejection names the permissions fix", async () => {
  const h = await sandbox.provision(scope);
  fake.rejectNextCommand(scopeName());
  await assert.rejects(() => sandbox.run(h, "echo nope"), ManagedAgentsHitlRejectedError);
  await assert.rejects(() => {
    fake.rejectNextCommand(scopeName());
    return sandbox.run(h, "echo nope");
  }, /permissions to allow bash/);
});

test("files round trip through the data plane", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFile(h, "notes/a.txt", "hello managed agents");
  assert.equal(await sandbox.readFile(h, "notes/a.txt"), "hello managed agents");
  assert.equal(await sandbox.readFile(h, "notes/missing.txt"), null);
});

test("destroy removes the session and its durable record", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ store });
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h, { destroy: true });
  assert.equal(await store.get(scope), null);
  assert.equal(fake.current(scopeName()), null);
});

test("computerStatus reports a paused machine without waking it", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.provisioned, true);
  assert.equal(status.guestResponsive, false);
  assert.equal(status.lifecycleState, "paused");
  assert.equal(fake.resumeCalls().length, 0);
});

test("computerStatus probes a running machine", async () => {
  await sandbox.provision(scope);
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.provisioned, true);
  assert.equal(status.guestResponsive, true);
});

test("computerStatus on an unprovisioned scope reports nothing provisioned", async () => {
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.provisioned, false);
  assert.equal(status.guestResponsive, false);
});

test("scratch sandboxes are reference counted and never persisted", async () => {
  const store: DurableMap<StoredManagedAgentsSandbox> = testMap<StoredManagedAgentsSandbox>();
  sandbox = make({ store });
  const a = await sandbox.provision(scope, { scratch: { key: "k1" } });
  const b = await sandbox.provision(scope, { scratch: { key: "k1" } });
  assert.equal(a.id, b.id);
  assert.equal(a.scratch, true);
  await sandbox.teardown(a);
  assert.ok(fake.current(a.id), "still held by the second handle");
  await sandbox.teardown(b);
  assert.equal(fake.current(a.id), null);
  assert.equal(await store.get(scope), null);
});

test("the profile advertises provider-managed persistence and parks on teardown", () => {
  assert.equal(sandbox.profile.backend, "do-managed-agents");
  assert.equal(sandbox.profile.writablePersistence, "provider_managed");
  assert.equal(sandbox.profile.parksOnTeardown, true);
  assert.equal(supportsProcessSessions(sandbox), true);
});

test("the QM template's tools are advertised as installed, not missing", () => {
  assert.ok(sandbox.profile.spec?.notInstalled?.includes("jq"));
  const spec = make({ extraTools: QM_TEMPLATE_TOOLS }).profile.spec;
  for (const tool of QM_TEMPLATE_TOOLS) {
    assert.ok(spec?.tools?.includes(tool), tool);
    assert.ok(!spec?.notInstalled?.includes(tool), tool);
  }
});

test("without an egress proxy the session keeps its own network and no forwarder starts", async () => {
  assert.equal(sandbox.profile.egressEnforcement, "none");
  const h = await sandbox.provision(scope, { egressToken: "tok", env: { HTTPS_PROXY: "http://stale.test" } });
  assert.equal(h.env, undefined);
  assert.ok(fake.execScripts().every((script) => !script.includes("forward.mjs")));
});

async function proxyFor(t: TestContext) {
  const proxy = spawn(
    process.execPath,
    [
      "-e",
      `const s = require("node:http").createServer((req, res) => res.end(req.method + " " + req.url + " " + req.headers["proxy-authorization"]));
       s.on("connect", (req, client) => { const [host, port] = req.url.split(":"); const up = require("node:net").connect(port, host, () => { client.write("HTTP/1.1 200 OK\\r\\n\\r\\n"); up.pipe(client); client.pipe(up); }); });
       s.listen(0, "127.0.0.1", () => console.log(s.address().port));`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => proxy.kill());
  return `http://127.0.0.1:${String((await once(proxy.stdout!, "data"))[0]).trim()}`;
}

test("with an egress proxy, commands reach it through the forwarder and the session's own proxy", async (t) => {
  const proxyUrl = await proxyFor(t);
  sandbox = make({ egressProxyUrl: proxyUrl });
  assert.equal(sandbox.profile.egressEnforcement, "domain");
  const h = await sandbox.provision(scope, { egressToken: "tok" });
  assert.equal(h.env?.HTTPS_PROXY, "http://x:tok@127.0.0.1:3129");
  const unrestricted = await sandbox.run(h, "true");
  assert.match(unrestricted.stderr, /created before the egress proxy was required/);
  process.env.HTTPS_PROXY = proxyUrl;
  t.after(async () => {
    await sandbox.run(h, "kill $(cat /workspace/.qm-egress/pid)");
    delete process.env.HTTPS_PROXY;
  });
  const r = await sandbox.run(h, "curl -sS -m 10 http://destination.test/path");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `GET http://destination.test/path Basic ${Buffer.from("x:tok").toString("base64")}`);
});

test("portable homes start the proxy forwarder on both save and fresh hydrate before the first command", async (t) => {
  process.env.HTTPS_PROXY = await proxyFor(t);
  t.after(() => {
    delete process.env.HTTPS_PROXY;
  });
  const snapshots = testSnapshotStore();
  const upload = await snapshots.createUpload(scope, AbortSignal.timeout(5000));
  const egressProxyUrl = new URL(await upload.sign(1, 60, 1)).origin;
  await upload.abort();
  const options = {
    snapshots,
    egressProxyUrl,
    capabilitySecret: crypto.randomUUID(),
    snapshotEgress: async () => ({ owner: scope, policy: { allowedHosts: [] } }),
  };
  const first = make(options);
  const h = await first.provision(scope);
  await first.writeFile(h, "saved", "from original");
  try {
    await first.persistHomeSnapshot!(scope);
  } finally {
    await first.run(h, "kill $(cat /workspace/.qm-egress/pid)");
  }
  fake.destroy(scopeName());
  const second = make(options);
  const fresh = await second.provision(scope);
  try {
    assert.equal(fresh.coldStart, false);
    assert.equal(await second.readFile(fresh, "saved"), "from original");
  } finally {
    await second.run(fresh, "kill $(cat /workspace/.qm-egress/pid)");
  }
});

test("session status wire values map onto backend states", () => {
  assert.equal(managedAgentsSessionState("SESSION_STATUS_READY"), "ready");
  assert.equal(managedAgentsSessionState("SESSION_STATUS_PAUSED"), "paused");
  assert.equal(managedAgentsSessionState("SESSION_STATUS_DESTROYED"), "destroyed");
  assert.equal(managedAgentsSessionState("nonsense"), "unspecified");
  assert.equal(managedAgentsSessionState(undefined), "unspecified");
});

const awsCredential = (value: string) => ({
  files: [{ path: ".aws/credentials", contentBase64: Buffer.from(value).toString("base64") }],
  save: async () => ({ overruled: [], withheld: [] }),
});

test("the guest refuses a transfer outside the workspace, the way the platform does", async () => {
  await sandbox.provision(scope);
  const current = fake.current(scopeName());
  assert.ok(current);
  const session = await fake.client.connect(current!.sessionId);
  await assert.rejects(() => session.writeFileBytes("/tmp/nope.txt", new Uint8Array([1])), /path outside workspace/);
  await assert.rejects(() => session.readFileBytes("/tmp/nope.txt"), /path outside workspace/);
});

const relayLeftovers = async (h: Awaited<ReturnType<Sandbox["provision"]>>): Promise<string> =>
  (await sandbox.run(h, "ls -a /workspace | grep -c '^.qm-transfer' || true")).stdout.trim();

test("per-command credential files outside the workspace stage through the transfer relay", async () => {
  const h = await sandbox.provision(scope);
  const prepared = await prepareExecutionFiles(sandbox, h, [awsCredential("key=abc")]);
  const read = await sandbox.run(h, `cat ${prepared.env.HOME}/.aws/credentials`);
  assert.equal(read.code, 0);
  assert.equal(read.stdout.trim(), "key=abc");
  await prepared.finish();
  assert.equal(await relayLeftovers(h), "0");
});

test("an upload through the relay clears relay files a crash left behind", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.run(h, "touch -d '3 hours ago' /workspace/.qm-transfer.stale");
  const prepared = await prepareExecutionFiles(sandbox, h, [awsCredential("key=sweep")]);
  await prepared.finish();
  assert.equal(await relayLeftovers(h), "0");
});

test("exporting the computer reads its archive through the transfer relay", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFile(h, "notes/export-me.txt", "exported");
  const entries = await sandbox.exportFiles!(h, { include: ["workspace"] });
  const found = entries.find((e) => e.path.endsWith("export-me.txt"));
  assert.ok(found, "expected the written file to appear in the export");
  assert.equal(Buffer.from(found!.data).toString("utf8"), "exported");
  assert.equal(await relayLeftovers(h), "0");
});

test("process sessions stream output through the data plane exec path", async () => {
  assert.ok(supportsProcessSessions(sandbox));
  if (!supportsProcessSessions(sandbox)) return;
  const h = await sandbox.provision(scope);
  const { processId } = await sandbox.startProcess(h, "echo one; echo two");
  const { output, status } = await pollProcess(sandbox, h, processId, { deadlineMs: 5_000, waitMs: 100 });
  assert.equal(status.state, "exited");
  assert.match(output, /one/);
  assert.match(output, /two/);
});

test("layer tools install outside /workspace by staging inside it", async () => {
  const target = join(mkdtempSync(join(tmpdir(), "managed-agents-bin-")), "tool");
  sandbox = make({
    layerToolFiles: () => [{ to: target, content: "#!/bin/sh\necho ok\n", mode: "755" }],
  });
  const h = await sandbox.provision(scope);
  const r = await sandbox.run(h, `${target}`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "ok");
});

test("a computer's chosen image is the template its session is created from", async () => {
  const templates: unknown[] = [];
  const s = make({
    imageFor: async (id: string) => (id === scope ? "toolchain" : undefined),
    client: {
      ...fake.client,
      create: (opts: Parameters<typeof fake.client.create>[0]) => {
        templates.push(opts.template);
        return fake.client.create(opts);
      },
    },
  });
  await s.provision(scope);
  await s.provision(scopeId("personal", "other"));
  assert.deepEqual(templates, ["toolchain", undefined]);
});
