import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CommandDetached, commandGone, dropScript, killableScript, runAbortable } from "../src/sandbox/exec-kill.ts";
import { createSpritesSandbox } from "../src/sandbox/sprites-sandbox.ts";
import { ProcessSessionGoneError } from "../src/sandbox/exec-process-session.ts";
import type { ExecOptions, Sandbox, SandboxHandle } from "../src/sandbox/sandbox.ts";
import type { BackgroundExecBroker } from "../src/connectors/background-exec-broker.ts";
import { NeedsApproval, createToolContext } from "../src/tools/primitives.ts";
import { scopeId } from "../src/types.ts";
import { installFakeSprites, type FakeSprites } from "./support/fake-sprites.ts";
import { testAdvisoryLock, testMap } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const linux = { skip: spawnSync("setsid", ["true"]).status !== 0 };
type Ran = { code: number; stdout: string; stderr: string };
const filesOf = (id: string) => existsSync(join(homedir(), ".agent-proc", id));
const alive = (tag: string) => spawnSync("pgrep", ["-f", `sleep ${tag}`]).status === 0;

function sh(script: string, dropped?: AbortSignal): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn("sh", [], { stdio: "pipe" });
    const ran: Ran = { code: -1, stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => (ran.stdout += chunk));
    child.stderr.on("data", (chunk) => (ran.stderr += chunk));
    child.on("close", (code) => resolve({ ...ran, code: code ?? -1 }));
    dropped?.addEventListener("abort", () => child.kill("SIGTERM"));
    child.stdin.end(script);
  });
}
const run = (command: string, opts: ExecOptions, dropped?: AbortSignal) =>
  runAbortable(
    opts,
    command,
    (script) => sh(script, dropped),
    (script) => sh(script),
    "test",
  );
const collect = (processId: string, timeoutMs = 60_000) =>
  run("", { processId, attach: true, timeoutMs, signal: new AbortController().signal });

async function leftRunning(command: string, timeoutMs = 60_000): Promise<string> {
  const turn = new AbortController();
  const shutdown = new AbortController();
  const dropped = new AbortController();
  const running = run(command, { signal: turn.signal, detach: shutdown.signal, timeoutMs }, dropped.signal);
  await sleep(400);
  shutdown.abort();
  turn.abort();
  const left = await running.then(
    () => assert.fail("a shutdown must not return a result"),
    (error: unknown) => error,
  );
  assert.ok(left instanceof CommandDetached);
  dropped.abort();
  return left.processId;
}

test("a command returns its output and exit code and leaves nothing behind", linux, async () => {
  const processId = randomUUID();
  const opts = { signal: new AbortController().signal, processId, timeoutMs: 60_000 };
  assert.deepEqual(await run("echo out; echo err >&2; exit 3", opts), { code: 3, stdout: "out\n", stderr: "err\n" });
  assert.equal(filesOf(processId), false);
  const large = await run(`cat <<'E' | wc -c\n${"x".repeat(200_000)}\nE`, { ...opts, processId: randomUUID() });
  assert.equal(large.stdout.trim(), "200001");
});

test("a shutdown leaves the command running, and its whole result is collected later, repeatably", linux, async () => {
  const processId = await leftRunning("echo one; sleep 1.5; echo two; echo warn >&2; exit 7");
  const expected = { code: 7, stdout: "one\ntwo\n", stderr: "warn\n" };
  assert.deepEqual(await collect(processId), expected);
  assert.deepEqual(await collect(processId), expected);
  await sh(dropScript(processId));
  assert.equal(commandGone(await collect(processId), processId), true);
  assert.equal(commandGone(expected, processId), false);
});

test("a command that ends as the shutdown lands is reported gone, not half-read", linux, async () => {
  const turn = new AbortController();
  const shutdown = new AbortController();
  let finished = (): void => {};
  const held = new Promise<void>((resolve) => (finished = resolve));
  const running = runAbortable(
    { signal: turn.signal, detach: shutdown.signal },
    "echo done",
    (script) => sh(script).then(() => (finished(), new Promise<Ran>(() => {}))),
    (script) => sh(script),
    "test",
  );
  await held;
  shutdown.abort();
  turn.abort();
  const left = await running.catch((error: unknown) => error);
  assert.ok(left instanceof CommandDetached);
  assert.equal(commandGone(await collect(left.processId), left.processId), true);
});

test("a stop kills the command's whole group and returns what it printed", linux, async () => {
  const tag = `${Date.now() % 100_000}1`;
  const turn = new AbortController();
  const running = run(`echo one; bash -c 'sleep ${tag}'; echo two`, { signal: turn.signal, timeoutMs: 60_000 });
  await sleep(400);
  turn.abort();
  assert.deepEqual(await running, { code: 137, stdout: "one\n", stderr: "" });
  assert.equal(alive(tag), false);
});

test("a command's own timeout stops its group and reports 124 with its output, attached or not", linux, async () => {
  const tag = `${Date.now() % 100_000}2`;
  const command = `echo one; bash -c 'sleep ${tag}'; echo two`;
  const timed = await run(command, { signal: new AbortController().signal, timeoutMs: 1000 });
  assert.deepEqual(timed, { code: 124, stdout: "one\n", stderr: "" });
  const processId = await leftRunning(command, 1000);
  const late = await collect(processId);
  assert.deepEqual([late.code, late.stdout], [124, "one\n"]);
  const waited = await leftRunning(command, 60_000);
  const cut = await collect(waited, 1000);
  assert.deepEqual([cut.code, cut.stdout], [124, "one\n"]);
  await sleep(200);
  assert.equal(alive(tag), false);
});

test("the transport's TERM stops the group and reports 124 while the command is attached", linux, () => {
  const tag = `${Date.now() % 100_000}3`;
  const script = killableScript(`echo one; bash -c 'sleep ${tag}'; echo two`, randomUUID());
  const r = spawnSync("timeout", ["1", "sh", "-c", script], { encoding: "utf8" });
  assert.deepEqual([r.status, r.stdout], [124, "one\n"]);
  assert.equal(alive(tag), false);
});

test(
  "execute hands a command over at shutdown and a later call collects it without a new approval",
  linux,
  async () => {
    const held: unknown[] = [];
    let approvals = 1;
    const ctx = createToolContext({
      tenant: testTenant,
      sandbox: {
        run: (_handle: SandboxHandle, script: string, opts?: ExecOptions) =>
          runAbortable(opts, script, (wrapped) => sh(wrapped).then((ran) => ({ ...ran, timedOut: false })), sh, "test"),
      } as unknown as Sandbox,
      provision: async () => ({ id: "box", rootDir: "/tmp", resourceId: "computer-1" }),
      backgroundBroker: {
        adopt: async (handle, id, _command, ttlMs) => void held.push([handle.resourceId, id, ttlMs]),
        release: async (_handle, id) => void held.push(["released", id]),
      } as BackgroundExecBroker,
      writableScopeId: scope,
      readOnlyScopeIds: [],
      commandPolicy: () => ({ mode: "denylist", rules: [{ pattern: "sleep", decision: "require_approval" }] }),
      authorizeCommand: () => approvals-- > 0,
      grantedHandles: [],
      deploy: {} as never,
      acl: {} as never,
      createdBy: "U1",
    });
    const command = "echo one; sleep 1; echo two; exit 7";
    const turn = new AbortController();
    const shutdown = new AbortController();
    const processId = randomUUID();
    const first = ctx.execute(command, { signal: turn.signal, detach: shutdown.signal, processId, timeoutSeconds: 90 });
    await sleep(400);
    shutdown.abort();
    turn.abort();
    await assert.rejects(first, CommandDetached);
    assert.deepEqual(held, [["computer-1", processId, 90_000]], "the computer is held for the running command");

    const again = new AbortController();
    const second = ctx.execute(command, { signal: again.signal, detach: again.signal, processId, attach: true });
    await sleep(100);
    again.abort();
    await assert.rejects(second, CommandDetached);
    assert.equal(held.length, 1, "a second shutdown keeps the one hold");

    const collected = await ctx.execute(command, { signal: new AbortController().signal, processId, attach: true });
    assert.deepEqual([collected.code, collected.stdout, collected.timedOut], [7, "one\ntwo\n", false]);
    await collected.settle!();
    assert.equal(filesOf(processId), false);
    await assert.rejects(ctx.execute(command, { processId, attach: true }), ProcessSessionGoneError);
    assert.deepEqual(held.slice(1), [
      ["released", processId],
      ["released", processId],
    ]);
    await assert.rejects(ctx.execute(command), NeedsApproval);
  },
);

let ff: FakeSprites;
before(() => {
  ff = installFakeSprites();
});
after(() => ff.cleanup());

function sprites(): Sandbox {
  return createSpritesSandbox({
    initializationStore: testMap(),
    advisoryLock: testAdvisoryLock(),
    token: "test-token",
    baseUrl: ff.baseUrl,
  });
}
const scope = scopeId("personal", "U1");

test("run() with a signal wraps the command in the killable process group; without a signal it does not", async () => {
  const sb = sprites();
  const h = await sb.provision(scope);

  let mark = ff.execScripts().length;
  await sb.run(h, "true");
  assert.ok(!ff.execScripts()[mark]!.includes("setsid"), "no signal ⇒ the un-killable path is unchanged");

  mark = ff.execScripts().length;
  await sb.run(h, "true", { signal: new AbortController().signal });
  assert.ok(ff.execScripts()[mark]!.includes("exec setsid sh -c"), "a signal ⇒ the command runs killable");
});

test("run(): an already-aborted signal never starts the command", async () => {
  const sb = sprites();
  const h = await sb.provision(scope);

  const before = ff.execScripts().length;
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(sb.run(h, "true", { signal: ctrl.signal }), /aborted/i);
  assert.equal(ff.execScripts().length, before);
});
