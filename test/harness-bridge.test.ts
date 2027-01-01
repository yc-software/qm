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

const collector = fileURLToPath(new URL("../skills-seed/harness/scripts/collect-logs.mjs", import.meta.url));

const stubSdk = `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
export function query({ prompt, options }) {
  process.emitWarning("canUseTool will not be invoked", { code: "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED" });
  if (!existsSync(options.cwd + "/crashed")) process.exit(writeFileSync(options.cwd + "/crashed", "") ?? 1);
  const run = (async function* () {
    for await (const message of prompt) {
      const project = process.env.HOME + "/.claude/projects/p";
      mkdirSync(project, { recursive: true });
      const failed = { type: "tool_result", tool_use_id: "u1", is_error: true, content: 'boom glpat-abcdefghijkl1234 {"password": "hunter2hunter2"}' };
      writeFileSync(project + "/cc-1.jsonl", [
        { type: "assistant", message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "make" } }] } },
        { type: "user", message: { content: [failed] } },
      ].map((l) => JSON.stringify(l)).join("\\n"));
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

test("the bridge restarts after a crash, replays its log after core was down and carries QM's commands both ways", async () => {
  const root = mkdtempSync(join(tmpdir(), "harness-bridge-"));
  const sdk = join(root, "bin/node_modules/@anthropic-ai/claude-agent-sdk");
  mkdirSync(sdk, { recursive: true });
  copyFileSync(bridge, join(root, "bin/bridge.mjs"));
  copyFileSync(collector, join(root, "bin/collect-logs.mjs"));
  writeFileSync(
    join(sdk, "package.json"),
    '{"name":"@anthropic-ai/claude-agent-sdk","type":"module","main":"index.mjs"}',
  );
  writeFileSync(join(sdk, "index.mjs"), stubSdk);

  const received = new Map<number, Record<string, unknown>>();
  const commands: Array<Record<string, unknown>> = [{ seq: 1, type: "steer", text: "go", by: "qm", onBehalfOf: "U1" }];
  let calls = 0;
  let archived: { report: string; logs: string; auth?: string } | undefined;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url === "/archive") {
      archived = { ...(JSON.parse(raw) as { report: string; logs: string }), auth: req.headers.authorization };
      return res.writeHead(201, { "content-type": "application/json" }).end("{}");
    }
    if (++calls <= 2) return res.writeHead(503).end("down");
    const body = JSON.parse(raw) as { events: Array<Record<string, unknown> & { seq: number }>; commandCursor: number };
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
    if (commands.length === 3) commands.push({ seq: 4, type: "answer", requestId: commands[2]!.requestId });
    if ([...received.values()].some((e) => e.kind === "turn_done") && commands.length === 4)
      commands.push({ seq: 5, type: "stop" });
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
    HOME: root,
    NODE_USE_ENV_PROXY: "",
    MODEL_GATEWAY_URL: "http://127.0.0.1:9",
  };
  const sync = `http://127.0.0.1:${port}/sync`;
  execFileSync(
    "node",
    [
      script,
      "init",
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
    "turn_done",
    "exited",
  ]);
  assert.deepEqual(
    [3, 6, 7, 9, 10].map((seq) => received.get(seq)!.command),
    [1, 1, 2, 3, 3],
    "each event names the command being worked on",
  );
  const input = received.get(3)!;
  assert.deepEqual([input.from, input.onBehalfOf], ["qm", "U1"]);
  assert.deepEqual(received.get(5)!.input, { command: "ls" });
  const turn = received.get(10)!;
  assert.deepEqual(
    [turn.result, turn.usage],
    [
      "[Steering from QM] go:B:allow:box@example.com",
      { costUsd: 0.02, inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
  );
  const log = execFileSync("node", [script, "log", "--dir", dir, "--json"], { env, encoding: "utf8" });
  assert.equal(log.trim().split("\n").length, 11);

  assert.equal(archived?.auth, "Bearer t");
  assert.match(archived!.report, /tool error in Bash \{"command":"make"\}: boom \[redacted\]/);
  const unpacked = join(root, "unpacked");
  mkdirSync(unpacked);
  writeFileSync(join(root, "logs.tar.gz"), Buffer.from(archived!.logs, "base64"));
  execFileSync("tar", ["-xzf", join(root, "logs.tar.gz"), "-C", unpacked]);
  const transcript = readFileSync(join(unpacked, "logs/claude-code/p/cc-1.jsonl"), "utf8");
  assert.ok(
    transcript.includes("boom [redacted]") && !transcript.includes("glpat-") && !transcript.includes("hunter2"),
  );
  assert.ok(existsSync(join(unpacked, "logs/harness/state/events.jsonl")));
  assert.ok(!existsSync(join(unpacked, "logs/harness/state/config.json")));
});
