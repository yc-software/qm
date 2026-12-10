import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import os from "node:os";
import { mock, test } from "node:test";

const spawned = [];
mock.module("node:child_process", {
  namedExports: {
    spawn: (file, args, options) => {
      spawned.push({ file, args, options });
      return childProcess.spawn("/bin/sh", file === "sandbox-exec" ? args.slice(5) : args, options);
    },
  },
});
const { execShell, runShell, stopLocalShell, stopShell } = await import("../shell.mjs");

test("runs sandboxed in a scrubbed login shell and keeps the head and tail of long output", async () => {
  process.env.QM_SECRET = "leak";
  const result = await runShell(
    `echo "$QM_SECRET" >&2; head -c 150000 /dev/zero | tr '\\0' a; echo END`,
    "/",
    Date.now() + 10_000,
  );
  const [{ file, args, options }] = spawned;
  assert.equal(file, "sandbox-exec");
  assert.ok(args[3].startsWith("(version 1)\n\n(deny default)"));
  assert.equal(args[5], "-lc");
  assert.equal(result.exitCode, 0);
  assert.equal(options.env.QM_SECRET, undefined);
  assert.equal(args[1], `TMP=${options.env.TMPDIR}`);
  assert.equal(options.env.TMPPREFIX, `${options.env.TMPDIR}/zsh`);
  assert.ok(!result.stderr.includes("leak"));
  assert.equal(
    result.stdout,
    `${"a".repeat(25_000)}\n[100004 characters omitted: the shell keeps the first and last 25000]\n${"a".repeat(24_996)}END\n`,
  );
  assert.equal(options.cwd, "/");
});

test("local commands run unsandboxed in the folder without the app's tokens", async () => {
  process.env.AGENT_API_TOKEN = "turn-token";
  const result = await execShell('echo "$AGENT_API_TOKEN|$HOME"; pwd', "/tmp", Date.now() + 10_000);
  const { file, args, options } = spawned.at(-1);
  assert.equal(file, os.userInfo().shell);
  assert.equal(args[0], "-lc");
  assert.equal(result.stdout, `|${os.homedir()}\n${realpathSync("/tmp")}\n`);
  assert.equal(options.detached, true);
});

test("deadlines and stops terminate the whole process group", async () => {
  const late = await runShell("sleep 30 & wait", undefined, Date.now() + 200);
  assert.equal(late.timedOut, true);
  const stopped = runShell("sleep 30", undefined, Date.now() + 10_000);
  setTimeout(stopShell, 100);
  assert.equal((await stopped).signal, "SIGTERM");
  const stubborn = execShell("trap '' TERM; sleep 30 & wait", "/", Date.now() + 10_000);
  const sandboxed = runShell("sleep 1; echo done", undefined, Date.now() + 10_000);
  setTimeout(stopLocalShell, 100);
  assert.equal((await stubborn).signal, "SIGKILL");
  assert.equal((await sandboxed).stdout, "done\n");
  await assert.rejects(runShell("true", "/nope", Date.now() + 1000), { message: "No such directory: /nope" });
});
