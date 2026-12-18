import { test } from "node:test";
import assert from "node:assert/strict";
import { withTenant } from "../src/tenants/context.ts";
import { createAwsSandbox, type StoredMicrovm } from "../src/sandbox/aws-sandbox.ts";
import { supportsBlobStaging, supportsProcessSessions, type ProvisionOptions } from "../src/sandbox/sandbox.ts";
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
    s3Bucket: "bucket",
    api: fake.api,
    s3: fake.s3,
    fetchImpl: fake.fetchImpl,
    ...opts,
  });
}

test("profile declares the AWS MicroVM substrate with S3-backed durability", () => {
  const sb = makeSandbox(installFakeMicrovm());
  assert.equal(sb.profile.backend, "aws-microvm");
  assert.equal(sb.profile.writablePersistence, "snapshot_to_workspace");
  assert.equal(sb.profile.processSessions, true);
  assert.equal(supportsProcessSessions(sb), true);
});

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

test("a body nearing the 8h cap is rotated: snapshot, terminate, relaunch, rehydrate", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, { rotateAfterSeconds: 0, snapshotIntervalMs: 0 });
  const scope = scopeId("personal", "U4");
  const h1 = await sb.provision(scope);
  await sb.writeFile(h1, "keep.txt", "v1");
  await sb.teardown(h1);
  await sleep(3);

  const h2 = await sb.provision(scope);
  assert.notEqual(h2.id, h1.id);
  assert.equal(fake.bodies.get(h1.id)!.state, "TERMINATED", "old body terminated");
  assert.equal(await sb.readFile(h2, "keep.txt"), "v1", "state carried across the rotation");
});

test("reapDeepIdle terminates a parked body but keeps its durable S3 state", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, { snapshotIntervalMs: 0 });
  const scope = scopeId("personal", "U5");
  const h1 = await sb.provision(scope);
  await sb.writeFile(h1, "state.txt", "x");
  await sb.teardown(h1);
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

test("a hydrate failure terminates the fresh body instead of cold-starting over the stored snapshot", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, { snapshotIntervalMs: 0 });
  const scope = scopeId("personal", "U7");
  const h1 = await sb.provision(scope);
  await sb.writeFile(h1, "notes/todo.txt", "buy milk");
  await sb.teardown(h1);
  fake.killBody(h1.id);

  fake.failS3Reads = true;
  await assert.rejects(() => sb.provision(scope), /hydration failed/);
  assert.equal(
    [...fake.bodies.values()].filter((b) => b.state === "RUNNING").length,
    0,
    "the half-provisioned body was terminated, not left orphaned",
  );
  assert.equal(fake.s3store.size, 1, "the stored snapshot is untouched");

  fake.failS3Reads = false;
  const h2 = await sb.provision(scope);
  assert.equal(await sb.readFile(h2, "notes/todo.txt"), "buy milk");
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
  await assert.rejects(sb.provision(personalScope("failed-launch")), /incomplete provisioning/);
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
      await store.merge(scope, { lastActivityMs: 2, homeDirty: true });
    }
    const uploading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const send = fake.s3.send;
    fake.s3.send = async (command: unknown) => {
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

test("a failed provision skips saving an unchanged home but keeps keep-warm changes for the next save", async () => {
  const fake = installFakeMicrovm();
  let failPreparation = false;
  const sb = makeSandbox(fake, {
    snapshotIntervalMs: 0,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      if (failPreparation && new URL(String(url)).pathname === "/exec") {
        failPreparation = false;
        throw new Error("injected preparation failure");
      }
      return fake.fetchImpl(url, init);
    }) as typeof fetch,
  });
  const scope = scopeId("personal", "failed-provision-save");
  const saves = () => fake.commands.filter((command) => command.includes("agent-home.tar")).length;
  await sb.teardown(await sb.provision(scope));
  const saved = saves();
  failPreparation = true;
  await assert.rejects(sb.provision(scope), /injected preparation failure/);
  assert.equal(saves(), saved);

  const warm = await sb.provision(scope);
  await sb.writeFile(warm, "warm.txt", "kept");
  await sb.teardown(warm, { keepWarm: true });
  await sb.teardown(await sb.provision(scope), { homeUnchanged: true });
  fake.killBody(warm.id);
  assert.equal(await sb.readFile(await sb.provision(scope), "warm.txt"), "kept");
});

test("a throttled teardown leaves the home dirty and the maintenance sweep saves it", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake, { snapshotIntervalMs: 50 });
  const scope = scopeId("personal", "throttled-save");
  await sb.teardown(await sb.provision(scope));
  const h = await sb.provision(scope);
  await sb.writeFile(h, "late.txt", "v2");
  await sb.teardown(h);
  await sleep(60);
  await sb.reapDeepIdle!(60_000);
  assert.equal(fake.bodies.get(h.id)!.state, "SUSPENDED");
  fake.killBody(h.id);
  assert.equal(await sb.readFile(await sb.provision(scope), "late.txt"), "v2");
});

test("the sweep saves a keep-warm home once the provider suspends it", async () => {
  const fake = installFakeMicrovm();
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "keep-warm-sweep");
  const h = await sb.provision(scope);
  await sb.writeFile(h, "job.txt", "done");
  await sb.teardown(h, { keepWarm: true });
  await sb.reapDeepIdle!(60_000);
  assert.equal(fake.s3store.size, 0);
  await fake.api.suspend(h.id);
  await sb.reapDeepIdle!(60_000);
  fake.killBody(h.id);
  assert.equal(await sb.readFile(await sb.provision(scope), "job.txt"), "done");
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

describeTwoTenants("aws tenant separation", (db) => {
  test("tenants with the same scope and scratch key get separate microVMs", async () => {
    const sb = makeSandbox(installFakeMicrovm(), { store: db.maps.map("aws_sandbox_bodies") });
    const open = (t: string, o?: ProvisionOptions) => withTenant(t, () => sb.provision(personalScope("U"), o));
    const handles = await Promise.all(db.tenants.flatMap((t) => [open(t), open(t, { scratch: { key: "shared" } })]));
    assert.equal(new Set(handles.map((h) => h.id)).size, 4);
  });
});
