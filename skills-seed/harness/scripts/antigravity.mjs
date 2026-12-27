import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

const BILLING = "Google AI subscription";
const PLANS = ["Google AI Pro", "Google AI Ultra"];
const NOT_A_PLAN =
  "Antigravity runs only on a personal Google AI Pro or Ultra plan, and this account can't be confirmed as one";
const UNATTENDED_MODE = "auto";
const SETTINGS = join(homedir(), ".gemini", "antigravity-cli", "settings.json");
const AGY_CONFIG = join(homedir(), ".gemini", "config", "config.json");
const SIGN_IN =
  "Antigravity isn't signed in on this computer. Sign in with the person's Google account: run `agy login --no-browser` there, open the URL it prints, and paste the code back.";
const QM_MODES = { default: "default", acceptEdits: "accept-edits", plan: "plan" };
const PASSED_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TZ",
  "DBUS_SESSION_BUS_ADDRESS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_USE_ENV_PROXY",
  ...["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
]);
const PASSED_PREFIXES = ["LC_", "XDG_"];
const BILLING_PREFIXES = ["GEMINI_", "GOOGLE_", "AGY_", "VERTEX"];
const AUTH_REQUIRED = -32000;
const SESSION_NOT_FOUND = -32002;
const CLOSE_GRACE_MS = 5_000;
const EVIDENCE_CHARS = 2_000;
const CRASHES_BEFORE_GIVING_UP = 3;
const execAgy = promisify(execFile);

export function driverConfig(flags) {
  if (flags["model-token"])
    throw new Error("Antigravity runs on the person's own Google AI subscription and takes no --model-token");
  return {
    config: {
      ...(flags.model && { model: flags.model }),
      ...(flags["thought-level"] && { thoughtLevel: flags["thought-level"] }),
      ...(flags.agy && { agy: resolve(flags.agy) }),
    },
  };
}

function agyEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => PASSED_ENV.has(name) || PASSED_PREFIXES.some((prefix) => name.startsWith(prefix)),
    ),
  );
}

function agyPath(configured) {
  if (configured) return existsSync(configured) ? configured : null;
  const dirs = [...(process.env.PATH ?? "").split(":"), join(homedir(), ".local", "bin")];
  return dirs.map((d) => join(d, "agy")).find((path) => existsSync(path)) ?? null;
}

const readSettings = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
const tail = (text) => (text.length > EVIDENCE_CHARS ? `…${text.slice(-EVIDENCE_CHARS)}` : text);

function billingProblems() {
  let settings;
  let agyConfig;
  try {
    [settings, agyConfig] = [readSettings(SETTINGS), readSettings(AGY_CONFIG)];
  } catch (error) {
    return [`Antigravity's settings can't be read (${error.message})`];
  }
  const problems = [];
  if (settings.useG1Credits === true) problems.push(`AI credit overages are on (useG1Credits in ${SETTINGS})`);
  else if (settings.useG1Credits !== false)
    problems.push(
      `useG1Credits isn't set to false in ${SETTINGS}; unset, agy can inherit the desktop App's AI credit overage setting`,
    );
  if (settings.modelProvider)
    problems.push(`modelProvider is "${settings.modelProvider}" in ${SETTINGS}, which bills a Gemini API key`);
  if (settings.gcp)
    problems.push(`a Google Cloud project sign-in (gcp) is saved in ${SETTINGS}, which bills that project`);
  if (agyConfig.userSettings?.enableAdc)
    problems.push(`enableAdc is on in ${AGY_CONFIG}, which bills Google Cloud through Application Default Credentials`);
  return problems;
}

async function agyRun(agy, args) {
  try {
    const { stdout } = await execAgy(agy, args, { env: agyEnv(), encoding: "utf8" });
    return { ok: true, stdout };
  } catch (error) {
    const said = `${error.stderr ?? ""}`.trim() || `${error.stdout ?? ""}`.trim() || error.message;
    return { ok: false, stdout: `${error.stdout ?? ""}`, detail: `agy ${args.join(" ")}: ${said}` };
  }
}

async function signIn(agy) {
  const result = await agyRun(agy, ["login", "--status"]);
  return result.ok ? { ok: true } : { ok: false, message: `${SIGN_IN} (${result.detail})` };
}

async function subscriptionQuota(agy) {
  const result = await agyRun(agy, ["usage", "--json"]);
  if (!result.ok) return { ok: false, error: result.detail };
  let usage;
  try {
    usage = JSON.parse(result.stdout);
  } catch (error) {
    return { ok: false, error: `agy usage --json didn't print JSON (${error.message}): ${tail(result.stdout)}` };
  }
  const groups = usage.status === "SUCCESS" ? usage.command?.data?.groups : undefined;
  const quota = (Array.isArray(groups) ? groups : []).flatMap((g) =>
    (g.buckets ?? [])
      .filter((b) => b.window)
      .map((b) => ({
        group: g.name,
        window: b.window,
        remaining: Math.round((b.remaining_fraction ?? 0) * 100) / 100,
        ...(b.reset_time && { resetsAt: b.reset_time }),
      })),
  );
  return quota.length
    ? { ok: true, quota }
    : { ok: false, error: `agy usage --json lists no subscription quota for this account: ${tail(result.stdout)}` };
}

function previousSessions() {
  const root = join(homedir(), ".qm-harness");
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((name) => {
    const config = readSettings(join(root, name, "config.json"));
    const state = readSettings(join(root, name, "state.json"));
    if (config.harness !== "antigravity" || !state.nativeSessionId) return [];
    const running = existsSync(join(root, name, "supervisor.pid"));
    return [{ dir: join(root, name), cwd: config.cwd, sessionId: state.nativeSessionId, running }];
  });
}

async function doctor(flags) {
  const agy = agyPath(flags.agy);
  const report = { installed: !!agy, agy, billing: BILLING };
  const next = [];
  let signedIn;
  if (agy) {
    report.version = (await agyRun(agy, ["--version"])).stdout.trim();
    signedIn = await signIn(agy);
    report.signedIn = signedIn.ok;
  } else
    next.push("Install Antigravity CLI: bash install.sh antigravity (runs Google's installer), or pass --agy <path>.");
  report.subscriptionOnly = await billingProblems();
  if (report.subscriptionOnly.length)
    next.push(
      "Turn AI credit overages off and remove API-key or Cloud billing; `antigravity.mjs subscription-only` sets useG1Credits to false.",
    );
  report.ignoredEnv = Object.keys(process.env).filter((name) =>
    BILLING_PREFIXES.some((prefix) => name.startsWith(prefix)),
  );
  if (report.signedIn) {
    const quota = await subscriptionQuota(agy);
    report.quota = quota.ok ? quota.quota : { error: quota.error };
    if (!quota.ok) next.push(`${NOT_A_PLAN}: ${quota.error}.`);
    const models = await agyRun(agy, ["models"]);
    report.models = models.ok ? models.stdout.trim().split("\n").filter(Boolean) : { error: models.detail };
    report.ready = quota.ok && !report.subscriptionOnly.length;
  } else {
    if (agy) next.push(signedIn.message);
    report.ready = false;
  }
  report.sessions = previousSessions();
  report.next = next;
  console.log(JSON.stringify(report, null, 2));
  return report.ready ? 0 : 1;
}

async function printUsage(flags) {
  const agy = agyPath(flags.agy);
  if (!agy) {
    console.error("Antigravity CLI (agy) isn't installed here.");
    return 1;
  }
  const result = await agyRun(agy, ["usage", "--json"]);
  process.stdout.write(result.stdout);
  if (!result.ok) console.error(result.detail);
  return result.ok ? 0 : 1;
}

function subscriptionOnly() {
  let settings;
  try {
    settings = readSettings(SETTINGS);
  } catch (error) {
    console.error(`${SETTINGS} isn't valid JSON (${error.message}); fix it by hand and set "useG1Credits": false.`);
    return 1;
  }
  if (settings.useG1Credits === false) {
    console.log(`useG1Credits is already false in ${SETTINGS}.`);
    return 0;
  }
  mkdirSync(dirname(SETTINGS), { recursive: true });
  writeFileSync(`${SETTINGS}.tmp`, `${JSON.stringify({ ...settings, useG1Credits: false }, null, 2)}\n`);
  renameSync(`${SETTINGS}.tmp`, SETTINGS);
  console.log(
    `Set useG1Credits to false in ${SETTINGS} (was ${JSON.stringify(settings.useG1Credits ?? null)}); other settings unchanged.`,
  );
  return 0;
}

function selectOptions(configOptions) {
  return Object.fromEntries(
    (configOptions ?? [])
      .filter((o) => o.type === "select")
      .map((o) => [
        o.id,
        {
          current: o.currentValue,
          values: o.options.flatMap((v) => v.options ?? [v]).map(({ value, name }) => ({ value, name })),
        },
      ]),
  );
}

const choicesOf = (s) =>
  s.enum ?? s.oneOf?.map((o) => o.const) ?? s.items?.enum ?? s.items?.anyOf?.map((o) => o.const) ?? undefined;

function fill(schema, cmd) {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {}).flatMap(([key, s]) => {
      const answered = cmd.answers?.[key] ?? (s.title ? cmd.answers?.[s.title] : undefined);
      const raw = answered ?? (s.type === "boolean" ? undefined : cmd.message);
      if (raw === undefined) return [];
      if (s.type === "boolean") return [[key, ["true", "yes", "y"].includes(raw.trim().toLowerCase())]];
      if (s.type === "number" || s.type === "integer") return [[key, Number(raw)]];
      if (s.type === "array")
        return [
          [
            key,
            raw
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean),
          ],
        ];
      return [[key, raw]];
    }),
  );
}

const failure = (error) => ({
  message: error?.message ?? String(error),
  ...(error?.code !== undefined && { code: error.code }),
  ...(error?.data !== undefined && { data: error.data }),
  ...(typeof error?.data?.resetsAt === "string" && { resetsAt: error.data.resetsAt }),
  ...(error?.code === AUTH_REQUIRED && { signIn: SIGN_IN }),
});

const toolOutput = (call) =>
  tail(
    [
      ...(call.content ?? []).filter((c) => c.content?.type === "text").map((c) => c.content.text),
      ...(call.rawOutput === undefined ? [] : [JSON.stringify(call.rawOutput)]),
    ]
      .join("\n")
      .trim(),
  );

function createOptions() {
  let options = {};
  let modes;
  const offered = (option) =>
    options[option] ??
    (option === "mode" && modes
      ? { current: modes.currentModeId, values: modes.availableModes.map((m) => ({ value: m.id, name: m.name })) }
      : undefined);
  const modelName = () => offered("model")?.values.find((v) => v.value === options.model.current)?.name;
  return {
    modelName: () => modelName() ?? options.model?.current,
    current: (option) => offered(option)?.current,
    load(opened) {
      options = selectOptions(opened.configOptions);
      modes = opened.modes ?? undefined;
    },
    update(u) {
      if (u.sessionUpdate === "config_option_update") return void (options = selectOptions(u.configOptions));
      if (modes) modes = { ...modes, currentModeId: u.currentModeId };
      if (options.mode) options = { ...options, mode: { ...options.mode, current: u.currentModeId } };
    },
    pick(option, value) {
      const wanted = option === "mode" ? (QM_MODES[value] ?? value) : value;
      const known = offered(option);
      if (!known)
        return {
          problem: `Antigravity offers no ${option} option in this session; it offers ${Object.keys(options).join(", ") || "none"}.`,
        };
      const match = known.values.find((v) => v.value === wanted || v.name.toLowerCase() === wanted.toLowerCase());
      if (option === "mode" && match?.value === UNATTENDED_MODE)
        return {
          problem: `Antigravity's ${match.name} mode runs commands without asking, and QM keeps every command behind an approval; use default, accept-edits or plan.`,
        };
      if (!match)
        return {
          problem: `${value} isn't an available ${option} for this account; available: ${known.values.map((v) => (v.name === v.value ? v.value : `${v.name} (${v.value})`)).join(", ")}.`,
        };
      return { value: match.value, unchanged: match.value === known.current, viaMode: !options[option] };
    },
    set(option, value, configOptions) {
      if (configOptions) options = selectOptions(configOptions);
      else if (options[option]) options = { ...options, [option]: { ...options[option], current: value } };
      else modes = { ...modes, currentModeId: value };
    },
    summary: () => ({
      model: modelName() ?? options.model?.current,
      ...(options.model && { modelId: options.model.current, models: options.model.values }),
      ...(options.thought_level && {
        thoughtLevel: options.thought_level.current,
        thoughtLevels: options.thought_level.values.map((v) => v.value),
      }),
      mode: offered("mode")?.current,
      modes: offered("mode")?.values.map((v) => v.value),
    }),
  };
}

function createUpdates({ emit, onOptions }) {
  const tools = new Map();
  let message = "";
  let usage;
  const flush = () => {
    if (message.trim()) emit("progress", { text: message });
    message = "";
  };
  function onTool(u) {
    const call = { ...tools.get(u.toolCallId), ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
    tools.set(u.toolCallId, call);
    const tool = call.title ?? call.kind ?? "tool";
    if (u.sessionUpdate === "tool_call") {
      flush();
      emit("progress", {
        tool,
        toolCallId: call.toolCallId,
        ...(call.kind && { toolKind: call.kind }),
        ...(call.rawInput !== undefined && { input: call.rawInput }),
      });
    }
    if (call.status !== "completed" && call.status !== "failed") return;
    tools.delete(u.toolCallId);
    const diffs = (call.content ?? [])
      .filter((c) => c.type === "diff")
      .map((d) => ({ path: d.path, lines: d.newText.split("\n").length, ...(d.oldText == null && { created: true }) }));
    const output = call.status === "failed" ? toolOutput(call) : "";
    emit("tool_done", {
      toolCallId: call.toolCallId,
      tool,
      status: call.status,
      ...(diffs.length && { diffs }),
      ...(output && { output }),
    });
  }
  return {
    flush,
    call: (id) => tools.get(id),
    takeUsage() {
      const taken = usage;
      usage = undefined;
      return taken;
    },
    apply(u) {
      if (u.sessionUpdate === "agent_message_chunk") {
        if (u.content?.type !== "text") return;
        message += u.content.text;
        if (message.endsWith("\n\n")) flush();
      } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") onTool(u);
      else if (u.sessionUpdate === "plan") {
        flush();
        emit("progress", { text: (u.entries ?? []).map((e) => `[${e.status}] ${e.content}`).join("\n") });
      } else if (u.sessionUpdate === "current_mode_update" || u.sessionUpdate === "config_option_update") onOptions(u);
      else if (u.sessionUpdate === "usage_update")
        usage = { used: u.used, size: u.size, ...(u.cost && { cost: u.cost }) };
    },
  };
}

function createRequests({ emit, flush, deliver }) {
  const pending = new Map();
  function ask(kind, details, entry) {
    flush();
    const requestId = randomUUID();
    emit(kind, { requestId, ...details });
    return new Promise((resolve) => pending.set(requestId, { ...entry, resolve }));
  }
  function decide(req, cmd) {
    const allow = (cmd.behavior ?? "allow") === "allow";
    const choice = allow
      ? req.choices.find((c) => c.kind === "allow_once")
      : (req.choices.find((c) => c.kind === "reject_once") ?? req.choices.find((c) => c.kind === "reject_always"));
    req.resolve(
      choice ? { outcome: { outcome: "selected", optionId: choice.optionId } } : { outcome: { outcome: "cancelled" } },
    );
    if (allow && !choice)
      emit("error", {
        message:
          "Antigravity offered no one-time approval for that request, so it was cancelled instead of granted for good.",
      });
    if (!allow && cmd.message) deliver(cmd.message, cmd.by ?? "qm", true);
    return choice ? (cmd.behavior ?? "allow") : "cancelled";
  }
  return {
    permission: (call, choices) =>
      ask(
        "permission_request",
        {
          tool: call.title ?? call.kind ?? "tool",
          ...(call.kind && { toolKind: call.kind }),
          ...(call.rawInput !== undefined && { input: call.rawInput }),
          options: choices.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
        },
        { choices },
      ),
    question(params) {
      if (params.mode !== "form") return { action: "decline" };
      const questions = Object.entries(params.requestedSchema?.properties ?? {}).map(([key, s]) => ({
        question: key,
        type: s.type,
        ...(s.title && { title: s.title }),
        ...(s.description && { description: s.description }),
        ...(choicesOf(s) && { options: choicesOf(s) }),
      }));
      return ask(
        "question",
        { tool: "question", message: params.message, questions },
        { schema: params.requestedSchema ?? {} },
      );
    },
    answer(cmd) {
      const req = pending.get(cmd.requestId);
      if (!req) return false;
      pending.delete(cmd.requestId);
      let behavior = cmd.behavior ?? "allow";
      if (!req.schema) behavior = decide(req, cmd);
      else
        req.resolve(behavior === "deny" ? { action: "decline" } : { action: "accept", content: fill(req.schema, cmd) });
      emit("answered", { requestId: cmd.requestId, behavior });
      return true;
    },
    cancelAll() {
      for (const [requestId, req] of pending) {
        pending.delete(requestId);
        req.resolve(req.schema ? { action: "cancel" } : { outcome: { outcome: "cancelled" } });
        emit("request_cancelled", { requestId });
      }
    },
  };
}

const overSubscription = (problems) =>
  `Stopped Antigravity so it can't bill beyond the Google AI subscription: ${problems.join("; ")}.`;

async function preflight(config) {
  const agy = agyPath(config.agy);
  if (!agy)
    return {
      reason: "agy_missing",
      message: `Antigravity CLI (agy) isn't installed${config.agy ? ` at ${config.agy}` : ""} on this computer; run install.sh antigravity.`,
    };
  const problems = billingProblems();
  if (problems.length) return { reason: "subscription_only", message: overSubscription(problems) };
  const signedIn = await signIn(agy);
  if (!signedIn.ok) return { reason: "auth_required", message: signedIn.message };
  const account = await subscriptionQuota(agy);
  if (!account.ok) return { reason: "subscription_unverified", message: `${NOT_A_PLAN}: ${account.error}.` };
  return { agy, quota: account.quota };
}

async function connectAgy(acp, child, { onUpdate, onPermission, onQuestion }) {
  const connection = acp
    .client({ name: "qm-harness-bridge" })
    .onNotification(acp.methods.client.session.update, ({ params }) => onUpdate(params))
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => onPermission(params))
    .onRequest(acp.methods.client.elicitation.create, ({ params }) => onQuestion(params))
    .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const init = await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
    },
    clientInfo: { name: "qm-harness-bridge", version: "1" },
  });
  return { connection, init };
}

export function createDriver({ config, state, saveState, emit, end, deliver }) {
  const queue = [];
  const options = createOptions();
  let shown = "";
  const showOptions = () => {
    const now = JSON.stringify(options.summary());
    if (shown && now !== shown) emit("options", options.summary());
    if (shown) shown = now;
  };
  const updates = createUpdates({
    emit,
    onOptions(u) {
      options.update(u);
      showOptions();
    },
  });
  const requests = createRequests({ emit, flush: updates.flush, deliver });
  let acp;
  let child;
  let connection;
  let agent;
  let capabilities = {};
  let sessionId;
  let agyBin;
  let busy = 0;
  let loading = false;
  let closing = false;
  let markReady;
  let ready;

  function halt(reason, text) {
    end(reason, { message: text });
    void stop();
  }

  function guardBilling() {
    const problems = billingProblems();
    if (problems.length) halt("subscription_only", overSubscription(problems));
    return !problems.length;
  }

  async function openSession() {
    const base = { cwd: config.cwd, mcpServers: [] };
    const id = state.nativeSessionId;
    if (id && capabilities.sessionCapabilities?.resume)
      return {
        ...(await agent.request(acp.methods.agent.session.resume, { sessionId: id, ...base })),
        sessionId: id,
        resumed: true,
      };
    if (id && capabilities.loadSession) {
      loading = true;
      try {
        return {
          ...(await agent.request(acp.methods.agent.session.load, { sessionId: id, ...base })),
          sessionId: id,
          resumed: true,
        };
      } finally {
        loading = false;
      }
    }
    return { ...(await agent.request(acp.methods.agent.session.new, base)), resumed: false };
  }

  async function configure(option, value) {
    const picked = options.pick(option, value);
    if (picked.problem || picked.unchanged) return picked.problem;
    const result = picked.viaMode
      ? await agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: picked.value })
      : await agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: option,
          value: picked.value,
        });
    options.set(option, picked.value, result?.configOptions);
    state.chosen = { ...state.chosen, [option]: picked.value };
    saveState();
    return undefined;
  }

  async function start() {
    acp = await import("@agentclientprotocol/sdk/unstable");
    closing = false;
    ready = new Promise((r) => (markReady = r));
    const account = await preflight(config);
    if (account.reason) return end(account.reason, { message: account.message });
    agyBin = account.agy;
    child = spawn(agyBin, ["acp"], { cwd: config.cwd, env: agyEnv(), stdio: ["pipe", "pipe", "inherit"] });
    child.on("exit", (code, signal) => {
      if (closing) return;
      state.agyCrashes = (state.agyCrashes ?? 0) + 1;
      saveState();
      if (state.agyCrashes >= CRASHES_BEFORE_GIVING_UP) {
        closing = true;
        return end("agy_crashed", {
          message: `agy acp exited ${state.agyCrashes} times without finishing a turn (last: ${signal ?? code}); its logs are in ~/.gemini/antigravity-cli/log.`,
        });
      }
      process.stderr.write(`[bridge] agy acp exited (${signal ?? code}); restarting to resume the session\n`);
      process.exit(1);
    });
    let init;
    ({ connection, init } = await connectAgy(acp, child, {
      onUpdate(params) {
        if (params.sessionId === sessionId && !loading) updates.apply(params.update);
      },
      onPermission: (params) =>
        requests.permission({ ...updates.call(params.toolCall.toolCallId), ...params.toolCall }, params.options),
      onQuestion: (params) => requests.question(params),
    }));
    agent = connection.agent;
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
      halt(
        "protocol_unsupported",
        `agy speaks ACP protocol ${init.protocolVersion} and this bridge speaks ${acp.PROTOCOL_VERSION}; update whichever is older (install.sh antigravity, agy update).`,
      );
      return;
    }
    capabilities = init.agentCapabilities ?? {};
    let opened;
    try {
      opened = await openSession();
    } catch (error) {
      if (error?.code === AUTH_REQUIRED) return halt("auth_required", `${SIGN_IN} (agy: ${error.message})`);
      if (error?.code === SESSION_NOT_FOUND)
        return halt(
          "session_not_found",
          `Antigravity has no session ${state.nativeSessionId} to resume (${error.message}).`,
        );
      throw error;
    }
    sessionId = opened.sessionId;
    state.nativeSessionId = sessionId;
    saveState();
    const plan = opened._meta?.antigravity?.tier?.name;
    if (!PLANS.includes(plan))
      return halt("subscription_unverified", `${NOT_A_PLAN}: its plan is ${plan ?? "unreported"}.`);
    options.load(opened);
    const chosen = { model: config.model, thought_level: config.thoughtLevel, ...state.chosen };
    for (const [option, value] of [
      ["model", chosen.model],
      ["thought_level", chosen.thought_level],
      ["mode", chosen.mode ?? (options.current("mode") === UNATTENDED_MODE && "default")],
    ]) {
      const problem = value && (await configure(option, value));
      if (problem) return halt("option_unavailable", problem);
    }
    shown = JSON.stringify(options.summary());
    emit("started", {
      harness: "antigravity",
      sessionId,
      resumed: opened.resumed,
      cwd: config.cwd,
      agent: init.agentInfo,
      ...options.summary(),
      billing: BILLING,
      plan,
      quota: account.quota,
    });
    markReady();
  }

  async function send(text, { steer = false } = {}) {
    await ready;
    if (closing) return void emit("dropped", { texts: [text], reason: "the Antigravity session has stopped" });
    if (busy && !steer) return void queue.push(text);
    busy++;
    let result;
    let quota;
    try {
      if (!(await guardBilling())) return;
      result = await agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
    } catch (error) {
      updates.flush();
      emit("error", failure(error));
      if (connection.signal.aborted) return;
    } finally {
      if (busy === 1 && !closing && !connection.signal.aborted) {
        const after = await subscriptionQuota(agyBin);
        if (after.ok) quota = after.quota;
      }
      busy--;
    }
    if (busy || closing) return;
    updates.flush();
    const usage = updates.takeUsage();
    emit("turn_done", {
      stopReason: result?.stopReason ?? "error",
      model: options.modelName(),
      ...(usage && { usage }),
      ...(quota && { quota }),
    });
    if (state.agyCrashes) {
      state.agyCrashes = 0;
      saveState();
    }
    if (queue.length) void send(queue.shift());
  }

  async function interrupt() {
    if (!busy) return;
    await agent.notify(acp.methods.agent.session.cancel, { sessionId });
    requests.cancelAll();
  }

  async function stop() {
    if (closing) return;
    closing = true;
    if (queue.length) emit("dropped", { texts: queue.splice(0), reason: "the Antigravity session stopped first" });
    if (busy) await interrupt();
    requests.cancelAll();
    if (sessionId && capabilities.sessionCapabilities?.close) {
      const closed = await Promise.race([
        agent.request(acp.methods.agent.session.close, { sessionId }).then(
          () => "closed",
          (error) => `session/close failed: ${error?.message ?? error}`,
        ),
        sleep(CLOSE_GRACE_MS, `session/close had no reply in ${CLOSE_GRACE_MS / 1000}s`),
      ]);
      if (closed !== "closed") process.stderr.write(`[bridge] ${closed}; stopping agy anyway\n`);
    }
    child?.stdin.end();
    child?.kill("SIGTERM");
  }

  return {
    start,
    send: (text, opts) => void send(text, opts),
    interrupt,
    answer(cmd) {
      const answered = requests.answer(cmd);
      if (answered) void guardBilling();
      return answered;
    },
    async setOption(option, value) {
      await ready;
      try {
        const problem = await configure(option, value);
        emit(problem ? "error" : "options", problem ? { message: problem } : options.summary());
        if (!problem) shown = JSON.stringify(options.summary());
      } catch (error) {
        emit("error", failure(error));
      }
    },
    stop,
    async handoff() {
      const id = sessionId;
      await stop();
      return `cd '${config.cwd}' && ${agyPath(config.agy) ?? "agy"} --conversation ${id}`;
    },
    close() {
      closing = true;
      child?.kill("SIGTERM");
    },
  };
}

if (import.meta.main) {
  const verbs = { doctor, usage: printUsage, "subscription-only": subscriptionOnly };
  const {
    positionals: [verb],
    values,
  } = parseArgs({ allowPositionals: true, options: { agy: { type: "string" } } });
  if (!Object.hasOwn(verbs, verb ?? "")) {
    console.error("usage: antigravity.mjs doctor|usage|subscription-only [--agy <path>]");
    process.exit(2);
  }
  process.exit(await verbs[verb](values));
}
