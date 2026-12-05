import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { userInfo } from "node:os";
import { mock, test } from "node:test";

const spawned = [];
mock.module("node:child_process", {
  namedExports: {
    spawn: (file, args, options) => {
      spawned.push({ file, args, options });
      return childProcess.spawn("/bin/sh", file === "desk" ? ["-c", "sleep 30"] : args.slice(5), options);
    },
  },
});
mock.module("../desk.mjs", { namedExports: { binary: "desk" } });
const { runShell, stopShell } = await import("../shell.mjs");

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
  assert.ok(!result.stderr.includes("leak"));
  assert.equal(
    result.stdout,
    `${"a".repeat(25_000)}\n[100004 characters omitted: computer.run keeps the first and last 25000]\n${"a".repeat(24_996)}END\n`,
  );
  assert.equal(options.cwd, "/");
});

test("deadlines and stops kill the whole process group", async () => {
  const late = await runShell("sleep 30 & wait", undefined, Date.now() + 200);
  assert.equal(late.timedOut, true);
  const stopped = runShell("sleep 30", undefined, Date.now() + 10_000);
  setTimeout(stopShell, 100);
  assert.equal((await stopped).signal, "SIGKILL");
  await assert.rejects(runShell("true", "/nope", Date.now() + 1000), { message: "No such directory: /nope" });
});

test("Windows runs PowerShell inside desk's kill-on-close job in the home folder and kills desk at the deadline", async (t) => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  spawned.length = 0;
  process.env.QM_SECRET = "leak";
  const result = await runShell("Get-Process", undefined, Date.now() + 200);
  const [{ file, args, options }] = spawned;
  assert.deepEqual(
    [file, args.slice(0, 7), args[7].endsWith("Get-Process"), options.cwd, options.env.QM_SECRET, options.env.PATH],
    [
      "desk",
      ["run", "--", "powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
      true,
      userInfo().homedir,
      undefined,
      process.env.PATH,
    ],
  );
  assert.deepEqual([result.timedOut, result.signal], [true, "SIGKILL"]);
});
