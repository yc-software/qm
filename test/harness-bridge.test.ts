import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const scripts = fileURLToPath(new URL("../skills-seed/harness/scripts/", import.meta.url));

const stubSdk = `import { existsSync, writeFileSync } from "node:fs";
export function query({ prompt, options }) {
  if (!existsSync(options.cwd + "/crashed")) process.exit(writeFileSync(options.cwd + "/crashed", "") ?? 1);
  const run = (async function* () {
    for await (const message of prompt) {
      yield { type: "system", subtype: "init", session_id: "cc-1", model: "m", cwd: options.cwd };
      const decision = await options.canUseTool("Bash", { command: "npm test" }, { signal: new AbortController().signal });
      yield { type: "result", subtype: "success", result: message.message.content + ":" + decision.behavior, num_turns: 1 };
    }
  })();
  return Object.assign(run, { close() {} });
}`;

test("the bridge restarts after a crash, replays its log after core was down and carries commands both ways", async () => {
  const root = mkdtempSync(join(tmpdir(), "harness-bridge-"));
  const sdk = join(root, "bin/node_modules/@anthropic-ai/claude-agent-sdk");
  mkdirSync(sdk, { recursive: true });
  for (const file of ["bridge.mjs", "claude-code.mjs"]) copyFileSync(join(scripts, file), join(root, "bin", file));
  writeFileSync(
    join(sdk, "package.json"),
    '{"name":"@anthropic-ai/claude-agent-sdk","type":"module","main":"index.mjs"}',
  );
  writeFileSync(join(sdk, "index.mjs"), stubSdk);

  const received = new Map<number, Record<string, unknown>>();
  const commands: Array<Record<string, unknown>> = [
    { seq: 1, type: "set_option", option: "mode", value: "bypassPermissions" },
    { seq: 2, type: "send", text: "go" },
  ];
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (++calls > 1 && calls <= 3) return res.writeHead(503).end("down");
    const body = JSON.parse(raw) as { events: Array<Record<string, unknown> & { seq: number }>; commandCursor: number };
    for (const e of body.events) received.set(e.seq, e);
    const request = [...received.values()].find((e) => e.kind === "permission_request");
    if (request && !commands.some((c) => c.type === "answer"))
      commands.push({ seq: 3, type: "answer", requestId: request.requestId, behavior: "allow" });
    if ([...received.values()].some((e) => e.kind === "turn_done") && commands.length === 3)
      commands.push({ seq: 4, type: "stop" });
    const ackedSeq = Math.max(0, ...received.keys());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        harness: "claude-code",
        ackedSeq,
        commands: commands.filter((c) => (c.seq as number) > body.commandCursor),
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const dir = join(root, "state");
  const script = join(root, "bin/bridge.mjs");
  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: "",
    MODEL_GATEWAY_URL: "http://127.0.0.1:9",
  };
  const sync = `http://127.0.0.1:${port}/sync`;
  await promisify(execFile)(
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
  execFileSync("node", [script, "start", "--dir", dir], { env });
  const done = () =>
    [...received.values()].some((e) => e.kind === "exited") && !existsSync(join(dir, "supervisor.pid"));
  for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
  server.close();

  assert.ok(done());
  assert.match(readFileSync(join(dir, "bridge.log"), "utf8"), /run exited \(1\); restarting/);
  const kinds = [...received.keys()].sort((a, b) => a - b).map((seq) => received.get(seq)!.kind);
  assert.deepEqual(kinds, ["error", "input", "started", "permission_request", "answered", "turn_done", "exited"]);
  assert.match(String(received.get(1)!.message), /only option is mode/);
  assert.equal(received.get(6)!.result, "go:allow");
  const log = execFileSync("node", [script, "log", "--dir", dir, "--json"], { env, encoding: "utf8" });
  assert.equal(log.trim().split("\n").length, 7);
});
