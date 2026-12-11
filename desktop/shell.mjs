import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const RESULT_TEXT_LIMIT = 100_000;
const KILL_GRACE_MS = 500;
const SHELL_CONTROL = [";", "&", "|", "<", ">", "`", "$", "(", ")", "\n"];
const PROFILE = readFileSync(path.join(import.meta.dirname, "shell.sb"), "utf8");
const running = new Map();
let changed = () => {};

function signal(child, name) {
  try {
    process.kill(-child.pid, name);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function stop(child) {
  const entry = running.get(child);
  if (!entry || entry.grace) return;
  signal(child, "SIGTERM");
  entry.grace = setTimeout(() => signal(child, "SIGKILL"), KILL_GRACE_MS);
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
      ? `${head}\n[${dropped} characters omitted: computer.run keeps the first and last ${half}]\n${tail}`
      : head + tail;
  };
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function projectFolder(folder, homedir) {
  const real = realpathSync(folder);
  if (real !== folder) throw new Error(`folder must be a real path: pass ${real}`);
  if (!statSync(real).isDirectory()) throw new Error(`folder is not a directory: ${folder}`);
  if (within(real, homedir))
    throw new Error(`folder must be a project folder, not the home folder or above it: ${folder}`);
  return real;
}

function startsWithPrefix(command, prefix) {
  return (command === prefix || command.startsWith(`${prefix} `)) && !SHELL_CONTROL.some((c) => command.includes(c));
}

function sandbox(command, where, { unsandboxed, folder, commandPrefix }, homedir, tmp) {
  if (unsandboxed) return undefined;
  const write = folder !== undefined && within(projectFolder(folder, homedir), where);
  return {
    write: write ? folder : tmp,
    network: write && commandPrefix !== undefined && startsWithPrefix(command, commandPrefix),
  };
}

export function runShell(command, cwd, deadline, scope = {}) {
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
  const directory = cwd ?? scope.folder ?? homedir;
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory())
    return Promise.reject(new Error(`No such directory: ${directory}`));
  let limits;
  try {
    limits = sandbox(command, realpathSync(directory), scope, homedir, tmp);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const login = [shell, "-lc", command];
    const [file, ...args] = limits
      ? [
          "sandbox-exec",
          ...["-D", `TMP=${tmp}`, "-D", `HOME=${homedir}`, "-D", `WRITE=${limits.write}`],
          ...["-D", `NETWORK=${limits.network ? 1 : 0}`, "-p", PROFILE],
          ...login,
        ]
      : login;
    const child = spawn(file, args, { cwd: directory, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const changes = !limits || limits.write !== tmp;
    running.set(child, { command, cwd: directory, changes });
    if (changes) changed();
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        stop(child);
      },
      Math.max(1, deadline - Date.now()),
    );
    const settle = () => {
      clearTimeout(timer);
      clearTimeout(running.get(child)?.grace);
      running.delete(child);
      if (changes) changed();
    };
    child.on("error", (error) => {
      settle();
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      settle();
      resolve({ exitCode, signal, timedOut, stdout: stdout(), stderr: stderr() });
    });
  });
}

export function changingCommands() {
  return [...running.values()].filter((entry) => entry.changes);
}

export function onChangingCommands(listener) {
  changed = listener;
}

export function stopShell() {
  for (const child of running.keys()) stop(child);
}
