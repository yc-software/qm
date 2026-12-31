#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, connect } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface, emitKeypressEvents } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const TYPING_HOLD_MS = 15_000;
const SYNC_BATCH = 200;
const RESTART_MAX_MS = 60_000;
const CONNECT_WAIT_MS = 30_000;
const ARCHIVE_WAIT_MS = 5 * 60_000;
const HARNESSES = {
  "claude-code": { name: "Claude Code", load: () => import("./claude-code.mjs") },
  antigravity: { name: "Antigravity", load: () => import("./antigravity.mjs") },
};

const {
  positionals: [verb],
  values: flags,
} = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: "string" },
    cwd: { type: "string" },
    "sync-url": { type: "string" },
    token: { type: "string" },
    "model-token": { type: "string" },
    model: { type: "string" },
    "small-model": { type: "string" },
    "thought-level": { type: "string" },
    resume: { type: "string" },
    "archive-path": { type: "string", multiple: true, default: [] },
    after: { type: "string", default: "0" },
    json: { type: "boolean", default: false },
  },
});
if (!flags.dir) throw new Error("--dir is required");
const dir = resolve(flags.dir);
const paths = {
  config: join(dir, "config.json"),
  state: join(dir, "state.json"),
  events: join(dir, "events.jsonl"),
  socket: join(dir, "attach.sock"),
  modelToken: join(dir, "model-token"),
  supervisor: join(dir, "supervisor.pid"),
  log: join(dir, "bridge.log"),
};

const readJson = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback);
function writeJson(path, value) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
function readEvents(after = 0) {
  if (!existsSync(paths.events)) return [];
  return readFileSync(paths.events, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((e) => e.seq > after);
}
const clip = (text, max = 600) => {
  const s = typeof text === "string" ? text : JSON.stringify(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

async function sessionHarness() {
  const res = await fetch(flags["sync-url"], {
    method: "POST",
    headers: { authorization: `Bearer ${flags.token}`, "content-type": "application/json" },
    body: JSON.stringify({ events: [], commandCursor: 0, wait: false }),
  });
  if (!res.ok) throw new Error(`core refused this session (${res.status}): ${await res.text()}`);
  const { harness } = await res.json();
  if (!Object.hasOwn(HARNESSES, harness))
    throw new Error(`core created this session for ${harness}, which this bridge can't run`);
  return harness;
}

async function init() {
  if (!flags["sync-url"] || !flags.token) throw new Error("init needs --sync-url and --token");
  const harness = await sessionHarness();
  const { driverConfig } = await HARNESSES[harness].load();
  const { config: own, files = {} } = driverConfig(flags, paths);
  const config = {
    harness,
    syncUrl: flags["sync-url"],
    token: flags.token,
    cwd: resolve(flags.cwd ?? process.cwd()),
    archivePaths: flags["archive-path"],
    ...own,
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(paths.config, config);
  for (const [path, contents] of Object.entries(files)) writeFileSync(path, contents, { mode: 0o600 });
  if (!existsSync(paths.state))
    writeJson(paths.state, { ackedSeq: 0, commandCursor: 0, ...(flags.resume && { nativeSessionId: flags.resume }) });
  console.log(`initialized ${dir}`);
}

function harnessOf(config) {
  if (Object.hasOwn(HARNESSES, config.harness)) return config.harness;
  throw new Error(`unknown harness ${config.harness} in ${paths.config}; run init again`);
}

async function run() {
  const config = readJson(paths.config, null);
  if (!config) throw new Error(`no config in ${dir}; run init first`);
  const harness = harnessOf(config);
  const state = readJson(paths.state, { ackedSeq: 0, commandCursor: 0 });
  const saveState = () => writeJson(paths.state, state);
  let nextSeq = (readEvents().at(-1)?.seq ?? 0) + 1;
  let outbox = readEvents(state.ackedSeq);
  let wakeSync = () => {};
  const watchers = new Set();

  function emit(kind, data = {}) {
    const event = { seq: nextSeq++, at: Date.now(), kind, ...data };
    appendFileSync(paths.events, `${JSON.stringify(event)}\n`);
    outbox.push(event);
    for (const socket of watchers) socket.write(`${JSON.stringify({ event })}\n`);
    wakeSync();
    return event;
  }

  let typingAt = 0;
  let held = [];
  let stopped = false;
  let handedOff = false;

  function end(reason, data = {}) {
    if (stopped) return;
    stopped = true;
    emit("exited", { reason, ...data });
  }
  function deliver(text, from, steer = false, onBehalfOf = undefined) {
    const message = steer ? `[Steering from ${from === "qm" ? "QM" : from}] ${text}` : text;
    driver.send(message, { steer });
    emit("input", { from, ...(onBehalfOf && { onBehalfOf }), text: message });
  }
  const { createDriver } = await HARNESSES[harness].load();
  const driver = createDriver({ config, state, saveState, emit, end, deliver, paths });

  async function apply(cmd, from = "qm") {
    const by = cmd.by ?? from;
    if (cmd.type === "send" || cmd.type === "steer") {
      if (from === "qm" && (Date.now() - typingAt < TYPING_HOLD_MS || handedOff)) {
        held.push(cmd);
        emit("held", {
          text: cmd.text,
          reason: handedOff ? "engineer has the session" : "engineer is typing",
        });
        return;
      }
      deliver(cmd.text, by, cmd.type === "steer", cmd.onBehalfOf);
    } else if (cmd.type === "interrupt") {
      await driver.interrupt();
      emit("interrupted", { by });
      if (cmd.text) deliver(cmd.text, by, false, cmd.onBehalfOf);
    } else if (cmd.type === "answer") {
      if (!driver.answer(cmd) && cmd.message) deliver(cmd.message, "qm");
    } else if (cmd.type === "set_option") await driver.setOption(cmd.option, cmd.value);
    else if (cmd.type === "stop") {
      await driver.stop();
      await archive();
      end(cmd.reason ?? "stopped");
    } else emit("error", { message: `The bridge doesn't know the ${cmd.type} command.` });
  }

  async function archive() {
    const collector = fileURLToPath(new URL("./collect-logs.mjs", import.meta.url));
    if (!existsSync(collector)) return;
    const since = readEvents()[0]?.at;
    const child = spawn(
      process.execPath,
      [
        collector,
        "--harness-dir",
        dir,
        ...(config.harness === "claude-code" && state.nativeSessionId
          ? ["--claude-session", state.nativeSessionId]
          : []),
        ...(config.archivePaths ?? []).flatMap((path) => ["--path", path]),
        ...(since ? ["--since", new Date(since).toISOString()] : []),
        "--upload",
        new URL("archive", config.syncUrl).href,
        "--auth",
        "bearer",
      ],
      { env: { ...process.env, QM_ARCHIVE_TOKEN: config.token }, stdio: ["ignore", "ignore", "inherit"] },
    );
    const timer = setTimeout(() => child.kill("SIGTERM"), ARCHIVE_WAIT_MS);
    const code = await new Promise((done) =>
      child
        .on("exit", (exit, signal) => done(exit ?? signal))
        .on("error", (error) => {
          console.error(`starting the log collector failed: ${error.message}`);
          done(-1);
        }),
    );
    clearTimeout(timer);
    if (code !== 0) emit("error", { message: `saving this session's logs failed (exit ${code}); bridge.log has why` });
  }

  function flushHeld() {
    if (handedOff || Date.now() - typingAt < TYPING_HOLD_MS || !held.length) return;
    const ready = held;
    held = [];
    for (const cmd of ready) void apply(cmd);
  }
  setInterval(flushHeld, 1_000).unref();

  async function syncLoop() {
    let backoff = 1_000;
    while (!(stopped && state.ackedSeq >= nextSeq - 1)) {
      const events = outbox.slice(0, SYNC_BATCH);
      const controller = new AbortController();
      wakeSync = () => events.length === 0 && controller.abort();
      try {
        const res = await fetch(config.syncUrl, {
          method: "POST",
          signal: controller.signal,
          headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
          body: JSON.stringify({ events, commandCursor: state.commandCursor, wait: events.length === 0 }),
        });
        if (res.status === 410) {
          process.stderr.write("[bridge] core says this session has ended; stopping\n");
          stopped = true;
          return;
        }
        if (!res.ok) throw new Error(`sync ${res.status}: ${clip(await res.text(), 300)}`);
        const body = await res.json();
        state.ackedSeq = Math.max(state.ackedSeq, body.ackedSeq ?? 0);
        outbox = outbox.filter((e) => e.seq > state.ackedSeq);
        for (const cmd of body.commands ?? []) {
          if (cmd.seq <= state.commandCursor) continue;
          await apply(cmd);
          state.commandCursor = cmd.seq;
        }
        saveState();
        backoff = 1_000;
      } catch (error) {
        if (controller.signal.aborted) continue;
        process.stderr.write(`[bridge] ${error?.message ?? error}; retrying in ${backoff / 1000}s\n`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  const server = createServer((socket) => {
    watchers.add(socket);
    emit("human_attached", {});
    socket.on("close", () => {
      watchers.delete(socket);
      emit("human_detached", {});
    });
    createInterface({ input: socket }).on("line", async (line) => {
      const msg = JSON.parse(line);
      if (msg.typing) typingAt = Date.now();
      if (msg.send) {
        typingAt = Date.now();
        deliver(msg.send, "engineer");
      }
      if (msg.interrupt) void apply({ type: "interrupt", by: "engineer" }, "engineer");
      if (msg.answer) void apply({ type: "answer", ...msg.answer, by: "engineer" }, "engineer");
      if (msg.handoff) {
        handedOff = true;
        const resumeWith = await driver.handoff();
        emit("handed_off", { sessionId: state.nativeSessionId, cwd: config.cwd });
        socket.write(`${JSON.stringify({ resumeWith })}\n`);
      }
      if (msg.takeback) {
        handedOff = false;
        await driver.start();
        emit("taken_back", {});
      }
    });
  });
  rmSync(paths.socket, { force: true });
  server.listen(paths.socket);
  process.on("SIGTERM", () => {
    driver.close();
    server.close();
    process.exit(0);
  });

  emit("connected", { cwd: config.cwd });
  const lastTurn = readEvents().findLast((e) => ["input", "turn_done", "exited"].includes(e.kind));
  if (lastTurn?.kind === "input")
    emit("error", {
      message: `The bridge restarted while ${HARNESSES[harness].name} was working; that turn was cut short and its pending requests are gone. Send it a message to continue.`,
    });
  try {
    await driver.start();
  } catch (error) {
    end("start_failed", {
      message: `${HARNESSES[harness].name} couldn't start: ${error?.message ?? error}`,
      ...(error?.code !== undefined && { code: error.code }),
      ...(error?.data !== undefined && { data: error.data }),
      ...(error?.stack && { stack: error.stack }),
    });
    driver.close();
  }
  await syncLoop();
  server.close();
  driver.close();
  process.exit(0);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function start() {
  const pid = Number(existsSync(paths.supervisor) ? readFileSync(paths.supervisor, "utf8") : 0);
  if (pid && alive(pid)) return console.log(`already running (supervisor ${pid})`);
  const ackedBefore = readJson(paths.state, { ackedSeq: 0 }).ackedSeq;
  const out = openSync(paths.log, "a");
  const child = spawn(process.execPath, [process.argv[1], "supervise", "--dir", dir], {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  console.log(`started (supervisor ${child.pid}); log: ${paths.log}`);
  const deadline = Date.now() + CONNECT_WAIT_MS;
  while (Date.now() < deadline) {
    if (readJson(paths.state, { ackedSeq: 0 }).ackedSeq > ackedBefore) return console.log("connected to core");
    await sleep(250);
  }
  console.log(`not connected to core after ${CONNECT_WAIT_MS / 1000}s; it keeps retrying. Recent log:`);
  console.log(readFileSync(paths.log, "utf8").split("\n").slice(-15).join("\n"));
}

async function supervise() {
  writeFileSync(paths.supervisor, String(process.pid));
  let child;
  process.on("SIGTERM", () => {
    child?.kill("SIGTERM");
    rmSync(paths.supervisor, { force: true });
    process.exit(0);
  });
  let backoff = 1_000;
  for (;;) {
    const startedAt = Date.now();
    const quiet = process.allowedNodeEnvironmentFlags.has("--disable-warning")
      ? ["--disable-warning=CLAUDE_SDK_CAN_USE_TOOL_SHADOWED"]
      : [];
    child = spawn(process.execPath, [...quiet, process.argv[1], "run", "--dir", dir], { stdio: "inherit" });
    const [code, signal] = await new Promise((r) => child.on("exit", (c, s) => r([c, s])));
    if (code === 0) break;
    if (Date.now() - startedAt > RESTART_MAX_MS) backoff = 1_000;
    process.stderr.write(`[bridge] run exited (${signal ?? code}); restarting in ${backoff / 1000}s\n`);
    await sleep(backoff);
    backoff = Math.min(backoff * 2, RESTART_MAX_MS);
  }
  rmSync(paths.supervisor, { force: true });
}

function attach() {
  const socket = connect(paths.socket);
  const config = readJson(paths.config, {});
  const { name } = HARNESSES[harnessOf(config)];
  console.log(
    `Attached to the harness in ${config.cwd}. Type to talk to ${name}; QM holds its messages while you type.`,
  );
  console.log(
    "Commands: /interrupt, /allow <requestId>, /deny <requestId> [why], /handoff (drive it in its own CLI), /takeback, /quit",
  );
  for (const e of readEvents().slice(-15)) console.log(render(e));
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  emitKeypressEvents(process.stdin);
  let typedAt = 0;
  process.stdin.on("keypress", () => {
    if (Date.now() - typedAt < 2_000) return;
    typedAt = Date.now();
    socket.write(`${JSON.stringify({ typing: true })}\n`);
  });
  createInterface({ input: socket }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.event) console.log(`\r${render(msg.event)}`);
    if (msg.resumeWith)
      console.log(`\rThe bridge let go. Run: ${msg.resumeWith}\nThen /takeback here when you're done.`);
    rl.prompt(true);
  });
  rl.on("line", (line) => {
    const [cmd, id, ...why] = line.trim().split(" ");
    if (cmd === "/quit") return socket.end(() => process.exit(0));
    const slash = {
      "/interrupt": { interrupt: true },
      "/allow": { answer: { requestId: id, behavior: "allow" } },
      "/deny": { answer: { requestId: id, behavior: "deny", message: why.join(" ") } },
      "/handoff": { handoff: true },
      "/takeback": { takeback: true },
    };
    const msg = slash[cmd] ?? (line.trim() && { send: line });
    if (msg) socket.write(`${JSON.stringify(msg)}\n`);
    rl.prompt();
  });
  socket.on("close", () => process.exit(0));
  rl.prompt();
}

function render(e) {
  const time = new Date(e.at).toLocaleTimeString();
  const body = { ...e };
  delete body.seq;
  delete body.at;
  delete body.kind;
  const whole = e.kind === "permission_request" || e.kind === "question";
  return `[${e.seq} ${time}] ${e.kind} ${whole ? JSON.stringify(body) : clip(body, 400)}`;
}

function log() {
  for (const e of readEvents(Number(flags.after))) console.log(flags.json ? JSON.stringify(e) : render(e));
}

const verbs = { init, start, supervise, run, attach, log };
if (!verbs[verb]) {
  console.error("usage: bridge.mjs init|start|run|attach|log --dir <state dir> [...]");
  process.exit(2);
}
await verbs[verb]();
