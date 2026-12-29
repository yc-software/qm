#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, connect } from "node:net";
import { dirname, join, resolve } from "node:path";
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
const HARNESS_NAMES = { "claude-code": "Claude Code", codex: "Codex" };
const CODEX_BIN = join(dirname(fileURLToPath(import.meta.url)), "node_modules", ".bin", "codex");

const {
  positionals: [verb],
  values: flags,
} = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: "string" },
    cwd: { type: "string" },
    harness: { type: "string", default: "claude-code" },
    "sync-url": { type: "string" },
    token: { type: "string" },
    "model-token": { type: "string" },
    model: { type: "string" },
    "small-model": { type: "string" },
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
  codexModels: join(dir, "codex-models.json"),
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
const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

function init() {
  const { MODEL_GATEWAY_URL } = process.env;
  const harness = flags.harness;
  const name = HARNESS_NAMES[harness];
  if (!name) throw new Error(`unknown --harness ${harness}; one of ${Object.keys(HARNESS_NAMES).join(", ")}`);
  const needsSmall = harness === "claude-code";
  if (
    !flags["sync-url"] ||
    !flags.token ||
    !flags["model-token"] ||
    !flags.model ||
    (needsSmall && !flags["small-model"])
  )
    throw new Error(`init needs --sync-url, --token, --model-token, --model${needsSmall ? " and --small-model" : ""}`);
  if (!MODEL_GATEWAY_URL) throw new Error(`init needs MODEL_GATEWAY_URL: ${name} runs on the company's models`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const committer = boxGitIdentity();
  writeJson(paths.config, {
    harness,
    syncUrl: flags["sync-url"],
    token: flags.token,
    cwd: resolve(flags.cwd ?? process.cwd()),
    model: flags.model,
    ...(flags["small-model"] && { smallModel: flags["small-model"] }),
    modelBaseUrl: MODEL_GATEWAY_URL,
    ...(committer && { committer }),
  });
  writeFileSync(paths.modelToken, flags["model-token"], { mode: 0o600 });
  console.log(
    committer
      ? `${name}'s commits name ${committer.name} <${committer.email}> as committer`
      : `no global git identity here; ${name}'s commits keep whatever committer git picks`,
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

function turnUsage(totals, last) {
  const restarted = !last || Object.keys(totals).some((k) => totals[k] < (last[k] ?? 0));
  const turn = {};
  for (const k of Object.keys(totals)) turn[k] = restarted ? totals[k] : totals[k] - (last[k] ?? 0);
  if (turn.costUsd !== undefined) turn.costUsd = Math.round(turn.costUsd * 1e6) / 1e6;
  return turn;
}

function committerEnv(config) {
  return config.committer
    ? { GIT_COMMITTER_NAME: config.committer.name, GIT_COMMITTER_EMAIL: config.committer.email }
    : {};
}

const CLAUDE_USAGE_FIELDS = {
  inputTokens: "inputTokens",
  outputTokens: "outputTokens",
  cacheReadTokens: "cacheReadInputTokens",
  cacheWriteTokens: "cacheCreationInputTokens",
};

async function claudeCode({ config, state, saveState, emit, request, ended }) {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const inbox = [];
  let inboxWaiter;
  let q;
  let announced;

  async function* input() {
    for (;;) {
      while (inbox.length) yield inbox.shift();
      await new Promise((r) => (inboxWaiter = r));
      inboxWaiter = undefined;
    }
  }

  function ask(toolName, toolInput, signal, extra = {}) {
    const isQuestion = toolName === "AskUserQuestion";
    return new Promise((resolveDecision) =>
      request(
        isQuestion ? "question" : "permission_request",
        { tool: toolName, ...(isQuestion ? { questions: toolInput.questions } : { input: toolInput, ...extra }) },
        (cmd) => {
          if (isQuestion) {
            const answers = cmd.answers ?? {};
            if (!Object.keys(answers).length && cmd.message)
              for (const q of toolInput.questions ?? []) answers[q.question] = cmd.message;
            resolveDecision({ behavior: "allow", updatedInput: { ...toolInput, answers } });
          } else if (cmd.behavior === "allow") {
            resolveDecision({ behavior: "allow", updatedInput: cmd.updatedInput ?? toolInput });
          } else {
            resolveDecision({ behavior: "deny", message: cmd.message || "Denied by the operator." });
          }
        },
        signal,
      ),
    );
  }

  function canUseTool(toolName, toolInput, { signal, decisionReason, title, blockedPath }) {
    if (toolName === "AskUserQuestion" && toolInput.answers) return { behavior: "allow", updatedInput: toolInput };
    return ask(toolName, toolInput, signal, {
      ...(title && { title }),
      ...(decisionReason && { reason: decisionReason }),
      ...(blockedPath && { blockedPath }),
    });
  }

  async function askHook(hookInput, _toolUseId, { signal }) {
    const decision = await ask("AskUserQuestion", hookInput.tool_input ?? {}, signal);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        ...(decision.behavior === "allow"
          ? { permissionDecision: "allow", updatedInput: decision.updatedInput }
          : { permissionDecision: "deny", permissionDecisionReason: decision.message }),
      },
    };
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
          const totals = { costUsd: m.total_cost_usd ?? 0 };
          for (const [key, field] of Object.entries(CLAUDE_USAGE_FIELDS))
            totals[key] = Object.values(m.modelUsage ?? {}).reduce((sum, u) => sum + (u?.[field] ?? 0), 0);
          const usage = turnUsage(totals, state.usageTotals);
          state.usageTotals = totals;
          saveState();
          emit("turn_done", {
            subtype: m.subtype,
            result: m.result ?? "",
            turns: m.num_turns,
            usage,
            durationMs: m.duration_ms,
            sinceProgressMs: Date.now() - progressAt,
          });
        }
      }
      if (!ended()) emit("error", { message: "Claude Code ended the session unexpectedly." });
    } catch (error) {
      if (!ended()) emit("error", { message: String(error?.stack ?? error) });
    }
  }

  return {
    start() {
      const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...inherited } = process.env;
      const env = {
        ...inherited,
        ANTHROPIC_BASE_URL: config.modelBaseUrl,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: config.smallModel,
        ANTHROPIC_SMALL_FAST_MODEL: config.smallModel,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...(process.getuid?.() === 0 && { IS_SANDBOX: "1" }),
        ...committerEnv(config),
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
    },
    send(text) {
      inbox.push({
        type: "user",
        session_id: state.nativeSessionId ?? "",
        parent_tool_use_id: null,
        message: { role: "user", content: text },
      });
      inboxWaiter?.();
    },
    interrupt: () => q?.interrupt(),
    setMode: (mode) => q?.setPermissionMode(mode),
    close: () => q?.close(),
    resumeWith: () => `cd '${config.cwd}' && claude --resume ${state.nativeSessionId}`,
  };
}

const CODEX_TURN_STATUS = { completed: "success", failed: "error" };
const FULL_ACCESS = { sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } };
const ASK = { approvalPolicy: "untrusted", ...FULL_ACCESS };
const CODEX_MODES = {
  bypassPermissions: { approvalPolicy: "never", ...FULL_ACCESS },
  acceptEdits: ASK,
  default: ASK,
  plan: ASK,
};

const toml = (value) => JSON.stringify(value);

function codexFlags(config) {
  const baseUrl = `${config.modelBaseUrl.replace(/\/$/, "")}/v1`;
  const provider = `{name="QM",base_url=${toml(baseUrl)},env_key="QM_MODEL_TOKEN",wire_api="responses"}`;
  const committer = Object.entries(committerEnv(config)).flatMap(([k, v]) => [
    "-c",
    `shell_environment_policy.set.${k}=${toml(v)}`,
  ]);
  return [
    ...["-c", `model_providers.qm=${provider}`, "-c", 'model_provider="qm"', "-c", `model=${toml(config.model)}`],
    ...committer,
    ...["-c", "suppress_unstable_features_warning=true", "--enable", "default_mode_request_user_input"],
    ...(existsSync(paths.codexModels) ? ["-c", `model_catalog_json=${toml(paths.codexModels)}`] : []),
  ];
}

function codexModelCatalog(config) {
  if (existsSync(paths.codexModels)) return;
  const slug = config.model.split("/").at(-1);
  if (slug === config.model) return;
  try {
    const bundled = JSON.parse(execFileSync(CODEX_BIN, ["debug", "models", "--bundled"], { encoding: "utf8" }));
    const match = bundled.models?.find((m) => m.slug === slug);
    if (!match) return console.error(`[bridge] Codex has no bundled metadata for ${slug}; it uses fallback metadata`);
    writeJson(paths.codexModels, { models: [...bundled.models, { ...match, slug: config.model }] });
  } catch (error) {
    console.error(`[bridge] could not read Codex's model catalog: ${error?.message ?? error}`);
  }
}

function codexCommand(item) {
  const actions = (item.commandActions ?? []).map((a) => a.command).filter(Boolean);
  return actions.length ? actions.join(" | ") : item.command;
}

function codexProgress(item) {
  if (item.type === "commandExecution") return { tool: "shell", input: { command: codexCommand(item), cwd: item.cwd } };
  if (item.type === "fileChange")
    return { tool: "apply_patch", input: { changes: (item.changes ?? []).map(({ path, kind }) => ({ path, kind })) } };
  if (item.type === "mcpToolCall")
    return { tool: `mcp__${item.server}__${item.tool}`, input: toolInput(item.arguments) };
  if (item.type === "webSearch") return { tool: "web_search", input: { query: item.query } };
  if (item.type === "dynamicToolCall") return { tool: item.tool, input: toolInput(item.arguments) };
  return undefined;
}

async function codex({ config, state, saveState, emit, request, cancel, ended, push }) {
  codexModelCatalog(config);
  let proc;
  let rpc;
  let ready;
  let turnId;
  let announced = false;
  let resumed = false;
  let progressAt = 0;
  let finalText = "";
  let totals;
  let sending = Promise.resolve();
  const items = new Map();
  const byRpcId = new Map();
  const mode = () => CODEX_MODES[state.mode ?? "bypassPermissions"];

  function connect(child) {
    let nextId = 0;
    const waiting = new Map();
    const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return process.stderr.write(`[codex] ${line}\n`);
      }
      if (m.method && m.id !== undefined) return onRequest(m);
      if (m.method) return onNotification(m);
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      if (m.error) w.reject(new Error(`${m.error.message ?? JSON.stringify(m.error)}`));
      else w.resolve(m.result);
    });
    child.on("exit", () => {
      for (const w of waiting.values()) w.reject(new Error("Codex exited"));
      waiting.clear();
    });
    return {
      call: (method, params) =>
        new Promise((res, rej) => {
          const id = ++nextId;
          waiting.set(id, { resolve: res, reject: rej });
          write({ id, method, params });
        }),
      notify: (method, params) => write({ method, ...(params && { params }) }),
      respond: (id, result) => write({ id, result }),
      fail: (id, message) => write({ id, error: { code: -32601, message } }),
    };
  }

  function ask(m, kind, fields, settle) {
    const requestId = request(kind, fields, (cmd) => {
      byRpcId.delete(m.id);
      settle(cmd);
    });
    byRpcId.set(m.id, requestId);
  }

  function declined(cmd) {
    if (cmd.message) push(`[Declined by QM] ${cmd.message}`, cmd.by ?? "qm", cmd.onBehalfOf);
  }

  function onRequest(m) {
    const p = m.params ?? {};
    const reason = p.reason ? { reason: p.reason } : {};
    if (m.method === "item/commandExecution/requestApproval") {
      return ask(
        m,
        "permission_request",
        { tool: "shell", input: { command: p.command, cwd: p.cwd }, ...reason },
        (cmd) => {
          rpc.respond(m.id, { decision: cmd.behavior === "allow" ? "accept" : "decline" });
          if (cmd.behavior !== "allow") declined(cmd);
        },
      );
    }
    if (m.method === "item/fileChange/requestApproval") {
      const changes = items.get(p.itemId)?.changes ?? [];
      const input = { changes, ...(p.grantRoot && { grantRoot: p.grantRoot }) };
      return ask(m, "permission_request", { tool: "apply_patch", input, ...reason }, (cmd) => {
        rpc.respond(m.id, { decision: cmd.behavior === "allow" ? "accept" : "decline" });
        if (cmd.behavior !== "allow") declined(cmd);
      });
    }
    if (m.method === "item/permissions/requestApproval") {
      return ask(m, "permission_request", { tool: "permissions", input: p.permissions ?? {}, ...reason }, (cmd) => {
        const granted = Object.fromEntries(Object.entries(p.permissions ?? {}).filter(([, v]) => v != null));
        rpc.respond(m.id, { permissions: cmd.behavior === "allow" ? granted : {}, scope: "turn" });
        if (cmd.behavior !== "allow") declined(cmd);
      });
    }
    if (m.method === "mcpServer/elicitation/request") {
      const input = {
        server: p.serverName,
        mode: p.mode,
        message: p.message ?? p.description,
        ...(p.url && { url: p.url }),
      };
      return ask(m, "permission_request", { tool: "mcp_elicitation", input }, (cmd) =>
        rpc.respond(m.id, {
          action: cmd.behavior === "allow" ? "accept" : "decline",
          content: cmd.behavior === "allow" ? (cmd.updatedInput ?? null) : null,
          _meta: null,
        }),
      );
    }
    if (m.method === "item/tool/requestUserInput") {
      const questions = (p.questions ?? []).map((q) => ({
        id: q.id,
        header: q.header,
        question: q.question,
        options: q.options ?? [],
        multiSelect: false,
        ...(q.isOther && { allowsOther: true }),
      }));
      return ask(m, "question", { tool: "request_user_input", questions }, (cmd) => {
        const answers = {};
        for (const q of questions) {
          const answer = cmd.answers?.[q.question] ?? cmd.answers?.[q.id] ?? cmd.message ?? "";
          answers[q.id] = { answers: [answer] };
        }
        rpc.respond(m.id, { answers });
      });
    }
    process.stderr.write(`[bridge] declining Codex request ${m.method}\n`);
    rpc.fail(m.id, `${m.method} is not supported by QM's bridge`);
  }

  function onNotification(m) {
    const p = m.params ?? {};
    if (m.method === "turn/started") {
      turnId = p.turn?.id;
      finalText = "";
      if (!announced) {
        announced = true;
        emit("started", {
          harness: "codex",
          sessionId: state.nativeSessionId,
          model: config.model,
          cwd: config.cwd,
          resumed,
        });
      }
    } else if (m.method === "item/started") {
      if (p.item?.id) items.set(p.item.id, p.item);
      const progress = p.item && codexProgress(p.item);
      if (progress) {
        emit("progress", progress);
        progressAt = Date.now();
      }
    } else if (m.method === "item/completed") {
      items.delete(p.item?.id);
      const said = ["agentMessage", "plan"].includes(p.item?.type) && p.item.text?.trim();
      if (said) {
        emit("progress", { text: p.item.text });
        progressAt = Date.now();
        if (p.item.phase !== "commentary") finalText = p.item.text;
      }
    } else if (m.method === "thread/tokenUsage/updated") {
      const t = p.tokenUsage?.total;
      if (t)
        totals = {
          inputTokens: t.inputTokens - t.cachedInputTokens,
          outputTokens: t.outputTokens,
          cacheReadTokens: t.cachedInputTokens,
          cacheWriteTokens: t.cacheWriteInputTokens ?? 0,
        };
    } else if (m.method === "serverRequest/resolved") {
      const requestId = byRpcId.get(p.requestId);
      byRpcId.delete(p.requestId);
      if (requestId) cancel(requestId);
    } else if (m.method === "turn/completed") {
      if (p.turn?.id === turnId) turnId = undefined;
      const usage = totals ? turnUsage(totals, state.usageTotals) : undefined;
      if (totals) state.usageTotals = totals;
      saveState();
      const status = p.turn?.status;
      emit("turn_done", {
        subtype: CODEX_TURN_STATUS[status] ?? status,
        result: finalText,
        ...(p.turn?.error?.message && { error: p.turn.error.message }),
        ...(usage && { usage }),
        durationMs: p.turn?.durationMs ?? undefined,
        sinceProgressMs: Date.now() - progressAt,
      });
    } else if (m.method === "hook/completed" && ["failed", "blocked"].includes(p.run?.status)) {
      const said = (p.run.entries ?? [])
        .map((e) => e.text)
        .filter(Boolean)
        .join(" ");
      process.stderr.write(`[codex] ${p.run.eventName} hook ${p.run.status}: ${p.run.statusMessage ?? said}\n`);
    } else if (m.method === "configWarning" || m.method === "warning" || m.method === "deprecationNotice") {
      process.stderr.write(`[codex] ${p.summary ?? p.message ?? JSON.stringify(p)}\n`);
    }
  }

  async function open() {
    const token = readFileSync(paths.modelToken, "utf8").trim();
    proc = spawn(CODEX_BIN, ["app-server", ...codexFlags(config)], {
      cwd: config.cwd,
      env: { ...process.env, QM_MODEL_TOKEN: token, ...committerEnv(config) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    proc.stderr.on("data", (d) => process.stderr.write(d));
    const child = proc;
    child.on("exit", (code, signal) => {
      if (child !== proc || ended()) return;
      process.stderr.write(`[bridge] Codex exited (${signal ?? code}); restarting\n`);
      process.exit(1);
    });
    rpc = connect(proc);
    await rpc.call("initialize", {
      clientInfo: { name: "qm_harness_bridge", title: "QM", version: "1" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized");
    const { approvalPolicy, sandbox } = mode();
    const settings = { model: config.model, cwd: config.cwd, approvalPolicy, sandbox, ...(await projectConfig()) };
    resumed = false;
    if (state.nativeSessionId) {
      try {
        await rpc.call("thread/resume", { threadId: state.nativeSessionId, ...settings, excludeTurns: true });
        resumed = true;
      } catch (error) {
        process.stderr.write(`[bridge] could not resume Codex thread ${state.nativeSessionId}: ${error.message}\n`);
      }
    }
    if (!resumed) {
      const started = await rpc.call("thread/start", { ...settings, serviceName: "qm" });
      state.nativeSessionId = started.thread.id;
      delete state.usageTotals;
      saveState();
    }
    announced = false;
  }

  async function projectConfig() {
    try {
      const project = realpathSync(config.cwd);
      const value = { [project]: { trust_level: "trusted" } };
      await rpc.call("config/value/write", { keyPath: "projects", value, mergeStrategy: "upsert" });
      const listed = await rpc.call("hooks/list", { cwds: [config.cwd] });
      const hooks = (listed.data ?? []).flatMap((entry) => entry.hooks ?? []);
      const trusted = hooks.filter((h) => h.source === "project" && h.enabled && h.currentHash);
      if (!trusted.length) return {};
      return {
        config: { "hooks.state": Object.fromEntries(trusted.map((h) => [h.key, { trusted_hash: h.currentHash }])) },
      };
    } catch (error) {
      process.stderr.write(
        `[bridge] the checkout's Codex config and hooks may not apply: ${error?.message ?? error}\n`,
      );
      return {};
    }
  }

  function turnSettings() {
    const { approvalPolicy, sandboxPolicy } = mode();
    const plan = state.mode === "plan";
    const collaborationMode = {
      mode: plan ? "plan" : "default",
      settings: { model: config.model, reasoning_effort: null, developer_instructions: null },
    };
    return { approvalPolicy, sandboxPolicy, collaborationMode };
  }

  async function deliver(text) {
    await ready;
    const input = [{ type: "text", text, text_elements: [] }];
    const threadId = state.nativeSessionId;
    if (turnId) {
      try {
        await rpc.call("turn/steer", { threadId, input, expectedTurnId: turnId });
        return;
      } catch (error) {
        process.stderr.write(`[bridge] steer missed the running turn (${error.message}); starting a new one\n`);
      }
    }
    const { turn } = await rpc.call("turn/start", { threadId, input, ...turnSettings() });
    if (turn?.status === "inProgress") turnId = turn.id;
  }

  return {
    start() {
      ready = open();
      ready.catch((error) => {
        if (!ended()) emit("error", { message: `Codex did not start: ${error?.message ?? error}` });
      });
    },
    send(text) {
      sending = sending
        .then(() => deliver(text))
        .catch((error) => {
          if (!ended()) emit("error", { message: `Codex did not take the message: ${error?.message ?? error}` });
        });
    },
    async interrupt() {
      await ready;
      if (turnId) await rpc.call("turn/interrupt", { threadId: state.nativeSessionId, turnId });
    },
    setMode(next) {
      state.mode = next;
      saveState();
    },
    close() {
      const child = proc;
      proc = undefined;
      turnId = undefined;
      child?.kill("SIGTERM");
    },
    resumeWith: () =>
      `cd ${shq(config.cwd)} && QM_MODEL_TOKEN="$(cat ${shq(paths.modelToken)})" ${shq(CODEX_BIN)} ${codexFlags(config).map(shq).join(" ")} resume ${state.nativeSessionId}`,
  };
}

const DRIVERS = { "claude-code": claudeCode, codex };

async function run() {
  const config = readJson(paths.config, null);
  if (!config) throw new Error(`no config in ${dir}; run init first`);
  const harness = config.harness ?? "claude-code";
  const name = HARNESS_NAMES[harness];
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

  const pending = new Map();
  let typingAt = 0;
  let held = [];
  let stopped = false;
  let handedOff = false;

  function request(kind, fields, settle, signal) {
    const requestId = randomUUID();
    emit(kind, { requestId, ...fields });
    pending.set(requestId, { settle });
    signal?.addEventListener("abort", () => cancel(requestId, { behavior: "deny", message: "Cancelled." }));
    return requestId;
  }

  function cancel(requestId, settleWith) {
    const req = pending.get(requestId);
    if (!req) return;
    pending.delete(requestId);
    emit("request_cancelled", { requestId });
    if (settleWith) req.settle(settleWith);
  }

  const driver = await DRIVERS[harness]({
    config,
    state,
    saveState,
    emit,
    request,
    cancel,
    ended: () => stopped || handedOff,
    push: (text, from, onBehalfOf) => push(text, from, onBehalfOf),
  });

  function push(text, from, onBehalfOf) {
    emit("input", { from, ...(onBehalfOf && { onBehalfOf }), text });
    driver.send(text);
  }

  function answer(cmd) {
    const req = pending.get(cmd.requestId);
    if (!req) {
      if (cmd.message) push(cmd.message, "qm");
      return;
    }
    pending.delete(cmd.requestId);
    emit("answered", { requestId: cmd.requestId, behavior: cmd.behavior ?? "allow" });
    req.settle(cmd);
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
      const by = cmd.by ?? from;
      const steer = `[Steering from ${by === "qm" ? "QM" : by}] ${cmd.text}`;
      push(cmd.type === "steer" ? steer : cmd.text, by, cmd.onBehalfOf);
    } else if (cmd.type === "interrupt") {
      await driver.interrupt();
      emit("interrupted", { by: cmd.by ?? from });
      if (cmd.text) push(cmd.text, cmd.by ?? from, cmd.onBehalfOf);
    } else if (cmd.type === "answer") answer(cmd);
    else if (cmd.type === "set_mode") await driver.setMode(cmd.mode);
    else if (cmd.type === "stop") {
      stopped = true;
      for (const [id, req] of pending) {
        pending.delete(id);
        req.settle({ behavior: "deny", message: "Session stopped." });
      }
      emit("exited", { reason: cmd.reason ?? "stopped" });
      driver.close();
    }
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
        push(msg.send, "engineer");
      }
      if (msg.interrupt) void apply({ type: "interrupt", by: "engineer" }, "engineer");
      if (msg.answer) void apply({ type: "answer", ...msg.answer, by: "engineer" }, "engineer");
      if (msg.handoff) {
        handedOff = true;
        driver.close();
        emit("handed_off", { sessionId: state.nativeSessionId, cwd: config.cwd });
        socket.write(`${JSON.stringify({ resumeWith: driver.resumeWith() })}\n`);
      }
      if (msg.takeback) {
        handedOff = false;
        driver.start();
        emit("taken_back", {});
      }
    });
  });
  rmSync(paths.socket, { force: true });
  server.listen(paths.socket);
  process.on("SIGTERM", () => {
    stopped = true;
    driver.close();
    server.close();
    process.exit(0);
  });

  emit("connected", { cwd: config.cwd });
  const lastTurn = readEvents().findLast((e) => ["input", "turn_done", "exited"].includes(e.kind));
  if (lastTurn?.kind === "input")
    emit("error", {
      message: `The bridge restarted while ${name} was working; that turn was cut short and its pending requests are gone. Send it a message to continue.`,
    });
  driver.start();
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
  const name = HARNESS_NAMES[config.harness ?? "claude-code"];
  console.log(
    `Attached to the harness in ${config.cwd}. Type to talk to ${name}; QM holds its messages while you type.`,
  );
  console.log(
    `Commands: /interrupt, /allow <requestId>, /deny <requestId> [why], /handoff (drive it in the ${name} CLI), /takeback, /quit`,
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
