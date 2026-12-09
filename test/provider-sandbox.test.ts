import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderSandbox } from "../src/sandbox/provider-sandbox.ts";
import type { SandboxProviderConfig } from "../src/sandbox/sandbox-provider-config.ts";

type Answer = { status?: number; body: unknown };
type Call = { op: string; headers: IncomingHttpHeaders; body: { name: string; script?: string; timeoutSec?: number } };

const cleanups: Array<() => void> = [];
after(() => cleanups.forEach((cleanup) => cleanup()));

async function provider(config: Partial<SandboxProviderConfig> = {}, starting = 0) {
  const home = mkdtempSync(join(tmpdir(), "provider-home-"));
  const calls: Call[] = [];
  const refusals: Answer[] = [];
  const answer = (call: Call): Promise<Answer> | Answer => {
    if (call.op === "ensure" && starting-- > 0) return { body: { state: "starting", detail: "booting" } };
    if (call.op === "ensure") return { body: { state: "ready", coldStart: true } };
    if (call.op === "delete") return { body: {} };
    return new Promise((done) =>
      execFile(
        "bash",
        ["-c", call.body.script!],
        { env: { ...process.env, HOME: home }, timeout: call.body.timeoutSec! * 1000 },
        (error, stdout, stderr) =>
          done({ body: { stdout, stderr, code: error ? Number(error.code ?? 1) : 0, timedOut: !!error?.killed } }),
      ),
    );
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const call = { op: req.url!.slice(1), headers: req.headers, body: JSON.parse(raw) };
      calls.push(call);
      const { status = 200, body } = (call.op === "exec" && refusals.shift()) || (await answer(call));
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  cleanups.push(() => (server.close(), rmSync(home, { recursive: true, force: true })));
  const sandbox = createProviderSandbox({
    provider: {
      id: "pool",
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: "pool-token",
      homeDir: home,
      actsAsCreator: true,
      ...config,
    },
    creatorOf: async (scope) => (scope === "sandbox-1" ? "alice@example.com" : undefined),
    defaultTimeoutSec: 60,
    credentialPaths: [],
  });
  return { sandbox, calls, refusals, home };
}

test("a provider's computer is ensured until ready, then runs commands and moves files as its creator", async () => {
  const { sandbox, calls, home } = await provider({}, 1);
  mkdirSync(join(home, ".aws"));
  const status: string[] = [];
  const handle = await sandbox.provision("sandbox-1", { onStatus: (text) => status.push(text) });
  assert.deepEqual(status, ["booting"]);
  assert.equal(handle.coldStart, true);
  assert.equal(lstatSync(join(home, ".aws")).isSymbolicLink(), false);
  assert.deepEqual(await sandbox.run(handle, "pwd; echo oops >&2; exit 3"), {
    stdout: `${home}/workspace\n`,
    stderr: "oops\n",
    code: 3,
    timedOut: false,
  });
  const bytes = Buffer.alloc(700 * 1024, 7);
  await sandbox.writeFileBytes(handle, "dir/big.bin", bytes);
  assert.ok(Buffer.from((await sandbox.readFileBytes(handle, "dir/big.bin"))!).equals(bytes));
  assert.equal(await sandbox.readFile(handle, "missing"), null);
  const exported = await sandbox.exportFiles!(handle, { include: ["workspace"] });
  assert.deepEqual(
    exported.map((entry) => entry.path),
    ["dir/big.bin"],
  );
  assert.throws(() => sandbox.exportFiles!(handle), /does not support exporting files outside the workspace/);
  await sandbox.destroyScope!("sandbox-1");
  assert.deepEqual([...new Set(calls.map((call) => call.op))], ["ensure", "exec", "delete"]);
  for (const call of calls) {
    assert.equal(call.headers.authorization, "Bearer pool-token");
    assert.equal(call.headers["x-qm-actor"], "alice@example.com");
    assert.equal(call.body.name, handle.id);
  }
  await assert.rejects(sandbox.provision("sandbox-2"), /no sandbox record names who created this computer/);
});

test("a provider's error reaches the caller with its code and message, and the next provision ensures again", async () => {
  const { sandbox, calls, refusals } = await provider();
  const handle = await sandbox.provision("sandbox-1");
  refusals.push({ status: 404, body: { error: { code: "not_found", message: "machine was reaped while idle" } } });
  await assert.rejects(sandbox.run(handle, "true"), /pool exec failed \(not_found\): machine was reaped while idle/);
  refusals.push({ status: 502, body: "bad gateway" });
  await assert.rejects(sandbox.run(handle, "true"), /unexpected answer: http 502 "bad gateway"/);
  await sandbox.provision("sandbox-1");
  assert.equal(calls.filter((call) => call.op === "ensure").length, 2);
});

test("a command allowed to run longer than maxExecSec runs detached and keeps its own timeout", async () => {
  const { sandbox, calls } = await provider({ maxExecSec: 1 });
  const handle = await sandbox.provision("sandbox-1");
  const result = await sandbox.run(handle, "sleep 2; echo done; exit 4", { timeoutMs: 30_000 });
  assert.deepEqual(result, { stdout: "done\n", stderr: "", code: 4, timedOut: false });
  assert.ok(calls.every((call) => call.op !== "exec" || call.body.timeoutSec! <= 1));
});
