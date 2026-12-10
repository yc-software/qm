import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const RESULT_TEXT_LIMIT = 100_000;
const KILL_GRACE_MS = 500;
const PROFILE = readFileSync(path.join(import.meta.dirname, "shell.sb"), "utf8");
const sandboxed = new Set();
const local = new Set();
const stopping = new WeakSet();

function signal(child, name) {
  try {
    process.kill(-child.pid, name);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function kill(child) {
  if (stopping.has(child)) return;
  stopping.add(child);
  signal(child, "SIGTERM");
  setTimeout(() => signal(child, "SIGKILL"), KILL_GRACE_MS).unref();
}

function capture(stream) {
  const half = RESULT_TEXT_LIMIT / 4;
  let head = "";
  let tail = "";
  let total = 0;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    total += chunk.length;
    if (head.length < half) {
      const room = half - head.length;
      head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    tail = (tail + chunk).slice(-half);
  });
  return () => {
    const dropped = total - head.length - tail.length;
    return dropped > 0
      ? `${head}\n[${dropped} characters omitted: the shell keeps the first and last ${half}]\n${tail}`
      : head + tail;
  };
}

function account() {
  const { shell, homedir, username } = os.userInfo();
  const tmp = realpathSync(os.tmpdir());
  const env = Object.fromEntries(
    Object.entries({
      HOME: homedir,
      USER: username,
      LOGNAME: username,
      SHELL: shell,
      TMPDIR: tmp,
      TMPPREFIX: path.join(tmp, "zsh"),
      LANG: process.env.LANG ?? "en_US.UTF-8",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    }).filter(([, value]) => value),
  );
  return { shell, homedir, tmp, env };
}

function start(file, args, { cwd, env }, deadline, running) {
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    return Promise.reject(new Error(`No such directory: ${cwd}`));
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        kill(child);
      },
      Math.max(1, deadline - Date.now()),
    );
    child.on("error", (error) => {
      clearTimeout(timer);
      running.delete(child);
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ exitCode, signal, timedOut, stdout: stdout(), stderr: stderr() });
    });
  });
}

export function runShell(command, cwd, deadline) {
  const { shell, homedir, tmp, env } = account();
  return start(
    "sandbox-exec",
    ["-D", `TMP=${tmp}`, "-p", PROFILE, shell, "-lc", command],
    { cwd: cwd ?? homedir, env },
    deadline,
    sandboxed,
  );
}

export function execShell(command, cwd, deadline) {
  const { shell, env } = account();
  return start(shell, ["-lc", command], { cwd, env }, deadline, local);
}

export function stopLocalShell() {
  for (const child of local) kill(child);
}

export function stopShell() {
  for (const child of sandboxed) kill(child);
  stopLocalShell();
}
