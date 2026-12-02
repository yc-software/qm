import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import os from "node:os";

const RESULT_TEXT_LIMIT = 100_000;
const PROFILE = `(version 1)
(allow default)
(deny network-outbound (remote ip))
(deny appleevent-send)
(deny file-write*)
(allow file-write* (literal "/dev/null") (subpath (param "TMP")))`;
const running = new Set();

function kill(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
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

export function runShell(command, cwd, deadline) {
  const { shell, homedir, username } = os.userInfo();
  const env = Object.fromEntries(
    Object.entries({
      HOME: homedir,
      USER: username,
      LOGNAME: username,
      SHELL: shell,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG ?? "en_US.UTF-8",
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    }).filter(([, value]) => value),
  );
  if (cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    return Promise.reject(new Error(`No such directory: ${cwd}`));
  return new Promise((resolve, reject) => {
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-D", `TMP=${realpathSync(os.tmpdir())}`, "-p", PROFILE, shell, "-lc", command],
      { cwd: cwd ?? homedir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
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

export function stopShell() {
  for (const child of running) kill(child);
}
