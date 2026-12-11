import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

const spawned = [];
mock.module("node:child_process", {
  namedExports: {
    spawn: (file, args, options) => {
      spawned.push({ file, args, options });
      return childProcess.spawn("/bin/sh", args.slice(args.indexOf("-lc")), options);
    },
  },
});
const { runShell, stopShell } = await import("../shell.mjs");

test("runs in a scrubbed login shell, sandboxed unless unsandboxed, and keeps the head and tail of long output", async () => {
  process.env.QM_SECRET = "leak";
  const result = await runShell(
    `echo "$QM_SECRET" >&2; head -c 150000 /dev/zero | tr '\\0' a; echo END`,
    "/",
    Date.now() + 10_000,
  );
  const [{ file, args, options }] = spawned;
  assert.equal(file, "sandbox-exec");
  assert.ok(args[9].startsWith("(version 1)\n\n(deny default)"));
  assert.equal(args[11], "-lc");
  assert.equal(result.exitCode, 0);
  assert.equal(options.env.QM_SECRET, undefined);
  assert.equal(args[1], `TMP=${options.env.TMPDIR}`);
  assert.equal(options.env.TMPPREFIX, `${options.env.TMPDIR}/zsh`);
  assert.ok(!result.stderr.includes("leak"));
  assert.equal(
    result.stdout,
    `${"a".repeat(25_000)}\n[100004 characters omitted: computer.run keeps the first and last 25000]\n${"a".repeat(24_996)}END\n`,
  );
  assert.equal(options.cwd, "/");
  await runShell("true", "/", Date.now() + 10_000, { unsandboxed: true });
  assert.deepEqual([spawned[1].file, spawned[1].args], [options.env.SHELL, ["-lc", "true"]]);
});

test("a call's folder is writable from inside it, and its command prefix also gets the network", async () => {
  const tmp = realpathSync(os.tmpdir());
  const folder = mkdtempSync(path.join(tmp, "project-"));
  const limits = async (command, cwd, scope) => {
    await runShell(command, cwd, Date.now() + 10_000, scope);
    const { args } = spawned.at(-1);
    return [args[5], args[7]];
  };
  const scope = { folder, commandPrefix: "echo hi" };
  assert.deepEqual(await limits("true", "/", {}), [`WRITE=${tmp}`, "NETWORK=0"]);
  assert.deepEqual(await limits("echo hi there", undefined, scope), [`WRITE=${folder}`, "NETWORK=1"]);
  assert.deepEqual(await limits("echo hi; true", folder, scope), [`WRITE=${folder}`, "NETWORK=0"]);
  assert.deepEqual(await limits("echo hi", "/", scope), [`WRITE=${tmp}`, "NETWORK=0"]);
  symlinkSync(folder, `${folder}-link`);
  await assert.rejects(runShell("true", "/", Date.now() + 1000, { folder: `${folder}-link` }), {
    message: `folder must be a real path: pass ${folder}`,
  });
  await assert.rejects(runShell("true", "/", Date.now() + 1000, { folder: "/" }), /not the home folder or above it/);
});

test("deadlines and stops end the whole process group with SIGTERM, then SIGKILL if it lingers", async () => {
  const late = await runShell("sleep 30 & wait", undefined, Date.now() + 200);
  assert.equal(late.timedOut, true);
  const graceful = runShell("trap 'echo released; exit 3' TERM; sleep 30 & wait", undefined, Date.now() + 10_000);
  setTimeout(stopShell, 100);
  assert.deepEqual([(await graceful).exitCode, (await graceful).stdout], [3, "released\n"]);
  const stubborn = runShell("trap '' TERM; sleep 30", undefined, Date.now() + 10_000);
  setTimeout(stopShell, 100);
  assert.equal((await stubborn).signal, "SIGKILL");
  await assert.rejects(runShell("true", "/nope", Date.now() + 1000), { message: "No such directory: /nope" });
});
