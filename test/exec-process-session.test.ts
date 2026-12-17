import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachJobScript,
  createExecProcessSessions,
  type ExecProcessIo,
  JobLeftRunning,
  ProcessSessionGoneError,
  redactCommand,
  runJob,
  runJobScript,
  settleJob,
} from "../src/sandbox/exec-process-session.ts";
import { commandScript } from "../src/sandbox/sandbox-env.ts";
import type { ExecResult, SandboxHandle } from "../src/sandbox/sandbox.ts";
import { shq } from "../src/util/shell.ts";

function shellIo(home: string): ExecProcessIo {
  return {
    run(handle: SandboxHandle, command: string, opts): Promise<ExecResult> {
      return new Promise((resolve) => {
        const child = spawn(command, {
          shell: true,
          cwd: handle.rootDir,
          env: { ...process.env, HOME: home },
          timeout: opts?.timeoutMs ?? 30_000,
          killSignal: "SIGKILL",
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("close", (code, signal) =>
          resolve({ stdout, stderr, code: code ?? -1, timedOut: signal === "SIGKILL" }),
        );
      });
    },
  };
}

function fixture(): {
  proc: ReturnType<typeof createExecProcessSessions>;
  handle: SandboxHandle;
  io: ExecProcessIo;
  home: string;
} {
  const home = mkdtempSync(join(tmpdir(), "proc-home-"));
  const root = mkdtempSync(join(tmpdir(), "proc-root-"));
  const io = shellIo(home);
  return { proc: createExecProcessSessions(io), handle: { id: "t", rootDir: root }, io, home };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("a started process is reattachable: cursor reads stream its output then exit", async () => {
  const { proc, handle } = fixture();
  const { processId } = await proc.startProcess(handle, "for i in 1 2 3; do echo line$i; sleep 0.05; done");

  let cursor = 0;
  let out = "";
  for (let i = 0; i < 20 && !out.includes("line3"); i++) {
    const r = await proc.readProcess(handle, processId, { sinceCursor: cursor, waitMs: 500 });
    cursor = r.cursor;
    out += r.chunks;
    if (r.status.state === "exited") break;
  }
  assert.match(out, /line1/);
  assert.match(out, /line2/);
  assert.match(out, /line3/);

  await sleep(100);
  const final = await proc.readProcess(handle, processId, { sinceCursor: cursor, waitMs: 1000 });
  assert.equal(final.status.state, "exited");
});

test("listProcesses reports the live session (command redacted)", async () => {
  const { proc, handle } = fixture();
  const { processId } = await proc.startProcess(handle, "sleep 2");
  const sessions = await proc.listProcesses(handle);
  const mine = sessions.find((s) => s.processId === processId);
  assert.ok(mine, "the started process should be listed");
  assert.equal(mine!.status.state, "running");
});

test("writeStdin feeds a reattached process's stdin", async () => {
  const { proc, handle } = fixture();
  const { processId } = await proc.startProcess(handle, "cat");
  await sleep(100);
  await proc.writeStdin(handle, processId, "hello-stdin\n");

  let out = "";
  for (let i = 0; i < 20 && !out.includes("hello-stdin"); i++) {
    const r = await proc.readProcess(handle, processId, { sinceCursor: 0, waitMs: 300 });
    out = r.chunks;
    await sleep(50);
  }
  assert.match(out, /hello-stdin/);
  await proc.signalProcess(handle, processId, "KILL");
});

test("signalProcess stops a long-running process", async () => {
  const { proc, handle, io, home } = fixture();
  const { processId } = await proc.startProcess(handle, "sleep 30");
  await sleep(150);

  const procDir = `${home}/.agent-proc/${processId}`;
  const aliveProbe = async (): Promise<boolean> => {
    const r = await io.run(
      handle,
      `pid=$(cat "${procDir}/pid"); if kill -0 -"$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null; then echo ALIVE; else echo DEAD; fi`,
    );
    return r.stdout.includes("ALIVE");
  };
  assert.equal(await aliveProbe(), true, "the sleep process should be running before the signal");

  await proc.signalProcess(handle, processId, "TERM");

  let dead = false;
  for (let i = 0; i < 30 && !dead; i++) {
    if (!(await aliveProbe())) dead = true;
    else await sleep(100);
  }
  assert.equal(dead, true, "signalProcess(TERM) must terminate the running process");

  let state = "running";
  for (let i = 0; i < 30 && state === "running"; i++) {
    state = (await proc.readProcess(handle, processId, { sinceCursor: 0, maxBytes: 1 })).status.state;
    if (state === "running") await sleep(100);
  }
  assert.equal(state, "exited", "a TERM'd process must be recorded as exited (trap writes code), not stuck running");
});

test("signalProcess(KILL) records an exit even though the launcher trap can't catch SIGKILL", async () => {
  const { proc, handle } = fixture();
  const { processId } = await proc.startProcess(handle, "sleep 30");
  await sleep(150);
  await proc.signalProcess(handle, processId, "KILL");
  let state = "running";
  for (let i = 0; i < 30 && state === "running"; i++) {
    state = (await proc.readProcess(handle, processId, { sinceCursor: 0, maxBytes: 1 })).status.state;
    if (state === "running") await sleep(100);
  }
  assert.equal(state, "exited", "a KILL'd process must be recorded as exited via the signalProcess sentinel");
});

test("reading or writing an unknown process id is rejected", async () => {
  const { proc, handle } = fixture();
  const bogus = "00000000-0000-0000-0000-000000000000";
  await assert.rejects(proc.readProcess(handle, bogus), ProcessSessionGoneError);
  await assert.rejects(proc.writeStdin(handle, bogus, "x"), /writeStdin failed/);
});

test("redactCommand strips secret-bearing flags", () => {
  assert.match(redactCommand("gh auth login --with-token"), /--with-token/);
  assert.match(redactCommand("foo --token abcdef123"), /--token <redacted>/);
  assert.match(redactCommand("svc --client-secret=shh"), /<redacted>/);
});

test("redactCommand hides a token piped into --with-token", () => {
  for (const cmd of [
    "echo ghp_secretvalue12345 | gh auth login --with-token",
    'echo "ghp_secretvalue12345" | gh auth login --with-token',
    "printf ghp_secretvalue12345 | gh auth login --with-token",
    "echo -n ghp_secretvalue12345 | gh auth login --hostname x.test --with-token",
  ]) {
    const out = redactCommand(cmd);
    assert.ok(!out.includes("ghp_secretvalue12345"), `leaked in: ${out}`);
    assert.match(out, /<redacted>/);
    assert.match(out, /--with-token/);
  }
});

test("redactCommand redacts up to the last pipe whose consumer takes --with-token", () => {
  assert.equal(redactCommand("echo -a| x --with-token | echo b | y --with-token"), "echo <redacted> | y --with-token");
  assert.equal(redactCommand("echo --with-token|bar"), "echo --with-token|bar");
  assert.equal(redactCommand("echo   | gh --with-token"), "echo   | gh --with-token");
});

test("redactCommand stays fast on flag-flooded and echo-flooded commands", () => {
  const flags = "-a ".repeat(80);
  const echoes = "echo ".repeat(20000) + "x".repeat(100000);
  const started = performance.now();
  assert.equal(redactCommand(`echo ${flags}&& true`), `echo ${flags}&& true`);
  assert.equal(
    redactCommand(`echo ${flags}| gh auth login --with-token`),
    "echo <redacted> | gh auth login --with-token",
  );
  assert.equal(redactCommand(echoes), echoes.slice(0, 500));
  assert.ok(performance.now() - started < 100);
});

test("redactCommand masks known injected env values the pattern layer misses", () => {
  const env = { GITHUB_TOKEN: "ghp_secretvalue12345" };
  for (const cmd of [
    'export GITHUB_TOKEN="ghp_secretvalue12345"; gh api user',
    "curl -u me:ghp_secretvalue12345 https://api.github.com",
    'curl -H "Authorization: Bearer ghp_secretvalue12345" https://x.test',
  ]) {
    const out = redactCommand(cmd, env);
    assert.ok(!out.includes("ghp_secretvalue12345"), `leaked in: ${out}`);
    assert.match(out, /<redacted:GITHUB_TOKEN>/);
  }
  assert.ok(
    redactCommand("curl -u me:ghp_secretvalue12345 https://x.test").includes("ghp_secretvalue12345"),
    "without env the value layer has nothing to mask by",
  );
});

const readAll = async (
  proc: ReturnType<typeof createExecProcessSessions>,
  handle: SandboxHandle,
  processId: string,
): Promise<string> => {
  let out = "";
  for (let i = 0; i < 40; i++) {
    const r = await proc.readProcess(handle, processId, { sinceCursor: 0, waitMs: 500 });
    out = r.chunks;
    if (r.status.state === "exited") break;
  }
  return out;
};

test("a launched process gets the turn env off the handle, exactly like execute's run()", async () => {
  const { proc, handle } = fixture();
  const withEnv: SandboxHandle = {
    ...handle,
    env: { AGENT_API_URL: "https://core.test", AGENT_CREDENTIAL_TOKEN: "cap-token-abcdef123" },
  };
  const { processId } = await proc.startProcess(
    withEnv,
    `printf 'URL=%s TOKEN=%s\\n' "$AGENT_API_URL" "$AGENT_CREDENTIAL_TOKEN"`,
  );
  assert.match(await readAll(proc, withEnv, processId), /URL=https:\/\/core\.test TOKEN=cap-token-abcdef123/);
});

test("the env file is consumed at launch, leaving no turn secrets on the volume", async () => {
  const { proc, handle, io, home } = fixture();
  const withEnv: SandboxHandle = { ...handle, env: { AGENT_CREDENTIAL_TOKEN: "cap-token-abcdef123" } };
  const { processId } = await proc.startProcess(withEnv, `sleep 1; printf 'TOKEN=%s\\n' "$AGENT_CREDENTIAL_TOKEN"`);

  const envFile = `${home}/.agent-proc/${processId}/env`;
  let onDisk = "yes";
  for (let i = 0; i < 40 && onDisk === "yes"; i++) {
    onDisk = (await io.run(withEnv, `[ -f "${envFile}" ] && echo yes || echo no`)).stdout.trim();
    if (onDisk === "yes") await sleep(100);
  }
  assert.equal(onDisk, "no", "the launch env file must not survive on the volume");
  assert.match(await readAll(proc, withEnv, processId), /TOKEN=cap-token-abcdef123/);
});

test("caller-supplied env wins over the handle's on conflict", async () => {
  const { proc, handle } = fixture();
  const withEnv: SandboxHandle = { ...handle, env: { LANG: "C", SHARED_KEY: "from-handle" } };
  const { processId } = await proc.startProcess(withEnv, `printf '%s %s\\n' "$SHARED_KEY" "$LANG"`, {
    env: { SHARED_KEY: "from-caller" },
  });
  assert.match(await readAll(proc, withEnv, processId), /from-caller C/);
});

test("the turn env rides beside the command file, so listProcesses still shows the real command", async () => {
  const { proc, handle } = fixture();
  const withEnv: SandboxHandle = {
    ...handle,
    env: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`PADDING_VAR_${i}`, "x".repeat(80)])),
  };
  const { processId } = await proc.startProcess(withEnv, "sleep 2");
  const mine = (await proc.listProcesses(withEnv)).find((s) => s.processId === processId);
  assert.ok(mine);
  assert.equal(mine.command, "sleep 2");
  await proc.signalProcess(withEnv, processId, "KILL");
});

test("listProcesses masks handle.env secrets that appear in the command itself", async () => {
  const { proc, handle } = fixture();
  const secretEnv = { HTTPS_PROXY: "http://u:egresstoken99@[fdaa::1]:3128" };
  const withEnv: SandboxHandle = { ...handle, env: secretEnv };
  const { processId } = await proc.startProcess(withEnv, `echo hi ${secretEnv.HTTPS_PROXY}`, { env: secretEnv });
  await proc.readProcess(withEnv, processId, { sinceCursor: 0, waitMs: 2000 });
  const mine = (await proc.listProcesses(withEnv)).find((s) => s.processId === processId);
  assert.ok(mine);
  assert.ok(!mine.command.includes("egresstoken99"), `leaked in: ${mine.command}`);
  assert.match(mine.command, /<redacted:HTTPS_PROXY>/);
});

test("a session that predates the current boot is reported exited, not running forever", async () => {
  const { proc, handle, home } = fixture();
  const { processId } = await proc.startProcess(handle, "sleep 30");

  const before = await proc.listProcesses(handle);
  assert.deepEqual(before.find((s) => s.processId === processId)?.status, { state: "running" });

  writeFileSync(join(home, ".agent-proc", processId, "boot"), "a-previous-boot\n");

  const after = await proc.listProcesses(handle);
  assert.deepEqual(
    after.find((s) => s.processId === processId)?.status,
    { state: "exited", code: 137 },
    "a reboot kills the launcher before it can write code; status must not stay running",
  );
  const read = await proc.readProcess(handle, processId);
  assert.deepEqual(read.status, { state: "exited", code: 137 });
});

test("a session from the current boot keeps running, and one with no boot marker is left alone", async () => {
  const { proc, handle, home } = fixture();
  const live = await proc.startProcess(handle, "sleep 30");
  const legacy = await proc.startProcess(handle, "sleep 30");
  rmSync(join(home, ".agent-proc", legacy.processId, "boot"), { force: true });

  const sessions = await proc.listProcesses(handle);
  assert.deepEqual(sessions.find((s) => s.processId === live.processId)?.status, { state: "running" });
  assert.deepEqual(
    sessions.find((s) => s.processId === legacy.processId)?.status,
    { state: "running" },
    "sessions predating this change have no marker and must not be reaped on a guess",
  );
});

test("redactCommand hides exported secrets and stays fast on a keyword-flooded export", () => {
  assert.equal(redactCommand("export MY_API_KEY='shh' && run"), "export MY_API_KEY='<redacted>' && run");
  assert.equal(redactCommand("export REGION='us-east-1'"), "export REGION='us-east-1'");
  const flooded = `export N${"TKEYP".repeat(20_000)}`;
  const started = performance.now();
  assert.equal(redactCommand(flooded), flooded.slice(0, 500));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `keyword flood took ${Math.round(elapsed)}ms`);
});

test("process probes throw on non-zero exit, timeout, or malformed output instead of fabricating state", async () => {
  const id = "00000000-0000-0000-0000-000000000001";
  const handle: SandboxHandle = { id: "t", rootDir: "/workspace" };
  for (const [label, res, pattern] of [
    ["non-zero", { stdout: "", stderr: "transport error", code: 1, timedOut: false }, /code 1.*transport error/],
    ["timeout", { stdout: "", stderr: "", code: 124, timedOut: true }, /timed out/],
  ] as const) {
    const proc = createExecProcessSessions({ run: async () => res });
    await assert.rejects(proc.startProcess(handle, "echo hi"), pattern, `startProcess ${label}`);
    await assert.rejects(proc.listProcesses(handle), pattern, `listProcesses ${label}`);
    await assert.rejects(
      proc.readProcess(handle, id),
      (err) => !(err instanceof ProcessSessionGoneError) && err instanceof Error && pattern.test(err.message),
      `readProcess ${label}`,
    );
    await assert.rejects(proc.signalProcess(handle, id, "TERM"), pattern, `signalProcess ${label}`);
    await assert.rejects(proc.writeStdin(handle, id, "x"), pattern, `writeStdin ${label}`);
  }
  const empty = { stdout: "", stderr: "", code: 0, timedOut: false };
  const garbled = createExecProcessSessions({ run: async () => empty });
  await assert.rejects(garbled.startProcess(handle, "echo hi"), /missing OK/);
  await assert.rejects(garbled.readProcess(handle, id), /malformed probe output/);
  const { proc: live, handle: lh, home } = fixture();
  const { processId } = await live.startProcess(lh, "sleep 30");
  writeFileSync(join(home, ".agent-proc", processId, "code"), "");
  assert.deepEqual((await live.readProcess(lh, processId)).status, { state: "running" });
  await live.signalProcess(lh, processId, "KILL");
});

test("a foreground job returns stdout, stderr and exit in one call, and its files go with the next launch", async () => {
  const { handle, io, home } = fixture();
  const id = randomUUID();
  const r = await runJob(io, handle, id, runJobScript(handle.id, id, "echo out; echo err >&2; exit 7", 30), 30_000);
  assert.deepEqual(r, { stdout: "out\n", stderr: "err\n", code: 7, timedOut: false });
  assert.ok(existsSync(`${home}/.agent-proc/${id}`), "files stay until the result is recorded");
  settleJob(handle.id, id);
  const next = randomUUID();
  await runJob(io, handle, next, runJobScript(handle.id, next, "true"), 30_000);
  assert.equal(existsSync(`${home}/.agent-proc/${id}`), false);
});

test("a foreground job owns its timeout and reports 124 with the output so far", async () => {
  const { handle, io } = fixture();
  const id = randomUUID();
  const r = await runJob(io, handle, id, runJobScript(handle.id, id, "echo started; sleep 30", 1), 1_000);
  assert.deepEqual(r, { stdout: "started\n", stderr: "", code: 124, timedOut: true });
});

test("a lost launcher reports the missing result alongside command stderr on reattach", async () => {
  const { handle, home, io } = fixture();
  const id = randomUUID();
  await runJob(io, handle, id, runJobScript(handle.id, id, "echo partial >&2"));
  rmSync(join(home, ".agent-proc", id, "code"));
  const result = await runJob(io, handle, id, attachJobScript(id));
  assert.equal(result.code, 137);
  assert.match(result.stderr, /partial\nlauncher exited without recording a result/);
});

const NON_REAPING_INIT = `import ctypes, os, sys
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
pid = os.fork()
if pid == 0:
    os.execvp("sh", ["sh", "-c", 'find(){ sleep 0.15; command find "$@"; }; ' + sys.argv[1]])
_, status = os.waitpid(pid, 0)
me, left = str(os.getpid()), []
for p in filter(str.isdigit, os.listdir("/proc")):
    try:
        stat = open(f"/proc/{p}/stat").read()
    except OSError:
        continue
    if stat[stat.rindex(")") + 2 :].split()[1] == me:
        left.append(stat[stat.index("(") + 1 : stat.rindex(")")])
open(sys.argv[2], "w").write(" ".join(left))
sys.exit(os.waitstatus_to_exitcode(status))
`;

test(
  "large command files stay private and literal without orphaning a writer",
  { skip: process.platform !== "linux" },
  async () => {
    const { handle, home, io } = fixture();
    const left = join(home, "left");
    const command = `stat -c %a "$0"\ncat "$0"\n: ${shq("' %s $HOME $(pwd) \\n ☃".repeat(600))}`;
    const script = commandScript(handle, command);
    const r = await io.run(handle, `python3 -c ${shq(NON_REAPING_INIT)} ${shq(script)} ${shq(left)}`);
    assert.equal(r.stdout, `600\n${command}\n`);
    assert.equal(readFileSync(left, "utf8"), "");
  },
);

test(
  "a job's timeout and stop leave nothing running or unreaped for an init that never reaps orphans",
  { skip: process.platform !== "linux" },
  async () => {
    const { handle, home } = fixture();
    const leftFile = join(home, "left");
    const io: ExecProcessIo = {
      run: (h, script, opts) =>
        shellIo(home).run(
          h,
          script.includes("LAUNCH=") ? `python3 -c ${shq(NON_REAPING_INIT)} ${shq(script)} ${shq(leftFile)}` : script,
          opts,
        ),
    };
    for (const [command, timeoutSec, code, stopAfterMs] of [
      ["echo hi", 30, 0, 0],
      ["exec tail -f /dev/null", 1, 124, 0],
      ["exec tail -f /dev/null", 30, 137, 500],
      ["trap '' TERM; exec tail -f /dev/null", 1, 124, 0],
      ["trap '' TERM; exec tail -f /dev/null", 30, 137, 500],
    ] as const) {
      const id = randomUUID();
      const stop = AbortSignal.timeout(stopAfterMs || 60_000);
      const r = await runJob(io, handle, id, runJobScript(handle.id, id, command, timeoutSec), 30_000, stop);
      assert.equal(r.code, code);
      const left = readFileSync(leftFile, "utf8").split(" ").filter(Boolean);
      assert.deepEqual(left, [], `${command} left ${left.join(", ")}`);
    }
  },
);

test(
  "a command that ignores TERM is still killed at its timeout while nobody waits on the job",
  { skip: process.platform !== "linux" },
  async () => {
    const { handle, io } = fixture();
    const id = randomUUID();
    const lost: ExecProcessIo = { run: (h, script) => io.run(h, script, { timeoutMs: 200 }) };
    await runJob(lost, handle, id, runJobScript(handle.id, id, "trap '' TERM; exec sleep 31.25", 1), 1_000);
    await sleep(3_500);
    assert.equal((await runJob(io, handle, id, attachJobScript(id), 5_000)).code, 124);
    const running = readdirSync("/proc").filter((p) => {
      try {
        return readFileSync(`/proc/${p}/cmdline`, "utf8").includes("31.25");
      } catch {
        return false;
      }
    });
    assert.deepEqual(running, []);
  },
);

test("a handed-over job keeps running and a later attach collects its result; a stop kills it", async () => {
  const { handle, io } = fixture();
  const id = randomUUID();
  const turn = new AbortController();
  const shutdown = new AbortController();
  const left = runJob(
    io,
    handle,
    id,
    runJobScript(handle.id, id, "sleep 1; echo done"),
    30_000,
    turn.signal,
    shutdown.signal,
  );
  await sleep(300);
  shutdown.abort();
  turn.abort();
  await assert.rejects(left, JobLeftRunning);
  const collected = await runJob(io, handle, id, attachJobScript(id), 30_000);
  assert.deepEqual(collected, { stdout: "done\n", stderr: "", code: 0, timedOut: false });
  const gone = randomUUID();
  await assert.rejects(runJob(io, handle, gone, attachJobScript(gone), 30_000), ProcessSessionGoneError);

  const stopped = new AbortController();
  const killed = randomUUID();
  const running = runJob(
    io,
    handle,
    killed,
    runJobScript(handle.id, killed, "echo partial; sleep 30"),
    30_000,
    stopped.signal,
  );
  await sleep(300);
  stopped.abort();
  assert.deepEqual(await running, { stdout: "partial\n", stderr: "", code: 137, timedOut: false });
});

test("a job that cannot create its files fails at once instead of waiting for an exit", async () => {
  const { handle, io, home } = fixture();
  writeFileSync(`${home}/.agent-proc`, "");
  const id = randomUUID();
  const r = await runJob(io, handle, id, runJobScript(handle.id, id, "echo never"), 30_000);
  assert.equal(r.code, 125);
  assert.equal(r.stdout, "");
});
