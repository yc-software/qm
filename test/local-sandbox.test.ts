import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalSandbox,
  localContainerName,
  localNetworkName,
  localVolumeName,
} from "../src/sandbox/local-sandbox.ts";
import { supportsProcessSessions } from "../src/sandbox/sandbox.ts";
import { sleep } from "../src/util/async.ts";
import { scopeId } from "../src/types.ts";
import { installFakeDocker, type FakeDocker } from "./support/fake-docker.ts";
import { freePort } from "../scripts/dev/lib/proc.ts";
import { withTenant } from "../src/tenants/context.ts";
import { bindBootTenant } from "../src/tenants/boot.ts";
import { randomUUID } from "node:crypto";

const tmp = mkdtempSync(join(tmpdir(), "local-sbx-"));
const guestHome = join(tmp, "home");
let daemon: ChildProcess;
let daemonPort = 0;

before(async () => {
  daemonPort = await freePort();
  daemon = spawn(process.execPath, [join(process.cwd(), "cli/templates/aws/microvm-agent/agent.mjs")], {
    env: { ...process.env, AGENT_PORT: String(daemonPort), HOME: guestHome },
    stdio: "ignore",
  });
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${daemonPort}/health`);
      if (res.status === 200) return;
    } catch {
      if (Date.now() > deadline) throw new Error("test daemon never became reachable");
    }
    await sleep(100);
  }
});

after(() => {
  daemon?.kill("SIGKILL");
});

const stubDaemon: typeof fetch = (input) =>
  Promise.resolve(
    input.toString().endsWith("/health")
      ? new Response("", { status: 200 })
      : new Response(JSON.stringify({ code: 0, stdout: "", stderr: "", timedOut: false })),
  );

function makeSandbox(fake: FakeDocker, opts: Record<string, unknown> = {}) {
  return createLocalSandbox({
    dockerExec: fake.dockerExec,
    homeDir: guestHome,
    repoRoot: tmp,
    ...opts,
  });
}

test("profile declares the local Docker substrate honestly", () => {
  const sb = makeSandbox(installFakeDocker(daemonPort));
  assert.equal(sb.profile.backend, "local-docker");
  assert.equal(sb.profile.writablePersistence, "resident_disk");
  assert.equal(sb.profile.processSessions, true);
  assert.equal(supportsProcessSessions(sb), true);
});

test("a stopped Docker daemon fails provision with the actionable message", async () => {
  const fake = installFakeDocker(daemonPort);
  fake.daemonDown = true;
  const sb = makeSandbox(fake);
  await assert.rejects(
    sb.provision(scopeId("personal", "U0")),
    /requires a running Docker daemon \(is Docker Desktop running\?\)/,
  );
});

test("a label-inspection error does not misreport an existing image as missing", async () => {
  const fake = installFakeDocker(daemonPort);
  fake.labelInspectFails = true;
  const sb = makeSandbox(fake);
  const handle = await sb.provision(scopeId("personal", "attested-image"));
  await sb.teardown(handle, { destroy: true });
});

test("a missing sandbox image fails provision with the build hint", async () => {
  const fake = installFakeDocker(daemonPort);
  fake.imageMissing = true;
  const sb = makeSandbox(fake);
  await assert.rejects(sb.provision(scopeId("personal", "U0")), /not found — run `npm run sandbox:local:build`/);
});

test("cold provision creates volume + container, run() execs over the daemon, bytes round-trip", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U1");
  const h = await sb.provision(scope);
  assert.equal(h.id, localContainerName(scope));
  assert.equal(h.rootDir, `${guestHome}/workspace`);
  assert.equal(h.homeDir, guestHome);
  assert.equal(h.coldStart, true);
  assert.equal(fake.runCount, 1);
  assert.equal(fake.volumes.has(localVolumeName(scope)), true);
  const c = fake.containers.get(h.id)!;
  assert.equal(c.labels["qm.sandbox"], "1");
  assert.equal(c.labels["qm.scope"], scope);
  assert.equal(c.labels["qm.org"], "default-org");
  assert.equal(c.labels["agent_env"], "dev");
  assert.equal(c.volume, localVolumeName(scope));

  const r = await sb.run(h, "echo hello");
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "hello");

  const payload = Uint8Array.from([0, 1, 2, 250, 251, 252]);
  await sb.writeFileBytes(h, "bin/blob.dat", payload);
  assert.deepEqual(Uint8Array.from((await sb.readFileBytes(h, "bin/blob.dat"))!), payload);
  assert.equal(await sb.readFileBytes(h, "bin/missing.dat"), null);
});

test("a daemon that redirects never sends core's request to another sandbox", async () => {
  const location = `http://127.0.0.1:${daemonPort}/exec`;
  const redirecting = createServer((req, res) => res.writeHead(req.method === "POST" ? 307 : 200, { location }).end());
  await new Promise<void>((listening) => redirecting.listen(0, "127.0.0.1", listening));
  const sb = makeSandbox(installFakeDocker((redirecting.address() as { port: number }).port));
  await assert.rejects(sb.provision(scopeId("personal", "U-r")), (e: Error) => String(e.cause).includes("redirect"));
  redirecting.close();
});

test("teardown parks the container and the next provision restarts it warm", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U2");
  const h1 = await sb.provision(scope);
  await sb.teardown(h1);
  assert.equal(fake.containers.get(h1.id)!.running, false);

  const h2 = await sb.provision(scope);
  assert.equal(h2.id, h1.id, "same container reused");
  assert.equal(h2.coldStart, false);
  assert.equal(fake.runCount, 1, "no new container run");
  assert.equal(fake.containers.get(h1.id)!.running, true, "restarted");
});

test("a stale-image container is recreated while its home volume survives", async () => {
  const fake = installFakeDocker(daemonPort);
  const scope = scopeId("personal", "U3");
  const h1 = await makeSandbox(fake).provision(scope);
  const volume = fake.containers.get(h1.id)!.volume!;

  fake.imageId = "sha256:image-v2";
  const h2 = await makeSandbox(fake).provision(scope);
  assert.equal(h2.id, h1.id);
  assert.equal(fake.runCount, 2, "container recreated on the new image");
  assert.equal(fake.containers.get(h2.id)!.imageId, "sha256:image-v2");
  assert.equal(fake.volumes.has(volume), true, "volume survived the recreate");
  assert.equal(h2.coldStart, false, "existing volume means a warm home");
});

test("a scratch box has no volume and is removed on teardown", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const h = await sb.provision(scopeId("personal", "U4"), { scratch: { key: "k1" } });
  assert.equal(h.scratch, true);
  assert.equal(h.coldStart, true);
  assert.equal(fake.containers.get(h.id)!.volume, undefined);
  await sb.teardown(h);
  assert.equal(fake.containers.has(h.id), false, "scratch container destroyed");
});

test("teardown destroy removes both the container and its volume", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U5");
  const h = await sb.provision(scope);
  await sb.teardown(h, { destroy: true });
  assert.equal(fake.containers.has(h.id), false);
  assert.equal(fake.volumes.has(localVolumeName(scope)), false);
});

test("concurrent provisions for one scope run a single container", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U6");
  const [a, b] = await Promise.all([sb.provision(scope), sb.provision(scope)]);
  assert.equal(a.id, b.id);
  assert.equal(fake.runCount, 1);
});

test("refcounted teardown: the container parks only after the last concurrent user releases", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U7");
  const [a, b] = await Promise.all([sb.provision(scope), sb.provision(scope)]);
  await sb.teardown(a);
  assert.equal(fake.containers.get(a.id)!.running, true, "still held by the sibling");
  await sb.teardown(b);
  assert.equal(fake.containers.get(b.id)!.running, false, "parked after the last release");
});

test("process sessions: start, read output, signal to exit", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  assert.ok(supportsProcessSessions(sb));
  const h = await sb.provision(scopeId("personal", "U8"));
  const { processId } = await sb.startProcess!(h, "echo started; sleep 30");
  let out = "";
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !out.includes("started")) {
    const r = await sb.readProcess!(h, processId, { waitMs: 200 });
    out += r.chunks;
  }
  assert.match(out, /started/);
  await sb.signalProcess!(h, processId, "TERM");
  let status = (await sb.readProcess!(h, processId, {})).status;
  const exitDeadline = Date.now() + 10_000;
  while (status.state !== "exited" && Date.now() < exitDeadline) {
    await sleep(200);
    status = (await sb.readProcess!(h, processId, {})).status;
  }
  assert.equal(status.state, "exited");
});

test("an aborted run returns control promptly", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const h = await sb.provision(scopeId("personal", "U9"));
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 150);
  const startedAt = Date.now();
  await sb.run(h, "sleep 30", { signal: ctl.signal }).catch(() => {});
  assert.ok(Date.now() - startedAt < 5_000, "run returned promptly after abort");
});

test("tenants with the same scope and scratch key keep separate containers, volumes and networks", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const tenants = [randomUUID(), randomUUID()];
  const scope = scopeId("personal", "U20");
  for (const options of [undefined, { scratch: { key: "shared-key" } }]) {
    const [first, second] = await Promise.all(
      tenants.map((tenant) => withTenant(tenant, () => sb.provision(scope, options))),
    );
    assert.notEqual(first!.id, second!.id);
    assert.equal(fake.volumes.size, options ? 0 : 2);
    await withTenant(tenants[0]!, () => sb.teardown(first!, { destroy: true }));
    assert.equal(fake.networks.has(localNetworkName(first!.id)), false);
    assert.equal(fake.networks.has(localNetworkName(second!.id)), true);
    assert.equal(fake.volumes.size, options ? 0 : 1);
    fake.containers.get(second!.id)!.args = fake.containers
      .get(second!.id)!
      .args.filter((arg) => arg !== "--cap-drop=CAP_NET_RAW");
    await assert.rejects(sb.run(second!, "true"), /must be provisioned again/);
    const resumed = await withTenant(tenants[1]!, () => makeSandbox(fake).provision(scope, options));
    assert.equal(resumed.id, second!.id);
    assert.equal(fake.containers.get(resumed.id)!.args.includes("--cap-drop=CAP_NET_RAW"), true);
    await withTenant(tenants[1]!, () =>
      options ? sb.teardown(second!, { destroy: true }) : makeSandbox(fake).destroyScope!(scope),
    );
    assert.equal(fake.containers.has(second!.id), false);
    assert.equal(fake.volumes.size, 0);
  }
});

test("concurrent teardown and provision for one scope serialize (no stop of a fresh user)", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const scope = scopeId("personal", "U22");
  const h1 = await sb.provision(scope);
  const [, h2] = await Promise.all([sb.teardown(h1), sb.provision(scope)]);
  assert.equal(fake.containers.get(h2.id)!.running, true);
  const r = await sb.run(h2, "echo alive");
  assert.equal(r.stdout.trim(), "alive");
  await sb.teardown(h2);
  assert.equal(fake.containers.get(h2.id)!.running, false);
});

test("a replacement core reattaches to an already-running sandbox", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake, { coreContainer: "qm-test-core", fetchImpl: stubDaemon });
  const scope = scopeId("personal", "U39");
  const first = await sb.provision(scope);
  const connection = `${localNetworkName(first.id)}|qm-test-core`;
  assert.equal(fake.connections.has(connection), true);
  fake.connections.delete(connection);
  const second = await sb.provision(scope);
  assert.equal(second.id, first.id);
  assert.equal(fake.connections.has(connection), true);
  await sb.teardown(first);
  await sb.teardown(second, { destroy: true });
});

test("containerized core joins each sandbox network and reaches the daemon by container name", async () => {
  const fake = installFakeDocker(daemonPort);
  fake.coreForwarding = true;
  await assert.rejects(makeSandbox(fake, { coreContainer: "qm-test-core" }).provision("blocked"), /ip_forward=0/);
  assert.equal(fake.runCount, 0);
  fake.coreForwarding = false;
  const seen: string[] = [];
  const fetchImpl: typeof fetch = (input) => (seen.push(input.toString()), stubDaemon(input));
  const sb = makeSandbox(fake, { coreContainer: "qm-test-core", fetchImpl });
  const h = await sb.provision(scopeId("personal", "U40"));
  const args = fake.containers.get(h.id)!.args;
  assert.equal(args.includes("-p"), false);
  assert.equal(fake.connections.has(`${localNetworkName(h.id)}|qm-test-core`), true);
  assert.ok(seen.includes(`http://${h.id}:8080/health`));
  await sb.teardown(h, { destroy: true });
  assert.equal(fake.connections.has(`${localNetworkName(h.id)}|qm-test-core`), false);
});

test("core attachment trusts the core's actual networks, not docker's connect error", async () => {
  const fake = installFakeDocker(daemonPort);
  const scope = scopeId("personal", "U42");
  const sb = makeSandbox(fake, { coreContainer: "qm-test-core", fetchImpl: stubDaemon });
  const first = await sb.provision(scope);
  const again = await sb.provision(scope);
  assert.equal(again.id, first.id);
  fake.connections.delete(`${localNetworkName(first.id)}|qm-test-core`);
  const refusing = makeSandbox(fake, {
    coreContainer: "qm-test-core",
    fetchImpl: stubDaemon,
    dockerExec: async (args: string[]) =>
      args[1] === "connect" ? { code: 1, stdout: "", stderr: "endpoint already exists" } : fake.dockerExec(args),
  });
  await assert.rejects(refusing.provision(scope), /network connect .* failed: endpoint already exists/);
});

test("a computer's size is the container's limits and a resize updates the running container", async () => {
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake);
  const sized = await sb.provision(scopeId("personal", "U41"), { size: { memoryGb: 3, cpus: 2 } });
  const args = fake.containers.get(sized.id)!.args;
  assert.equal(args[args.indexOf("--memory") + 1], "3g");
  assert.equal(args[args.indexOf("--cpus") + 1], "2");
  await sb.resizeComputer!(scopeId("personal", "U41"), { memoryGb: 6 });
  assert.deepEqual(args.slice(-4), ["--memory", "6g", "--memory-swap", "12g"]);
  const unsized = await sb.provision(scopeId("personal", "U42"));
  assert.equal(fake.containers.get(unsized.id)!.args.includes("--memory"), false);
});

test("a computer's chosen image is the image its container runs", async () => {
  const fake = installFakeDocker(daemonPort);
  const chosenScope = scopeId("personal", "U51");
  const sb = makeSandbox(fake, { imageFor: async (id: string) => (id === chosenScope ? "toolchain:1" : undefined) });
  const chosen = await sb.provision(chosenScope);
  const plain = await sb.provision(scopeId("personal", "U52"));
  assert.equal(fake.containers.get(chosen.id)!.args.at(-1), "toolchain:1");
  assert.notEqual(fake.containers.get(plain.id)!.args.at(-1), "toolchain:1");
});

test("the boot tenant keeps its existing local sandbox names", async () => {
  const tenant = randomUUID();
  const name = localContainerName("existing-scope");
  await bindBootTenant(async () => tenant);
  const bootTenantName = withTenant(tenant, () => localContainerName("existing-scope"));
  assert.equal(bootTenantName, name);
});

test("deployment-layer tool files install with declared mode and update when the layer changes", async () => {
  const [tool, lib] = [`${tmp}/layer-bin/demo-tool`, `${tmp}/layer-lib/data.txt`];
  let files = [
    { to: tool, mode: "0755", content: "#!/bin/sh\necho v1\n" },
    { to: lib, mode: "0644", content: "v1" },
  ];
  const sb = makeSandbox(installFakeDocker(daemonPort), { layerToolFiles: () => files });
  const scope = scopeId("personal", "U-layer-tools");
  assert.equal((await sb.run(await sb.provision(scope), tool)).stdout.trim(), "v1");
  assert.deepEqual([statSync(tool).mode & 0o777, statSync(lib).mode & 0o777], [0o755, 0o644]);
  files = [{ to: tool, mode: "0755", content: "#!/bin/sh\necho v2\n" }];
  assert.equal((await sb.run(await sb.provision(scope), tool)).stdout.trim(), "v2");
});

test("profile advertises extraTools, persistent provisions link credentialPaths, and scratch skips cred links", async () => {
  const extraTools = ["gcloud (layer)", "acme"];
  const credHome = join(tmp, "cred-home");
  const scratchHome = join(tmp, "scratch-home");
  const creds = [{ path: ".config/demo/token", kind: "file" as const }];
  const fake = installFakeDocker(daemonPort);
  const sb = makeSandbox(fake, { homeDir: credHome, extraTools, credentialPaths: creds });
  assert.ok(sb.profile.spec?.tools?.includes("acme"));
  assert.equal(sb.profile.spec?.notInstalled?.includes("gcloud"), false);
  await sb.provision(scopeId("personal", "U-cred-paths"));
  assert.equal(lstatSync(join(credHome, ".config/demo/token")).isSymbolicLink(), true);
  const scratchSb = makeSandbox(fake, { homeDir: scratchHome, credentialPaths: creds });
  await scratchSb.provision(scopeId("personal", "U-scratch-creds"), { scratch: { key: "no-creds" } });
  assert.equal(existsSync(join(scratchHome, ".config/demo/token")), false);
  assert.equal(existsSync(join(scratchHome, ".aws")), false);
});
