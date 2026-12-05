import { app } from "electron";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { flyTo } from "./cursor.mjs";

const executable = process.platform === "win32" ? "desk.exe" : "desk";
export const binary =
  process.env.QM_DESK_BIN ??
  (app.isPackaged
    ? path.join(process.resourcesPath, executable)
    : path.join(path.dirname(fileURLToPath(import.meta.url)), "desk/target/release", executable));
const paced = process.env.QM_DESK_CURSOR !== "0";
let child;
let pending;
let activeOwner;
let queue = Promise.resolve();
let next = 1;
let generation = 0;
let retiring = Promise.resolve();

function stop(message = "Desktop computer access ended") {
  activeOwner = undefined;
  generation++;
  const proc = child;
  child = undefined;
  pending?.finish({ type: "error", code: "action_failed", message, action: null });
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    retiring = new Promise((resolve) => {
      const kill = setTimeout(() => proc.kill("SIGKILL"), 1000);
      proc.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
      proc.stdin.end();
      if (process.platform !== "win32") proc.kill("SIGTERM");
    });
  }
}

function start() {
  if (child) return child;
  const proc = spawn(binary, ["serve"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  child = proc;
  const fail = (error) => {
    if (child === proc) stop(`desk stopped: ${error.message}`);
  };
  proc.on("error", fail);
  proc.stdin.on("error", fail);
  proc.on("exit", (code, signal) => fail(new Error(`exit ${code ?? signal}`)));
  createInterface({ input: proc.stdout }).on("line", (line) => {
    if (child !== proc || !pending) return;
    try {
      const response = JSON.parse(line);
      if (response.id !== pending.id) throw new Error("Unexpected desk response id");
      if (response.reply.type !== "pointer") pending.finish(response.reply);
      else {
        const id = pending.id;
        void flyTo(response.reply.point)
          .then(() => {
            if (child === proc && pending?.id === id)
              proc.stdin.write(`${JSON.stringify({ id, cmd: { type: "arrived" } })}\n`);
          })
          .catch(fail);
      }
    } catch (error) {
      fail(error);
    }
  });
  return proc;
}

function request(cmd, owner, deadline = Date.now() + 45_000) {
  const expiresAt = Math.min(deadline, Date.now() + 45_000);
  const submitted = generation;
  const run = async () => {
    await retiring;
    return new Promise((resolve) => {
      if (submitted !== generation || Date.now() >= expiresAt)
        return resolve({
          type: "error",
          code: "action_failed",
          message: "Desktop access ended before this action began",
        });
      if (activeOwner !== undefined && activeOwner !== owner)
        return resolve({
          type: "error",
          code: "action_failed",
          message: "Another desktop turn is using computer access. Wait for it to finish, then observe before acting.",
        });
      activeOwner = owner;
      const proc = start();
      const id = next++;
      const timer = setTimeout(
        () => stop("Computer action timed out; its outcome may be unknown. Observe before retrying."),
        Math.max(1, expiresAt - Date.now()),
      );
      pending = {
        id,
        owner,
        finish: (reply) => {
          clearTimeout(timer);
          pending = undefined;
          resolve(reply);
        },
      };
      proc.stdin.write(`${JSON.stringify({ id, cmd })}\n`);
    });
  };
  const result = queue.then(run);
  queue = result.catch(() => {});
  return result;
}

export function watchMicrophone(onApps, onFailure) {
  const proc = spawn(binary, ["microphone"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stopped = false;
  let lastStderr = "";
  proc.stderr.on("data", (chunk) => (lastStderr = String(chunk)));
  proc.on("error", (error) => onFailure(error.message));
  proc.on("exit", (code, signal) => {
    if (!stopped) onFailure(lastStderr.trim() || `desk microphone exited with ${code ?? signal}`);
  });
  createInterface({ input: proc.stdout }).on("line", (line) => {
    try {
      onApps(JSON.parse(line).apps);
    } catch (error) {
      onFailure(`Unreadable desk microphone line: ${error.message}`);
    }
  });
  return () => {
    stopped = true;
    proc.kill("SIGTERM");
  };
}

export function startWhisper(models) {
  const proc = spawn(binary, ["whisper", ...models], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = [];
  let lastStderr = "";
  let failure;
  const end = (problem) => {
    failure ??= problem;
    for (const reply of waiting.splice(0)) reply.reject(new Error(failure));
  };
  proc.stderr.on("data", (chunk) => (lastStderr = String(chunk)));
  proc.stdin.on("error", (error) => console.error("desk whisper input failed", error));
  proc.on("error", (error) => end(error.message));
  proc.on("exit", (code, signal) =>
    end(`desk whisper exited with ${code ?? signal}${lastStderr.trim() ? `: ${lastStderr.trim()}` : ""}`),
  );
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const reply = waiting.shift();
    try {
      const { text, error } = JSON.parse(line);
      if (error) reply?.reject(Object.assign(new Error(error), { segmentOnly: true }));
      else reply?.resolve(text);
    } catch (error) {
      reply?.reject(new Error(`Unreadable desk whisper line: ${error.message}`));
    }
  });
  return {
    transcribe(pcm, prompt) {
      if (failure) return Promise.reject(new Error(failure));
      const reply = Promise.withResolvers();
      waiting.push(reply);
      proc.stdin.write(`${JSON.stringify({ pcm: Buffer.from(pcm).toString("base64"), prompt })}\n`);
      return reply.promise;
    },
    stop: () => {
      failure ??= "Transcription stopped";
      proc.kill("SIGTERM");
    },
  };
}

export const desk = {
  request: (cmd, owner, deadline) => request(cmd.type === "act" ? { ...cmd, pace: paced } : cmd, owner, deadline),
  stop,
};
