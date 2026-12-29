import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const bridge = fileURLToPath(new URL("../skills-seed/harness/scripts/bridge.mjs", import.meta.url));

const stubSdk = `import { existsSync, writeFileSync } from "node:fs";
export function query({ prompt, options }) {
  process.emitWarning("canUseTool will not be invoked", { code: "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED" });
  if (!existsSync(options.cwd + "/crashed")) process.exit(writeFileSync(options.cwd + "/crashed", "") ?? 1);
  const run = (async function* () {
    for await (const message of prompt) {
      yield { type: "system", subtype: "init", session_id: "cc-1", model: "m", cwd: options.cwd };
      yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: '{"command":"ls"}' }] } };
      const signal = new AbortController().signal;
      const [ask] = options.hooks.PreToolUse.find((m) => m.matcher === "AskUserQuestion").hooks;
      const asked = await ask({ tool_input: { questions: [{ question: "Which?" }] } }, "t1", { signal });
      const decision = await options.canUseTool("Bash", { command: "npm test" }, { signal });
      const answer = asked.hookSpecificOutput.updatedInput.answers["Which?"];
      const result = [message.message.content, answer, decision.behavior, options.env.GIT_COMMITTER_EMAIL].join(":");
      const modelUsage = { m: { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } };
      yield { type: "result", subtype: "success", result, num_turns: 1, total_cost_usd: 0.02, modelUsage };
    }
  })();
  return Object.assign(run, { close() {} });
}`;

const stubCodex = `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const cwd = process.cwd();
if (!existsSync(cwd + "/crashed")) process.exit(writeFileSync(cwd + "/crashed", "") ?? 1);
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const note = (method, params) => send({ method, params });
let text, answer;
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: "cx-1" } } });
  if (m.method === "turn/start") {
    text = m.params.input[0].text;
    send({ id: m.id, result: { turn: { id: "t1", status: "inProgress" } } });
    note("turn/started", { turn: { id: "t1" } });
    note("item/started", { item: { id: "i1", type: "commandExecution", command: "bash -lc ls", cwd, commandActions: [{ command: "ls" }] } });
    return send({ id: 100, method: "item/tool/requestUserInput", params: { questions: [{ id: "q1", question: "Which?", options: [] }] } });
  }
  if (m.id === 100) {
    answer = m.result.answers.q1.answers[0];
    return send({ id: 101, method: "item/commandExecution/requestApproval", params: { itemId: "i1", command: "npm test" } });
  }
  if (m.id === 101) {
    const decision = m.result.decision === "accept" ? "allow" : "deny";
    note("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 3 } } });
    const result = [text, answer, decision, process.env.GIT_COMMITTER_EMAIL].join(":");
    note("item/completed", { item: { id: "a1", type: "agentMessage", text: result, phase: "final_answer" } });
    return note("turn/completed", { turn: { id: "t1", status: "completed" } });
  }
  if (m.id !== undefined) send({ id: m.id, result: {} });
});
`;

const harnesses = {
  "claude-code": {
    install(bin: string) {
      const sdk = join(bin, "node_modules/@anthropic-ai/claude-agent-sdk");
      mkdirSync(sdk, { recursive: true });
      writeFileSync(
        join(sdk, "package.json"),
        '{"name":"@anthropic-ai/claude-agent-sdk","type":"module","main":"index.mjs"}',
      );
      writeFileSync(join(sdk, "index.mjs"), stubSdk);
    },
    tool: (_cwd: string) => ({ command: "ls" }),
    reply: [],
    usage: { costUsd: 0.02, inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
  },
  codex: {
    install(bin: string) {
      mkdirSync(join(bin, "node_modules/.bin"), { recursive: true });
      writeFileSync(join(bin, "node_modules/.bin/codex"), stubCodex, { mode: 0o755 });
    },
    tool: (cwd: string) => ({ command: "ls", cwd }),
    reply: ["progress"],
    usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 3, cacheWriteTokens: 0 },
  },
};

for (const [harness, kit] of Object.entries(harnesses))
  test(`the ${harness} bridge restarts after a crash, replays its log after core was down and carries QM's commands both ways`, async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-bridge-"));
    kit.install(join(root, "bin"));
    copyFileSync(bridge, join(root, "bin/bridge.mjs"));

    const received = new Map<number, Record<string, unknown>>();
    const commands: Array<Record<string, unknown>> = [
      { seq: 1, type: "steer", text: "go", by: "qm", onBehalfOf: "U1" },
    ];
    let calls = 0;
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (++calls <= 2) return res.writeHead(503).end("down");
      const body = JSON.parse(raw) as {
        events: Array<Record<string, unknown> & { seq: number }>;
        commandCursor: number;
      };
      for (const e of body.events) received.set(e.seq, e);
      for (const e of received.values())
        if (
          ["question", "permission_request"].includes(e.kind as string) &&
          !commands.some((c) => c.requestId === e.requestId)
        )
          commands.push({
            seq: commands.length + 1,
            type: "answer",
            requestId: e.requestId,
            behavior: "allow",
            answers: { "Which?": "B" },
          });
      if ([...received.values()].some((e) => e.kind === "turn_done") && commands.length === 3)
        commands.push({ seq: 4, type: "stop" });
      const ackedSeq = Math.max(0, ...received.keys());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ackedSeq, commands: commands.filter((c) => (c.seq as number) > body.commandCursor) }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const dir = join(root, "state");
    const script = join(root, "bin/bridge.mjs");
    const gitConfig = join(root, "gitconfig");
    writeFileSync(gitConfig, "[user]\n\tname = Box\n\temail = box@example.com\n");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitConfig,
      NODE_USE_ENV_PROXY: "",
      MODEL_GATEWAY_URL: "http://127.0.0.1:9",
    };
    const sync = `http://127.0.0.1:${port}/sync`;
    execFileSync(
      "node",
      [
        script,
        "init",
        "--harness",
        harness,
        "--dir",
        dir,
        "--cwd",
        root,
        "--sync-url",
        sync,
        "--token",
        "t",
        "--model-token",
        "m",
        "--model",
        "m",
        "--small-model",
        "m",
      ],
      { env },
    );
    const { stdout } = await promisify(execFile)("node", [script, "start", "--dir", dir], { env });
    assert.match(stdout, /connected to core/);
    const done = () =>
      [...received.values()].some((e) => e.kind === "exited") && !existsSync(join(dir, "supervisor.pid"));
    for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
    server.close();

    assert.ok(done());
    const bridgeLog = readFileSync(join(dir, "bridge.log"), "utf8");
    assert.match(bridgeLog, /run exited \(1\); restarting/);
    assert.doesNotMatch(bridgeLog, /canUseTool will not be invoked/);
    const kinds = [...received.keys()].sort((a, b) => a - b).map((seq) => received.get(seq)!.kind);
    assert.deepEqual(kinds, [
      "connected",
      "connected",
      "input",
      "started",
      "progress",
      "question",
      "answered",
      "permission_request",
      "answered",
      ...kit.reply,
      "turn_done",
      "exited",
    ]);
    const input = received.get(3)!;
    assert.deepEqual([input.from, input.onBehalfOf], ["qm", "U1"]);
    assert.deepEqual(received.get(5)!.input, kit.tool(root));
    const turn = [...received.values()].find((e) => e.kind === "turn_done")!;
    assert.deepEqual([turn.result, turn.usage], ["[Steering from QM] go:B:allow:box@example.com", kit.usage]);
    const log = execFileSync("node", [script, "log", "--dir", dir, "--json"], { env, encoding: "utf8" });
    assert.equal(log.trim().split("\n").length, kinds.length);
  });
