#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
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
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const TYPING_HOLD_MS = 15_000;
const SYNC_BATCH = 200;
const RESTART_MAX_MS = 60_000;
const CONNECT_WAIT_MS = 30_000;
const QUESTION_WAIT_S = 7 * 24 * 60 * 60;
const ARCHIVE_WAIT_MS = 5 * 60_000;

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
const toolInput = (input) => {
  let value = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      value = input;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return input === undefined || input === null ? {} : { value: input };
};
const clip = (text, max = 600) => {
  const s = typeof text === "string" ? text : JSON.stringify(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

function init() {
  const { MODEL_GATEWAY_URL } = process.env;
  if (!flags["sync-url"] || !flags.token || !flags["model-token"] || !flags.model || !flags["small-model"])
    throw new Error("init needs --sync-url, --token, --model-token, --model and --small-model");
  if (!MODEL_GATEWAY_URL) throw new Error("init needs MODEL_GATEWAY_URL: Claude Code runs on the company's models");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const committer = boxGitIdentity();
  writeJson(paths.config, {
    syncUrl: flags["sync-url"],
    token: flags.token,
    cwd: resolve(flags.cwd ?? process.cwd()),
    model: flags.model,
    smallModel: flags["small-model"],
    modelBaseUrl: MODEL_GATEWAY_URL,
    archivePaths: flags["archive-path"],
    ...(committer && { committer }),
  });
  writeFileSync(paths.modelToken, flags["model-token"], { mode: 0o600 });
  console.log(
    committer
      ? `Claude Code's commits name ${committer.name} <${committer.email}> as committer`
      : "no global git identity here; Claude Code's commits keep whatever committer git picks",
  );
  if (!existsSync(paths.state)) writeJson(paths.state, { ackedSeq: 0, commandCursor: 0 });
  console.log(`initialized ${dir}`);
}

function boxGitIdentity() {
  const read = (key) => {
    try {
      return execFileSync("git", ["config", "--global", "--get", key], { encoding: "utf8" }).trim();
    } catch (error) {
      if (error?.status !== 1) console.error(`git config --global ${key} failed: ${error?.message ?? error}`);
      return "";
    }
  };
  const name = read("user.name");
  const email = read("user.email");
  return name && email ? { name, email } : undefined;
}

const USAGE_FIELDS = {
  inputTokens: "inputTokens",
  outputTokens: "outputTokens",
  cacheReadTokens: "cacheReadInputTokens",
  cacheWriteTokens: "cacheCreationInputTokens",
};

function turnUsage(result, last) {
  const totals = { costUsd: result.total_cost_usd ?? 0 };
  for (const [key, field] of Object.entries(USAGE_FIELDS))
    totals[key] = Object.values(result.modelUsage ?? {}).reduce((sum, m) => sum + (m?.[field] ?? 0), 0);
  const restarted = !last || Object.keys(totals).some((k) => totals[k] < (last[k] ?? 0));
  const turn = {};
  for (const k of Object.keys(totals)) turn[k] = restarted ? totals[k] : totals[k] - (last[k] ?? 0);
  turn.costUsd = Math.round(turn.costUsd * 1e6) / 1e6;
  return { totals, turn };
}

async function run() {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const config = readJson(paths.config, null);
  if (!config) throw new Error(`no config in ${dir}; run init first`);
  const state = readJson(paths.state, { ackedSeq: 0, commandCursor: 0 });
  const saveState = () => writeJson(paths.state, state);
  const last = readEvents().at(-1);
  let nextSeq = (last?.seq ?? 0) + 1;
  let outbox = readEvents(state.ackedSeq);
  let command = last?.command;
  let wakeSync = () => {};
  const watchers = new Set();

  function emit(kind, data = {}) {
    const event = { seq: nextSeq++, at: Date.now(), kind, ...(command !== undefined && { command }), ...data };
    appendFileSync(paths.events, `${JSON.stringify(event)}\n`);
    outbox.push(event);
    for (const socket of watchers) socket.write(`${JSON.stringify({ event })}\n`);
    wakeSync();
    return event;
  }

  const inbox = [];
  let inboxWaiter;
  function push(text, from, onBehalfOf) {
    inbox.push({
      type: "user",
      session_id: state.nativeSessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: text },
    });
    emit("input", { from, ...(onBehalfOf && { onBehalfOf }), text });
    inboxWaiter?.();
  }
  async function* input() {
    for (;;) {
      while (inbox.length) yield inbox.shift();
      await new Promise((r) => (inboxWaiter = r));
      inboxWaiter = undefined;
    }
  }

  const pending = new Map();
  let typingAt = 0;
  let held = [];
  let stopped = false;
  let q;
  let announced;
  let handedOff = false;

  function request(toolName, toolInput, signal, extra = {}) {
    const requestId = randomUUID();
    const isQuestion = toolName === "AskUserQuestion";
    emit(isQuestion ? "question" : "permission_request", {
      requestId,
      tool: toolName,
      ...(isQuestion ? { questions: toolInput.questions } : { input: toolInput, ...extra }),
    });
    return new Promise((resolveDecision) => {
      pending.set(requestId, { toolName, toolInput, resolve: resolveDecision });
      signal?.addEventListener("abort", () => {
        if (!pending.delete(requestId)) return;
        emit("request_cancelled", { requestId });
        resolveDecision({ behavior: "deny", message: "Cancelled." });
      });
    });
  }

  function canUseTool(toolName, toolInput, { signal, decisionReason, title, blockedPath }) {
    if (toolName === "AskUserQuestion" && toolInput.answers) return { behavior: "allow", updatedInput: toolInput };
    return request(toolName, toolInput, signal, {
      ...(title && { title }),
      ...(decisionReason && { reason: decisionReason }),
      ...(blockedPath && { blockedPath }),
    });
  }

  async function askHook(hookInput, _toolUseId, { signal }) {
    const decision = await request("AskUserQuestion", hookInput.tool_input ?? {}, signal);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        ...(decision.behavior === "allow"
          ? { permissionDecision: "allow", updatedInput: decision.updatedInput }
          : { permissionDecision: "deny", permissionDecisionReason: decision.message }),
      },
    };
  }

  function answer(cmd) {
    const req = pending.get(cmd.requestId);
    if (!req && !cmd.message) return;
    command = cmd.seq ?? null;
    if (!req) return push(cmd.message, "qm");
    pending.delete(cmd.requestId);
    if (req.toolName === "AskUserQuestion") {
      const answers = cmd.answers ?? {};
      if (!Object.keys(answers).length && cmd.message)
        for (const q of req.toolInput.questions ?? []) answers[q.question] = cmd.message;
      req.resolve({ behavior: "allow", updatedInput: { ...req.toolInput, answers } });
    } else if (cmd.behavior === "allow") {
      req.resolve({ behavior: "allow", updatedInput: cmd.updatedInput ?? req.toolInput });
    } else {
      req.resolve({ behavior: "deny", message: cmd.message || "Denied by the operator." });
    }
    emit("answered", { requestId: cmd.requestId, behavior: cmd.behavior ?? "allow" });
  }

  function start() {
    const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...inherited } = process.env;
    const env = {
      ...inherited,
      ANTHROPIC_BASE_URL: config.modelBaseUrl,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: config.smallModel,
      ANTHROPIC_SMALL_FAST_MODEL: config.smallModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ...(process.getuid?.() === 0 && { IS_SANDBOX: "1" }),
      ...(config.committer && {
        GIT_COMMITTER_NAME: config.committer.name,
        GIT_COMMITTER_EMAIL: config.committer.email,
      }),
    };
    q = query({
      prompt: input(),
      options: {
        cwd: config.cwd,
        model: config.model,
        settings: { apiKeyHelper: `cat '${paths.modelToken}'` },
        ...(state.nativeSessionId && { resume: state.nativeSessionId }),
        settingSources: ["user", "project", "local"],
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        canUseTool,
        hooks: { PreToolUse: [{ matcher: "AskUserQuestion", hooks: [askHook], timeout: QUESTION_WAIT_S }] },
        env,
        stderr: (line) => process.stderr.write(line),
      },
    });
    void consume(q);
  }

  async function consume(current) {
    let progressAt = 0;
    try {
      for await (const m of current) {
        if (m.type === "system" && m.subtype === "init" && m.session_id !== announced) {
          announced = m.session_id;
          const resumed = state.nativeSessionId === m.session_id;
          state.nativeSessionId = m.session_id;
          if (!resumed) delete state.usageTotals;
          saveState();
          emit("started", { harness: "claude-code", sessionId: m.session_id, model: m.model, cwd: m.cwd, resumed });
        } else if (m.type === "assistant") {
          for (const block of m.message.content ?? []) {
            if (block.type === "text" && block.text.trim()) emit("progress", { text: block.text });
            if (block.type === "tool_use") emit("progress", { tool: block.name, input: toolInput(block.input) });
          }
          progressAt = Date.now();
        } else if (m.type === "result") {
          const { totals, turn } = turnUsage(m, state.usageTotals);
          state.usageTotals = totals;
          saveState();
          emit("turn_done", {
            subtype: m.subtype,
            result: m.result ?? "",
            turns: m.num_turns,
            usage: turn,
            durationMs: m.duration_ms,
            sinceProgressMs: Date.now() - progressAt,
          });
        }
      }
      if (!stopped && !handedOff) emit("error", { message: "Claude Code ended the session unexpectedly." });
    } catch (error) {
      if (!stopped && !handedOff) emit("error", { message: String(error?.stack ?? error) });
    }
  }

  async function apply(cmd, from = "qm") {
    if (cmd.type === "send" || cmd.type === "steer") {
      if (from === "qm" && (Date.now() - typingAt < TYPING_HOLD_MS || handedOff)) {
        held.push(cmd);
        emit("held", {
          text: cmd.text,
          reason: handedOff ? "engineer has the session" : "engineer is typing",
        });
        return;
      }
      command = cmd.seq ?? null;
      const by = cmd.by ?? from;
      const steer = `[Steering from ${by === "qm" ? "QM" : by}] ${cmd.text}`;
      push(cmd.type === "steer" ? steer : cmd.text, by, cmd.onBehalfOf);
    } else if (cmd.type === "interrupt") {
      command = cmd.seq ?? null;
      await q?.interrupt();
      emit("interrupted", { by: cmd.by ?? from });
      if (cmd.text) push(cmd.text, cmd.by ?? from, cmd.onBehalfOf);
    } else if (cmd.type === "answer") answer(cmd);
    else if (cmd.type === "set_mode") await q?.setPermissionMode(cmd.mode);
    else if (cmd.type === "stop") {
      stopped = true;
      for (const [id, req] of pending) {
        pending.delete(id);
        req.resolve({ behavior: "deny", message: "Session stopped." });
      }
      q?.close();
      await archive();
      emit("exited", { reason: cmd.reason ?? "stopped" });
    }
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
        ...(state.nativeSessionId ? ["--claude-session", state.nativeSessionId] : []),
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
    createInterface({ input: socket }).on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.typing) typingAt = Date.now();
      if (msg.send) {
        typingAt = Date.now();
        command = null;
        push(msg.send, "engineer");
      }
      if (msg.interrupt) void apply({ type: "interrupt", by: "engineer" }, "engineer");
      if (msg.answer) void apply({ type: "answer", ...msg.answer, by: "engineer" }, "engineer");
      if (msg.handoff) {
        handedOff = true;
        q?.close();
        emit("handed_off", { sessionId: state.nativeSessionId, cwd: config.cwd });
        socket.write(
          `${JSON.stringify({ resumeWith: `cd '${config.cwd}' && claude --resume ${state.nativeSessionId}` })}\n`,
        );
      }
      if (msg.takeback) {
        handedOff = false;
        start();
        emit("taken_back", {});
      }
    });
  });
  rmSync(paths.socket, { force: true });
  server.listen(paths.socket);
  process.on("SIGTERM", () => {
    q?.close();
    server.close();
    process.exit(0);
  });

  emit("connected", { cwd: config.cwd });
  const lastTurn = readEvents().findLast((e) => ["input", "turn_done", "exited"].includes(e.kind));
  if (lastTurn?.kind === "input")
    emit("error", {
      message:
        "The bridge restarted while Claude Code was working; that turn was cut short and its pending requests are gone. Send it a message to continue.",
    });
  start();
  await syncLoop();
  server.close();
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
  console.log(
    `Attached to the harness in ${config.cwd}. Type to talk to Claude Code; QM holds its messages while you type.`,
  );
  console.log(
    "Commands: /interrupt, /allow <requestId>, /deny <requestId> [why], /handoff (drive it in the claude CLI), /takeback, /quit",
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
