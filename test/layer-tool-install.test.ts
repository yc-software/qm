import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLayerToolInstaller,
  layerToolContentSha,
  layerToolProbeScript,
  type LayerToolInstallIo,
} from "../src/sandbox/layer-tool-install.ts";
import type { LayerInstallFile } from "../src/deployment/load-layer.ts";

const SCRIPT = "#!/usr/bin/env node\nconsole.log('hi');\n";
const LIB = "export const x = 1;\n";
const FILES: LayerInstallFile[] = [
  { to: "/usr/local/bin/acme", mode: "0755", content: SCRIPT },
  { to: "/usr/local/lib/acme/lib.mjs", mode: "0644", content: LIB },
];
const probeFor = (files: readonly LayerInstallFile[]) =>
  layerToolProbeScript(files.map((f) => ({ to: f.to, mode: f.mode, sha: layerToolContentSha(f.content) })));

interface FakeIo extends LayerToolInstallIo {
  scripts: string[];
  writes: Array<{ abs: string; data: string }>;
}

function fakeIo(codes: { probe: number; verify?: number }, files: readonly LayerInstallFile[] = FILES): FakeIo {
  const scripts: string[] = [];
  const writes: Array<{ abs: string; data: string }> = [];
  const probe = probeFor(files);
  return {
    scripts,
    writes,
    async exec(script: string) {
      scripts.push(script);
      if (script === probe) return { code: codes.probe, stdout: "", stderr: "" };
      if (script.includes("chmod")) return { code: codes.verify ?? 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    async writeAbs(abs: string, data: Uint8Array) {
      writes.push({ abs, data: Buffer.from(data).toString("utf8") });
    },
  };
}

test("the probe checks every file's content hash and the exec bit only where the mode grants one", () => {
  const probe = probeFor(FILES);
  assert.ok(probe.startsWith("printf '%s\\n' "));
  assert.ok(probe.includes(`${layerToolContentSha(SCRIPT)}  /usr/local/bin/acme`));
  assert.ok(probe.includes(`${layerToolContentSha(LIB)}  /usr/local/lib/acme/lib.mjs`));
  assert.ok(probe.includes("| sha256sum -c --status && [ -x '/usr/local/bin/acme' ]"));
  assert.ok(!probe.includes("[ -x '/usr/local/lib/acme/lib.mjs' ]"));
});

test("a machine that already matches costs one probe and no transfer", async () => {
  const install = createLayerToolInstaller(() => FILES);
  const io = fakeIo({ probe: 0 });
  await install(io);
  assert.deepEqual(io.scripts, [probeFor(FILES)]);
  assert.deepEqual(io.writes, []);
});

test("a stale machine gets every file staged beside its target, chmodded, moved atomically, and re-probed", async () => {
  const install = createLayerToolInstaller(() => FILES);
  const io = fakeIo({ probe: 1 });
  await install(io);
  assert.equal(io.writes.length, 2);
  const [bin, lib] = io.writes;
  assert.ok(bin!.abs.startsWith("/usr/local/bin/.qm-"), bin!.abs);
  assert.ok(lib!.abs.startsWith("/usr/local/lib/acme/.qm-"), lib!.abs);
  assert.equal(bin!.data, SCRIPT);
  assert.equal(lib!.data, LIB);
  assert.equal(io.scripts[1], "mkdir -p '/usr/local/bin' '/usr/local/lib/acme'");
  const commit = io.scripts.at(-1)!;
  assert.ok(commit.includes(`chmod 0755 '${bin!.abs}' && mv -f '${bin!.abs}' '/usr/local/bin/acme'`));
  assert.ok(commit.includes(`chmod 0644 '${lib!.abs}' && mv -f '${lib!.abs}' '/usr/local/lib/acme/lib.mjs'`));
  assert.ok(commit.endsWith(probeFor(FILES)), "the commit step re-runs the probe so a bad copy never reports healthy");
});

test("a failed post-install verification removes the staged files and throws", async () => {
  const install = createLayerToolInstaller(() => FILES);
  const io = fakeIo({ probe: 1, verify: 1 });
  await assert.rejects(install(io), /verification failed/);
  const cleanup = io.scripts.at(-1)!;
  assert.ok(cleanup.startsWith("rm -f "));
  assert.ok(cleanup.includes(io.writes[0]!.abs) && cleanup.includes(io.writes[1]!.abs));
});

test("the installer reads the live file list on every provision, so a layer update ships new bytes", async () => {
  let files: LayerInstallFile[] = FILES;
  const install = createLayerToolInstaller(() => files);
  await install(fakeIo({ probe: 1 }, files));
  files = [{ to: "/usr/local/bin/acme", mode: "0755", content: "#!/bin/sh\necho v2\n" }];
  const io = fakeIo({ probe: 1 }, files);
  await install(io);
  assert.equal(io.writes.length, 1);
  assert.equal(io.writes[0]!.data, "#!/bin/sh\necho v2\n");
  assert.ok(io.scripts[0]!.includes(layerToolContentSha("#!/bin/sh\necho v2\n")));
});

test("a layer with no install files never touches the machine", async () => {
  const install = createLayerToolInstaller(() => []);
  const io = fakeIo({ probe: 1 }, []);
  await install(io);
  assert.deepEqual(io.scripts, []);
  assert.deepEqual(io.writes, []);
});

test("combined preparation still runs with no deployment tools", async () => {
  const io = fakeIo({ probe: 0 });
  await createLayerToolInstaller(() => [])(io, "mkdir -p /workspace");
  assert.deepEqual(io.scripts, ["mkdir -p /workspace"]);
  assert.equal(io.writes.length, 0);
});

test("failed preparation cannot be mistaken for an outdated tool", async () => {
  const io = fakeIo({ probe: 0 });
  io.exec = async () => ({ code: 125, stdout: "", stderr: `${"x".repeat(300)} permission denied` });
  await assert.rejects(
    createLayerToolInstaller(() => FILES)(io, "false"),
    /provision prep failed.*x{300} permission denied/,
  );
  assert.equal(io.writes.length, 0);
});

test("combined preparation installs outdated tools and snapshots the desired files once", async () => {
  let reads = 0;
  const io = fakeIo({ probe: 1 });
  const exec = io.exec;
  io.exec = async (script, timeout) => {
    if (script.startsWith("(mkdir")) {
      io.scripts.push(script);
      return { code: 44, stdout: "", stderr: "" };
    }
    return exec(script, timeout);
  };
  await createLayerToolInstaller(() => {
    reads++;
    return FILES;
  })(io, "mkdir -p /workspace");
  assert.equal(reads, 1);
  assert.equal(io.writes.length, FILES.length);
  assert.ok(io.scripts.at(-1)!.includes("chmod 0755"));
});

test("a timed-out combined preparation fails without writing deployment tools", async () => {
  const io = fakeIo({ probe: 0 });
  io.exec = async () => ({ code: 124, stdout: "", stderr: "timeout" });
  await assert.rejects(createLayerToolInstaller(() => FILES)(io, "sleep 100"), /provision prep failed/);
  assert.equal(io.writes.length, 0);
});

test("silent timeouts, exit 1 kills, and silent exits fail prep without installing tools", async () => {
  const io = fakeIo({ probe: 0 });
  io.exec = async () => ({ code: 1, stdout: "", stderr: "", timedOut: true });
  await assert.rejects(createLayerToolInstaller(() => FILES)(io, "sleep 100"), /timed out after 60s with no output/);
  io.exec = async () => ({ code: 1, stdout: "", stderr: "", timedOut: false });
  await assert.rejects(createLayerToolInstaller(() => FILES)(io, "mkdir -p /w"), /exit 1 with no output/);
  await assert.rejects(createLayerToolInstaller(() => [])(io, "mkdir -p /w"), /exit 1 with no output/);
  io.exec = async () => ({ code: 124, stdout: "", stderr: "", timedOut: true });
  await assert.rejects(createLayerToolInstaller(() => FILES)(io), /probe failed.*timed out after 60s/);
  assert.equal(io.writes.length, 0);
});
