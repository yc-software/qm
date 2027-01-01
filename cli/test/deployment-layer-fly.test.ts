import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentLayerBundle, syncDeploymentLayer } from "../src/deployment-layer.ts";
import { flyDeploymentLayerTransport } from "../src/backends/fly.ts";
import { makeConfig, withEnv, writeLayer } from "./deployment-layer-fixture.ts";

function layerDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qm-layer-fly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeLayer(dir);
  return dir;
}

function fakeFly(dir: string, body: string): string {
  const bin = join(dir, "fake-fly.cjs");
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs = require("node:fs");\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function fakeFlyStatus(dir: string, extra = ""): string {
  return fakeFly(
    dir,
    `
const args = process.argv.slice(2);
${extra}
if (args[0] === "status") {
  console.log(
    JSON.stringify({
      Machines: [
        { id: "machine-stale", state: "stopped" },
        { id: "machine-core", state: "started" },
      ],
    }),
  );
  process.exit(0);
}
process.exit(1);
`,
  );
}

interface CapturedFlyExec {
  url: string;
  authorization: string;
  body: { command?: unknown; stdin?: unknown; timeout?: unknown };
}

async function withFlyMachineExec<T>(stdout: string, fn: (captured: CapturedFlyExec[]) => Promise<T>): Promise<T> {
  const captured: CapturedFlyExec[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    const headers = new Headers(init?.headers);
    captured.push({
      url,
      authorization: headers.get("authorization") ?? "",
      body: init?.body ? (JSON.parse(String(init.body)) as CapturedFlyExec["body"]) : {},
    });
    return new Response(JSON.stringify({ stdout, exit_code: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    return await fn(captured);
  } finally {
    globalThis.fetch = previous;
  }
}

function flySync(bin: string, dir: string, allowUnavailable?: boolean): Promise<void> {
  return withEnv({ FLY_BIN: bin, FLY_API_TOKEN: "test-token" }, () =>
    syncDeploymentLayer({
      config: makeConfig("http://example.invalid"),
      transport: flyDeploymentLayerTransport,
      configDir: dir,
      sandboxDir: join(dir, "sandbox"),
      ...(allowUnavailable !== undefined ? { allowUnavailable } : {}),
      ...(allowUnavailable ? { wait: async () => {} } : {}),
    }),
  );
}

test("fly sync carries the exact bundle in bounded exec arguments", async (t) => {
  const dir = layerDir(t);
  writeFileSync(join(dir, "sandbox", "skills", "a", "SKILL.md"), "x".repeat(100_000));
  const argsLog = join(dir, "args.log");
  const bin = fakeFlyStatus(
    dir,
    `fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));`,
  );
  const bundle = JSON.stringify(deploymentLayerBundle(join(dir, "sandbox")));
  const captured = await withFlyMachineExec(
    `QM_LAYER_RESPONSE=${JSON.stringify({ status: 200, body: JSON.stringify({ version: 7, contentHash: "abcdef123456" }) })}`,
    async (captured) => {
      await flySync(bin, dir);
      return captured;
    },
  );
  assert.equal(captured.length, 1);
  const request = captured[0]!;
  assert.equal(request.url, "https://api.machines.dev/v1/apps/acme-core/machines/machine-core/exec");
  assert.equal(request.authorization, "Bearer test-token");
  assert.equal(request.body.stdin, undefined, "the transport does not rely on Machines exec stdin");
  assert.equal(request.body.timeout, 120);
  assert.ok(Array.isArray(request.body.command));
  const command = request.body.command as string[];
  assert.deepEqual(command.slice(0, 2), ["node", "-e"]);
  assert.equal(
    Buffer.from(command.slice(3).join(""), "base64").toString("utf8"),
    bundle,
    "the full bundle reaches the remote script",
  );
  assert.ok(command.slice(3).every((arg) => Buffer.byteLength(arg) <= 64 * 1024));
  assert.ok(command.length > 4, "large bundles are split across arguments");
  assert.deepEqual(JSON.parse(readFileSync(argsLog, "utf8")) as string[], ["status", "-a", "acme-core", "--json"]);
});

test("a 202 degraded response is accepted and warns with the core's persisted-but-partial message", async (t) => {
  const dir = layerDir(t);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...parts: unknown[]) => void warnings.push(parts.join(" ")));
  const bin = fakeFlyStatus(dir);
  await withFlyMachineExec(
    `QM_LAYER_RESPONSE=${JSON.stringify({ status: 202, body: JSON.stringify({ status: "degraded", version: 8, contentHash: "abc", durable: true, message: "skill collision" }) })}`,
    () => flySync(bin, dir),
  );
  assert.ok(warnings.some((line) => /persisted but only partially applied: skill collision/.test(line)));
});

test("a remote-script error (signing secret missing on core) is NOT deferrable as core-unreachable", async (t) => {
  const dir = layerDir(t);
  const bin = fakeFlyStatus(dir);
  await withFlyMachineExec(
    `QM_LAYER_ERROR=${JSON.stringify({ message: "CORE_SIGNING_SECRET is not set on core" })}`,
    () =>
      assert.rejects(
        () => flySync(bin, dir, true),
        /could not sync deployment layer: .*CORE_SIGNING_SECRET is not set on core/,
      ),
  );
});

test("a remote connection failure (core process down inside the VM) IS deferrable", async (t) => {
  const dir = layerDir(t);
  const bin = fakeFlyStatus(dir);
  await withFlyMachineExec(
    `QM_LAYER_ERROR=${JSON.stringify({ message: "fetch failed", code: "ECONNREFUSED" })}`,
    async () => {
      await flySync(bin, dir, true);
      await assert.rejects(() => flySync(bin, dir), /could not sync deployment layer/);
    },
  );
});

test("a fly-ssh transport failure defers under allowUnavailable, but a missing app never does", async (t) => {
  const dir = layerDir(t);
  await flySync(fakeFly(dir, `console.error("Error: tunnel unavailable"); process.exit(1);`), dir, true);
  const missingApp = fakeFly(dir, `console.error("Error: Could not find App 'acme-core'"); process.exit(1);`);
  await assert.rejects(() => flySync(missingApp, dir, true), /Fly app acme-core not found/);
});
