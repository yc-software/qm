import { test } from "node:test";
import assert from "node:assert/strict";
import { withTenant } from "../src/tenants/context.ts";
import { createAwsSandbox, type StoredMicrovm } from "../src/sandbox/aws-sandbox.ts";
import { supportsBlobStaging, type ProvisionOptions } from "../src/sandbox/sandbox.ts";
import { sleep } from "../src/util/async.ts";
import { scopeId, personalScope } from "../src/types.ts";
import { createMemoryBlobTransferStore } from "../src/persistence/blob-transfer.ts";
import { installFakeMicrovm, type FakeMicrovm } from "./support/fake-microvm.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testMap } from "./support/test-database.ts";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";

function makeSandbox(fake: FakeMicrovm, opts: Record<string, unknown> = {}) {
  return createAwsSandbox({
    store: testMap(),
    ...singleProcessDeps(),
    region: "us-west-2",
    imageIdentifier: "img",
    s3Bucket: fake.bucket,
    api: fake.api,
    s3: fake.s3,
    fetchImpl: fake.fetchImpl,
    ...opts,
  });
}

test("first provision launches a body (cold) and run() execs over the daemon", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake);
  const h = await sb.provision(scopeId("personal", "U1"));
  assert.equal(h.rootDir, "/root/workspace");
  assert.equal(h.homeDir, "/root");
  assert.equal(h.coldStart, true);
  assert.equal(fake.runCount, 1);
  const r = await sb.run(h, "echo hello");
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "hello");
});

test("with an egress proxy, provisioned commands route through it", async () => {
  const sb = makeSandbox(installFakeMicrovm(), { egressProxyUrl: "https://proxy.example.com" });
  assert.equal(sb.profile.egressEnforcement, "domain");
  const h = await sb.provision(scopeId("personal", "U-egress"), { egressToken: "tok", env: { HTTPS_PROXY: "evil" } });
  assert.equal(h.env?.HTTPS_PROXY, "https://x:tok@proxy.example.com");
});

test("an aws sandbox with an egress proxy but no egress connectors refuses to build", () => {
  const config = testConfig({ sandboxBackend: "aws", databaseUrl: "postgres://unused/unused" });
  config.awsSandbox = { ...config.awsSandbox, s3Bucket: "b", egressProxyUrl: "https://egress.test" };
  assert.throws(() => buildApp(config), /AWS_SANDBOX_EGRESS_CONNECTORS is unset/);
});

test("an already-aborted command neither resumes the body nor executes", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake);
  const h = await sb.provision(scopeId("personal", "U-aborted"));
  await sb.teardown(h);
  const commandCount = fake.commands.length;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sb.run(h, "echo should-not-run", { signal: controller.signal }), /aborted/i);
  assert.equal(fake.bodies.get(h.id)!.state, "SUSPENDED");
  assert.equal(fake.commands.length, commandCount);
});

test("declared credential paths are symlinked outside the snapshotted home", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, {
    snapshotIntervalMs: 0,
    credentialPaths: [
      { path: ".acmecli", kind: "directory" },
      { path: ".acme/token.json", kind: "file" },
    ],
  });
  const handle = await sb.provision(scopeId("personal", "U-creds"));
  const setup = fake.commands.find((command) => command.includes("/tmp/agent-creds/.acmecli"));
  assert.ok(setup);
  assert.match(setup, /ln -s '\/tmp\/agent-creds\/\.acmecli' '\/root\/\.acmecli'/);
  await sb.teardown(handle);
  const snapshot = fake.commands.find((command) => command.includes("agent-home.tar"));
  assert.match(snapshot ?? "", /-path '\.\/\.acmecli'/);
  assert.match(snapshot ?? "", /-path '\.\/\.acme\/token\.json'/);
});

test("between turns the body is suspended and the next turn resumes it warm (no relaunch)", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U2");
  const h1 = await sb.provision(scope);
  const id = h1.id;
  await sb.teardown(h1);
  assert.equal(fake.bodies.get(id)!.state, "SUSPENDED");

  const h2 = await sb.provision(scope);
  assert.equal(h2.id, id, "same body reused");
  assert.equal(h2.coldStart, false);
  assert.equal(fake.runCount, 1, "no new body launched");
  assert.equal(fake.bodies.get(id)!.state, "RUNNING", "resumed");
});

test("durable $HOME: state survives the body dying via the S3 snapshot", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, { snapshotIntervalMs: 0 });
  const scope = scopeId("personal", "U3");
  await sb.provision(scope);
  const h1 = await sb.provision(scope);
  await sb.writeFile(h1, "notes/todo.txt", "buy milk");
  await sb.teardown(h1);

  assert.equal(fake.s3store.size, 1, "a snapshot landed in S3");
  fake.killBody(h1.id);

  const h2 = await sb.provision(scope);
  assert.notEqual(h2.id, h1.id, "a fresh body was launched");
  assert.equal(fake.runCount, 2);
  assert.equal(h2.coldStart, false, "rehydrated from S3, so not cold");
  assert.equal(await sb.readFile(h2, "notes/todo.txt"), "buy milk");
});

test("a run's keep-warm teardown saves the home, leaves the body running and still owes the last teardown a save", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const sb = makeSandbox(fake, { store });
  const scope = scopeId("personal", "keep-warm");
  const handle = { ...(await sb.provision(scope)), runId: "run" };
  await sb.teardown(handle, { keepWarm: true, homeUnchanged: true });
  assert.equal(fake.s3store.size, 0);
  await sb.teardown(handle, { keepWarm: true });
  assert.equal(fake.s3store.size, 1);
  assert.equal(fake.bodies.get(handle.id)!.state, "RUNNING");
  await sb.writeFile(handle, "job.txt", "finished later");
  await sb.teardown(handle, { homeUnchanged: true });
  assert.equal(fake.bodies.get(handle.id)!.state, "SUSPENDED");
  fake.killBody(handle.id);
  assert.equal(await sb.readFile(await sb.provision(scope), "job.txt"), "finished later");
});

test("a body nearing the 8h cap is rotated: snapshot, terminate, relaunch, rehydrate", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const options = { store, rotateAfterSeconds: 0, snapshotIntervalMs: 0 };
  const sb = makeSandbox(fake, options);
  const scope = scopeId("personal", "U4");
  const h1 = await sb.provision(scope);
  await sb.writeFile(h1, "keep.txt", "v1");
  await sb.teardown(h1);
  await sleep(3);

  await store.merge(scope, { lastSnapshotAttemptMs: Date.now() });
  const send = fake.s3.send;
  let attempts = 0;
  fake.s3.send = async () => {
    attempts++;
    throw new Error("rotation upload failed");
  };
  const held = await sb.provision(scope);
  assert.equal(held.id, h1.id);
  await sb.writeFile(held, "keep.txt", "after failure");
  await sb.teardown(held);
  const next = makeSandbox(fake, options);
  const resumed = await next.provision(scope);
  assert.equal(resumed.id, h1.id);
  await next.teardown(resumed);
  assert.equal(attempts, 1);
  assert.equal(fake.runCount, 1);
  fake.s3.send = send;
  await store.merge(scope, { rotationHoldUntilMs: Date.now() - 1 });
  const h2 = await next.provision(scope);
  assert.notEqual(h2.id, h1.id);
  assert.equal(fake.bodies.get(h1.id)!.state, "TERMINATED", "old body terminated");
  assert.equal(
    await next.readFile(h2, "keep.txt"),
    "after failure",
    "the retry used the source home, not its older snapshot",
  );
});

test("peeking at a computer's processes wakes it without replacing it, and a dead one has none", async () => {
  const fake = installFakeMicrovm();
  const gone: string[] = [];
  const onError = ({ code, message }: { code: string; message: string }) =>
    void (code === "computer_gone" && gone.push(message));
  const sb = makeSandbox(fake, { rotateAfterSeconds: 0, onError });
  const scope = scopeId("personal", "U-peek");
  const h = await sb.provision(scope);
  const { processId } = await sb.startProcess!(h, "sleep 30");
  await sb.teardown(h);
  await sleep(3);
  assert.deepEqual(
    (await sb.peekProcesses!(scope)).map((job) => [job.processId, job.status.state]),
    [[processId, "running"]],
  );
  assert.equal(fake.bodies.get(h.id)!.state, "RUNNING");
  assert.equal(fake.runCount, 1);
  assert.deepEqual(gone, []);
  await sb.signalProcess!(h, processId, "KILL");
  fake.killBody(h.id);
  assert.deepEqual(await sb.peekProcesses!(scope), []);
  assert.deepEqual(gone, [`microVM ${h.id} TERMINATED`]);
});

test("a suspended body's unsaved home is saved until no job runs on it", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const errors: string[] = [];
  const sb = makeSandbox(fake, { store, onError: (e: { code: string }) => errors.push(e.code) });
  const scope = scopeId("personal", "job-output");
  const handle = { ...(await sb.provision(scope)), runId: "run" };
  const { processId } = await sb.startProcess!(handle, "sleep 60");
  await sb.teardown(handle, { keepWarm: true });
  const saves = async (idleMs: number) => {
    const before = (await store.get(scope))!.lastSnapshotMs;
    await sleep(2);
    await sb.reapDeepIdle!(idleMs);
    return (await store.get(scope))!.lastSnapshotMs !== before;
  };
  assert.equal(await saves(60_000), false, "a running body is left alone");
  await fake.api.suspend(handle.id);
  assert.equal(await saves(60_000), true);
  await sb.writeFile(handle, "job.txt", "finished later");
  await sb.signalProcess!(handle, processId, "TERM");
  while ((await sb.listProcesses!(handle)).some((p) => p.status.state === "running")) await sleep(20);
  await fake.api.suspend(handle.id);
  assert.equal(await saves(0), true, "the job was still running at the last save");
  await fake.api.suspend(handle.id);
  assert.equal(await saves(0), false, "nothing changed since the job ended");
  fake.killBody(handle.id);
  assert.equal(await sb.readFile(await sb.provision(scope), "job.txt"), "finished later");
  await store.merge(scope, { homeDirty: true });
  fake.killBody((await store.get(scope))!.microvmId);
  await sb.reapDeepIdle!(0);
  assert.deepEqual(errors, ["home_lost"]);
  assert.equal(await store.get(scope), null);
});

test("one home's failure leaves the others saved, and a job does not survive its body", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const errors: string[] = [];
  const sb = makeSandbox(fake, { store, onError: (e: { code: string }) => errors.push(e.code) });
  const [failing, saved] = [scopeId("personal", "failing"), scopeId("personal", "saved")];
  for (const scope of [failing, saved]) {
    const handle = await sb.provision(scope);
    await sb.startProcess!(handle, "sleep 60");
    await fake.api.suspend(handle.id);
  }
  const look = fake.api.tryGetMicrovm;
  const { microvmId } = (await store.get(failing))!;
  fake.api.tryGetMicrovm = async (id) => (id === microvmId ? Promise.reject(new Error("throttled")) : look(id));
  await sb.reapDeepIdle!(0);
  assert.deepEqual(errors, ["deep_idle_reap_failed"]);
  assert.equal(fake.s3store.size, 1);
  fake.killBody((await store.get(saved))!.microvmId);
  const [job] = await sb.listProcesses!(await sb.provision(saved));
  assert.deepEqual(job?.status, { state: "exited", code: 137 });
});

test("reapDeepIdle terminates a parked body but keeps its durable S3 state", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const sb = makeSandbox(fake, { store, snapshotIntervalMs: 0 });
  const scope = scopeId("personal", "U5");
  const h1 = await sb.provision(scope);
  await sb.writeFile(h1, "state.txt", "x");
  await sb.teardown(h1);
  await store.merge(scope, { lastActivityMs: 1 });
  await sb.provision(scope);
  assert.equal((await sb.reapDeepIdle!(60_000)).reaped, 0, "a reopened body is not idle");
  await sleep(5);

  const { reaped } = await sb.reapDeepIdle!(1);
  assert.equal(reaped, 1);
  assert.equal(fake.bodies.get(h1.id)!.state, "TERMINATED");
  assert.equal(fake.s3store.size, 1, "durable snapshot retained for the next visit");

  const h2 = await sb.provision(scope);
  assert.equal(fake.runCount, 2, "fresh body after reap");
  assert.equal(await sb.readFile(h2, "state.txt"), "x");
});

test("a scratch box is a fresh, ephemeral body terminated on teardown", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake);
  const h = await sb.provision(scopeId("personal", "U6"), { scratch: { key: "k1" } });
  assert.equal(h.scratch, true);
  assert.equal(h.coldStart, true);
  await sb.teardown(h);
  assert.equal(fake.bodies.get(h.id)!.state, "TERMINATED", "scratch box destroyed, not parked");
  assert.equal(fake.s3store.size, 0, "scratch boxes own nothing durable");
});

test("concurrent provisions for one scope launch a single body", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U7");
  const [a, b] = await Promise.all([sb.provision(scope), sb.provision(scope)]);
  assert.equal(a.id, b.id);
  assert.equal(fake.runCount, 1);
});

test("blob staging is advertised only when the channel is actually wired", async () => {
  assert.equal(
    supportsBlobStaging(makeSandbox(installFakeMicrovm())),
    false,
    "without blobTransfer/secret/apiBaseUrl the capability must not be claimed — copyHome probes for it",
  );
  const wired = makeSandbox(installFakeMicrovm(), {
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  assert.equal(supportsBlobStaging(wired), true, "wired up, aws can move bytes by reference");
});

async function restartFixture() {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const scope = personalScope("restart");
  const booted: Array<string | undefined> = [];
  let image: string | undefined;
  const imageFor = async () => {
    booted.push(image);
    return image;
  };
  const sb = makeSandbox(fake, { store, snapshotIntervalMs: 60_000, imageFor });
  const moveTo = (next?: string) => sb.restartComputer!(scope).then(() => void (image = next));
  const first = await sb.provision(scope);
  await sb.teardown(first);
  await sb.writeFile(await sb.provision(scope), "keep.txt", "unsaved");
  await sb.teardown(first);
  return { fake, store, scope, booted, sb, moveTo, first };
}

test("a hydrate failure keeps the stored home, and the next open replaces a body left running", async () => {
  const { fake, scope, sb, moveTo } = await restartFixture();
  await moveTo("arn:small");
  fake.failS3Reads = true;
  await assert.rejects(() => sb.provision(scope), /hydration failed/);
  assert.ok(![...fake.bodies.values()].some((b) => b.state === "RUNNING"), "the half-provisioned body was terminated");
  assert.equal(fake.s3store.size, 1, "the stored snapshot is untouched");
  const stuck = [...fake.bodies.values()].at(-1)!;
  stuck.state = "RUNNING";
  fake.failS3Reads = false;
  assert.equal(await sb.readFile(await sb.provision(scope), "keep.txt"), "unsaved");
  assert.equal(stuck.state, "TERMINATED");
});

test("scope retirement terminates its body and removes only its snapshot, including after restart", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const sb = makeSandbox(fake, { store, snapshotIntervalMs: 0 });
  const first = await sb.provision(personalScope("retire-one"));
  const other = await sb.provision(personalScope("retire-other"));
  await sb.teardown(first);
  await sb.teardown(other);
  assert.equal(fake.s3store.size, 2);
  await makeSandbox(fake, { store }).destroyScope!(personalScope("retire-one"));
  assert.equal(fake.bodies.get(first.id)!.state, "TERMINATED");
  assert.equal(fake.bodies.get(other.id)!.state, "SUSPENDED");
  assert.equal(fake.s3store.size, 1);
  assert.equal(await store.get(personalScope("retire-one")), null);
  assert.ok(await store.get(personalScope("retire-other")));
  await sb.destroyScope!(personalScope("retire-one"));
  assert.equal(fake.s3store.size, 1);
});

for (const stage of ["terminate", "snapshot"] as const) {
  test(`scope retirement retains durable recovery metadata when ${stage} deletion fails`, async () => {
    const fake = installFakeMicrovm();
    const store = testMap<StoredMicrovm>();
    const sb = makeSandbox(fake, { store });
    const handle = await sb.provision(personalScope("retire-failure"));
    await sb.teardown(handle);
    const terminate = fake.api.terminate;
    const send = fake.s3.send;
    if (stage === "terminate")
      fake.api.terminate = async () => {
        throw new Error("termination failed");
      };
    else
      fake.s3.send = async () => {
        throw new Error("snapshot deletion failed");
      };
    await assert.rejects(sb.destroyScope!(personalScope("retire-failure")), /failed/);
    assert.ok(await store.get(personalScope("retire-failure")));
    fake.api.terminate = terminate;
    fake.s3.send = send;
    await sb.destroyScope!(personalScope("retire-failure"));
    assert.equal(await store.get(personalScope("retire-failure")), null);
  });
}

test("failed AWS readiness remains discoverable for retirement when immediate termination fails", async () => {
  const fake = installFakeMicrovm();
  const store = testMap<StoredMicrovm>();
  const sb = makeSandbox(fake, { store });
  const wait = fake.api.waitForState;
  const terminate = fake.api.terminate;
  fake.api.waitForState = async () => {
    throw new Error("not ready");
  };
  fake.api.terminate = async () => {
    throw new Error("unavailable");
  };
  await assert.rejects(sb.provision(personalScope("failed-launch")), /launch .* failed/);
  const pending = await store.get(personalScope("failed-launch"));
  assert.ok(pending?.provisioning);
  fake.api.waitForState = wait;
  await assert.rejects(sb.provision(personalScope("failed-launch")), /unavailable/);
  fake.api.terminate = terminate;
  await makeSandbox(fake, { store }).destroyScope!(personalScope("failed-launch"));
  assert.equal(fake.bodies.get(pending.microvmId)!.state, "TERMINATED");
  assert.equal(await store.get(personalScope("failed-launch")), null);
});

test("destructive teardown of a stale AWS handle preserves a replacement scope", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, { snapshotIntervalMs: 0 });
  const scope = personalScope("stale-destroy");
  const old = await sb.provision(scope);
  await sb.teardown(old);
  fake.killBody(old.id);
  const replacement = await sb.provision(scope);
  await sb.teardown(replacement);
  await sb.teardown(old, { destroy: true });
  assert.equal(fake.bodies.get(replacement.id)!.state, "SUSPENDED");
  assert.equal(fake.s3store.size, 1);
  assert.equal((await sb.provision(scope)).id, replacement.id);
});

for (const writer of ["teardown", "reaper"] as const) {
  test(`retirement waits for an in-flight ${writer} snapshot and prevents restoration`, async () => {
    const fake = installFakeMicrovm();
    const store = testMap<StoredMicrovm>();
    const sb = makeSandbox(fake, { store, snapshotIntervalMs: 0 });
    const scope = `personal:retire-race-${writer}`;
    const handle = await sb.provision(scope);
    await sb.writeFile(handle, "retired.txt", "must not return");
    if (writer === "reaper") {
      await sb.teardown(handle);
      await store.merge(scope, { lastActivityMs: 2, lastSnapshotMs: 1 });
    }
    const uploading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const send = fake.s3.send.bind(fake.s3);
    fake.s3.send = async (command: Parameters<typeof send>[0]) => {
      if (command?.constructor.name === "CompleteMultipartUploadCommand") {
        uploading.resolve();
        await release.promise;
      }
      return send(command);
    };
    const snapshot = writer === "reaper" ? sb.reapDeepIdle!(1) : sb.teardown(handle);
    await uploading.promise;
    let retired = false;
    const retirement = sb.destroyScope!(scope).then(() => {
      retired = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(retired, false);
    release.resolve();
    await Promise.all([snapshot, retirement]);
    assert.equal(fake.s3store.size, 0);
    assert.equal(await store.get(scope), null);
    const replacement = await sb.provision(scope);
    assert.equal(await sb.readFile(replacement, "retired.txt"), null);
    await sb.destroyScope!(scope);
  });
}

test("failed overlapping preparation releases only its own sandbox lease", async () => {
  const fake = installFakeMicrovm();
  let failPreparation = false;
  const sb = makeSandbox(fake, {
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      if (failPreparation && new URL(String(url)).pathname === "/exec") {
        failPreparation = false;
        throw new Error("injected preparation failure");
      }
      return fake.fetchImpl(url, init);
    }) as typeof fetch,
  });
  const scope = scopeId("personal", "overlapping-preparation");
  const first = await sb.provision(scope);
  failPreparation = true;
  await assert.rejects(sb.provision(scope), /injected preparation failure/);
  assert.equal(fake.bodies.get(first.id)?.state, "RUNNING");
  assert.equal(fake.s3store.size, 0);
  await sb.teardown(first);
  assert.equal(fake.bodies.get(first.id)?.state, "SUSPENDED");
});

test("the deployment's tools are installed on every new microVM", async () => {
  const sb = makeSandbox(installFakeMicrovm(), {
    layerToolFiles: () => [{ to: "/root/bin/acme", mode: "0755", content: "#!/bin/sh\necho acme works\n" }],
  });
  const h = await sb.provision(scopeId("personal", "tools"));
  assert.equal((await sb.run(h, "/root/bin/acme")).stdout.trim(), "acme works");
});

test("a computer's chosen image is the microVM image, without the default image's version", async () => {
  const fake = installFakeMicrovm();
  const runs: unknown[] = [];
  const chosenScope = scopeId("personal", "chosen");
  const sb = makeSandbox(fake, {
    imageVersion: "3",
    imageFor: async (id: string) => (id === chosenScope ? "arn:aws:toolchain" : undefined),
    api: {
      ...fake.api,
      runMicrovm: (input: Parameters<typeof fake.api.runMicrovm>[0]) => {
        runs.push([input.imageIdentifier === "arn:aws:toolchain", input.imageVersion]);
        return fake.api.runMicrovm(input);
      },
    },
  });
  await sb.provision(chosenScope);
  await sb.provision(scopeId("personal", "plain"));
  assert.deepEqual(runs, [
    [true, undefined],
    [false, "3"],
  ]);
});

test("restart saves the current home, then the next provision boots the chosen image with it", async () => {
  const { fake, scope, booted, sb, moveTo } = await restartFixture();
  for (const image of ["arn:large", undefined]) {
    await sb.restartComputer!(scope);
    assert.ok([...fake.bodies.values()].every((body) => body.state === "TERMINATED"));
    await moveTo(image);
    assert.equal(await sb.readFile(await sb.provision(scope), "keep.txt"), "unsaved");
  }
  assert.deepEqual(booted, [undefined, "arn:large", undefined]);
});

test("a restart that cannot save the home keeps the machine, its record and its image", async () => {
  const { fake, store, scope, sb, moveTo, first } = await restartFixture();
  const before = await store.get(scope);
  fake.s3.send = async () => {
    throw new Error("upload refused");
  };
  await assert.rejects(moveTo("arn:large"), /saving the home failed, so the computer was not replaced/);
  assert.deepEqual(await store.get(scope), before);
  assert.equal((await sb.provision(scope)).id, first.id);
});

describeTwoTenants("aws tenant separation", (db) => {
  test("tenants with the same scope and scratch key get separate microVMs", async () => {
    const sb = makeSandbox(installFakeMicrovm(), { store: db.maps.map("aws_sandbox_bodies") });
    const open = (t: string, o?: ProvisionOptions) => withTenant(t, () => sb.provision(personalScope("U"), o));
    const handles = await Promise.all(db.tenants.flatMap((t) => [open(t), open(t, { scratch: { key: "shared" } })]));
    assert.equal(new Set(handles.map((h) => h.id)).size, 4);
  });
});
