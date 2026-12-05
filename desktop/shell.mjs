import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { binary } from "./desk.mjs";

const RESULT_TEXT_LIMIT = 100_000;
const PROFILE = readFileSync(path.join(import.meta.dirname, "shell.sb"), "utf8");
const POWERSHELL_UTF8 = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; ";
const APP_VARIABLES = ["QM_", "ELECTRON_", "CHROME_", "NODE_OPTIONS"];
const running = new Set();

function kill(child) {
  if (process.platform === "win32") {
    child.kill("SIGKILL");
    return;
  }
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

function launch(command, cwd) {
  const { shell, homedir, username } = os.userInfo();
  const stdio = ["ignore", "pipe", "pipe"];
  if (process.platform === "win32")
    return spawn(
      binary,
      [
        "run",
        "--",
        "powershell.exe",
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${POWERSHELL_UTF8}${command}`,
      ],
      {
        cwd: cwd ?? homedir,
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !APP_VARIABLES.some((app) => name.toUpperCase().startsWith(app)),
          ),
        ),
        windowsHide: true,
        stdio,
      },
    );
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
  return spawn("sandbox-exec", ["-D", `TMP=${realpathSync(os.tmpdir())}`, "-p", PROFILE, shell, "-lc", command], {
    cwd: cwd ?? homedir,
    env,
    detached: true,
    stdio,
  });
}

export function runShell(command, cwd, deadline) {
  if (cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    return Promise.reject(new Error(`No such directory: ${cwd}`));
  return new Promise((resolve, reject) => {
    const child = launch(command, cwd);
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
