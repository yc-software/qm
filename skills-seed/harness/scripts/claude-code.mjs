import { randomUUID } from "node:crypto";

const MODES = ["default", "acceptEdits", "plan"];

export function driverConfig(flags, paths) {
  const { MODEL_GATEWAY_URL } = process.env;
  if (!flags["model-token"] || !flags.model || !flags["small-model"])
    throw new Error("init needs --model-token, --model and --small-model for Claude Code");
  if (!MODEL_GATEWAY_URL) throw new Error("init needs MODEL_GATEWAY_URL: Claude Code runs on the company's models");
  return {
    config: { model: flags.model, smallModel: flags["small-model"], modelBaseUrl: MODEL_GATEWAY_URL },
    files: { [paths.modelToken]: flags["model-token"] },
  };
}

function claudeEnv(config) {
  const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...inherited } = process.env;
  return {
    ...inherited,
    ANTHROPIC_BASE_URL: config.modelBaseUrl,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: config.smallModel,
    ANTHROPIC_SMALL_FAST_MODEL: config.smallModel,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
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

  function canUseTool(toolName, toolInput, { signal, decisionReason, title, blockedPath }) {
    const requestId = randomUUID();
    const isQuestion = toolName === "AskUserQuestion";
    emit(isQuestion ? "question" : "permission_request", {
      requestId,
      tool: toolName,
      ...(isQuestion
        ? { questions: toolInput.questions }
        : {
            input: toolInput,
            ...(title && { title }),
            ...(decisionReason && { reason: decisionReason }),
            ...(blockedPath && { blockedPath }),
          }),
    });
    return new Promise((resolveDecision) => {
      pending.set(requestId, { toolName, toolInput, resolve: resolveDecision });
      signal.addEventListener("abort", () => {
        if (!pending.delete(requestId)) return;
        emit("request_cancelled", { requestId });
        resolveDecision({ behavior: "deny", message: "Cancelled." });
      });
    });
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
        canUseTool,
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
          saveState();
          emit("started", { harness: "claude-code", sessionId: m.session_id, model: m.model, cwd: m.cwd, resumed });
        } else if (m.type === "assistant") {
          for (const block of m.message.content ?? []) {
            if (block.type === "text" && block.text.trim()) emit("progress", { text: block.text });
            if (block.type === "tool_use") emit("progress", { tool: block.name, input: block.input });
          }
          progressAt = Date.now();
        } else if (m.type === "result") {
          emit("turn_done", {
            subtype: m.subtype,
            result: m.result ?? "",
            turns: m.num_turns,
            costUsd: m.total_cost_usd,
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
      return `cd '${config.cwd}' && claude --resume ${state.nativeSessionId}`;
    },
    close() {
      stopped = true;
      q?.close();
    },
  };
}
