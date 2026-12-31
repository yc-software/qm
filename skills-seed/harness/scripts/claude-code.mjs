import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const MODES = ["bypassPermissions", "acceptEdits", "default", "plan"];
const QUESTION_WAIT_S = 7 * 24 * 60 * 60;

export function driverConfig(flags, paths) {
  const { MODEL_GATEWAY_URL } = process.env;
  if (!flags["model-token"] || !flags.model || !flags["small-model"])
    throw new Error("init needs --model-token, --model and --small-model for Claude Code");
  if (!MODEL_GATEWAY_URL) throw new Error("init needs MODEL_GATEWAY_URL: Claude Code runs on the company's models");
  const committer = boxGitIdentity();
  console.log(
    committer
      ? `Claude Code's commits name ${committer.name} <${committer.email}> as committer`
      : "no global git identity here; Claude Code's commits keep whatever committer git picks",
  );
  return {
    config: {
      model: flags.model,
      smallModel: flags["small-model"],
      modelBaseUrl: MODEL_GATEWAY_URL,
      ...(committer && { committer }),
    },
    files: { [paths.modelToken]: flags["model-token"] },
  };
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

function claudeEnv(config) {
  const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...inherited } = process.env;
  return {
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
}

function decision(req, cmd) {
  if (req.toolName === "AskUserQuestion") {
    const answers = cmd.answers ?? {};
    if (!Object.keys(answers).length && cmd.message)
      for (const q of req.toolInput.questions ?? []) answers[q.question] = cmd.message;
    return { behavior: "allow", updatedInput: { ...req.toolInput, answers } };
  }
  if (cmd.behavior === "allow") return { behavior: "allow", updatedInput: cmd.updatedInput ?? req.toolInput };
  return { behavior: "deny", message: cmd.message || "Denied by the operator." };
}

export function createDriver({ config, state, saveState, emit, paths }) {
  const inbox = [];
  let inboxWaiter;
  const pending = new Map();
  let q;
  let announced;
  let stopped = false;
  let handedOff = false;

  async function* input() {
    for (;;) {
      while (inbox.length) yield inbox.shift();
      await new Promise((r) => (inboxWaiter = r));
      inboxWaiter = undefined;
    }
  }

  function request(toolName, reqInput, signal, extra = {}) {
    const requestId = randomUUID();
    const isQuestion = toolName === "AskUserQuestion";
    emit(isQuestion ? "question" : "permission_request", {
      requestId,
      tool: toolName,
      ...(isQuestion ? { questions: reqInput.questions } : { input: reqInput, ...extra }),
    });
    return new Promise((resolveDecision) => {
      pending.set(requestId, { toolName, toolInput: reqInput, resolve: resolveDecision });
      signal?.addEventListener("abort", () => {
        if (!pending.delete(requestId)) return;
        emit("request_cancelled", { requestId });
        resolveDecision({ behavior: "deny", message: "Cancelled." });
      });
    });
  }

  function canUseTool(toolName, reqInput, { signal, decisionReason, title, blockedPath }) {
    if (toolName === "AskUserQuestion" && reqInput.answers) return { behavior: "allow", updatedInput: reqInput };
    return request(toolName, reqInput, signal, {
      ...(title && { title }),
      ...(decisionReason && { reason: decisionReason }),
      ...(blockedPath && { blockedPath }),
    });
  }

  async function askHook(hookInput, _toolUseId, { signal }) {
    const picked = await request("AskUserQuestion", hookInput.tool_input ?? {}, signal);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        ...(picked.behavior === "allow"
          ? { permissionDecision: "allow", updatedInput: picked.updatedInput }
          : { permissionDecision: "deny", permissionDecisionReason: picked.message }),
      },
    };
  }

  async function start() {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    handedOff = false;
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
        env: claudeEnv(config),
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

  return {
    start,
    send(text) {
      inbox.push({
        type: "user",
        session_id: state.nativeSessionId ?? "",
        parent_tool_use_id: null,
        message: { role: "user", content: text },
      });
      inboxWaiter?.();
    },
    async interrupt() {
      await q?.interrupt();
    },
    answer(cmd) {
      const req = pending.get(cmd.requestId);
      if (!req) return false;
      pending.delete(cmd.requestId);
      req.resolve(decision(req, cmd));
      emit("answered", { requestId: cmd.requestId, behavior: cmd.behavior ?? "allow" });
      return true;
    },
    async setOption(option, value) {
      if (option === "mode" && MODES.includes(value)) await q?.setPermissionMode(value);
      else
        emit("error", {
          message: `Claude Code's only option is mode (${MODES.join(", ")}); ${option} ${value} isn't one.`,
        });
    },
    async stop() {
      stopped = true;
      for (const [id, req] of pending) {
        pending.delete(id);
        req.resolve({ behavior: "deny", message: "Session stopped." });
      }
      q?.close();
    },
    async handoff() {
      handedOff = true;
      q?.close();
      return `cd '${config.cwd}' && claude --resume '${String(state.nativeSessionId).replaceAll("'", "")}'`;
    },
    close() {
      stopped = true;
      q?.close();
    },
  };
}
