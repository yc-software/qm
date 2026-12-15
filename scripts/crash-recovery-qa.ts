import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, openSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, parseEnv } from "node:util";
import { CoreClient } from "../test/live-slack/core.ts";
import { sandboxProviders } from "../test/live-slack/scenarios-sandbox-providers.ts";
import { waitFor } from "../test/live-slack/scenarios-credential-approval.ts";
import type { Item } from "../src/sessions/items.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string" },
    "core-dir": { type: "string", default: process.cwd() },
    "env-file": { type: "string" },
    bench: { type: "string", default: "8" },
    only: { type: "string" },
  },
});
const providers = args.provider === "all" ? sandboxProviders : (args.provider ?? "").split(",").filter(Boolean);
assert.ok(
  providers.length && providers.every((p) => (sandboxProviders as string[]).includes(p)),
  `--provider must be all or a comma-separated subset of: ${sandboxProviders.join(", ")}`,
);
assert.ok(process.env.DATABASE_URL, "DATABASE_URL must point at a disposable Postgres database");

const DIRECTIVE = "CRASHQA ";
const PRINCIPAL = process.env.LIVE_E2E_ADMIN_PRINCIPAL || "admin-alice";
const LEASE_TTL_MS = 10_000;
const POLL_MS = 500;
const coreDir = resolve(args["core-dir"]);
const envFile = args["env-file"] ?? join(coreDir, ".env");
const providerEnv = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
const logPath = join(tmpdir(), `crash-recovery-qa-${process.pid}.log`);
const secrets = Object.fromEntries(
  ["CORE_SIGNING_SECRET", "PORTAL_IDENTITY_SECRET", "CAPABILITY_SECRET", "CONNECTOR_SECRET_KEY"].map((name) => [
    name,
    randomBytes(24).toString("hex"),
  ]),
);

type ChatMessage = { role: string; content?: unknown };

function messageText(message: ChatMessage | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

function directive(messages: ChatMessage[]): { tool: string; args: Record<string, unknown> } | null {
  const last = messages.at(-1);
  if (last?.role !== "user") return null;
  const text = messageText(last);
  const at = text.lastIndexOf(DIRECTIVE);
  if (at < 0) return null;
  const line = text.slice(at + DIRECTIVE.length).split("\n")[0]!;
  return JSON.parse(line.slice(0, line.lastIndexOf("}") + 1));
}

function sse(res: ServerResponse, model: string, delta: Record<string, unknown>, finish: string): void {
  const chunk = (d: Record<string, unknown>, f: string | null) =>
    `data: ${JSON.stringify({ id: randomUUID(), object: "chat.completion.chunk", model, choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    chunk({ role: "assistant", ...delta }, null) +
      chunk({}, finish) +
      `data: ${JSON.stringify({ id: randomUUID(), object: "chat.completion.chunk", model, choices: [], usage })}\n\ndata: [DONE]\n\n`,
  );
}

async function scriptedModel(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ object: "list", data: [{ id: "crash-qa", object: "model" }] }));
  }
  if (path.endsWith("/model_group/info")) {
    res.writeHead(200, { "content-type": "application/json" });
    return void res.end(
      JSON.stringify({
        data: [
          {
            model_group: "crash-qa",
            mode: "chat",
            supports_function_calling: true,
            max_input_tokens: 200_000,
            max_output_tokens: 8_000,
            input_cost_per_token: 0,
            output_cost_per_token: 0,
            providers: ["scripted"],
          },
        ],
      }),
    );
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  const step = Array.isArray(body.messages) && Array.isArray(body.tools) ? directive(body.messages) : null;
  if (!step) return sse(res, "crash-qa", { content: "done" }, "stop");
  const call = { index: 0, id: `call_${randomUUID()}`, type: "function" };
  sse(
    res,
    "crash-qa",
    { tool_calls: [{ ...call, function: { name: step.tool, arguments: JSON.stringify(step.args) } }] },
    "tool_calls",
  );
}

const model = createServer((req, res) => {
  scriptedModel(req, res).catch((error) => {
    res.writeHead(500);
    res.end(String(error));
  });
});
await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
const corePort = 18_000 + (process.pid % 1000);
const base = `http://127.0.0.1:${corePort}`;
const logFd = openSync(logPath, "a");
let core: ChildProcess | null = null;

function inheritedEnv(): Record<string, string> {
  const keep = ["PATH", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS"];
  return Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
}

async function startCore(): Promise<void> {
  core = spawn(process.execPath, ["src/index.ts"], {
    cwd: coreDir,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...inheritedEnv(),
      ...providerEnv,
      ...secrets,
      DATABASE_URL: process.env.DATABASE_URL!,
      PORT: String(corePort),
      ORG_ID: "acme",
      CORE_ORG_ID: "acme",
      ADMIN_GRANTS: `${PRINCIPAL}:org_admin`,
      MODEL_GATEWAY_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
      MODEL_GATEWAY_API_KEY: "scripted",
      MODEL_GATEWAY_API_KEY_HEADER: "authorization",
      PI_MODEL: "gateway/crash-qa",
      SLACK_BOT_TOKEN: "",
      SLACK_APP_TOKEN: "",
      LEASE_TTL_MS: String(LEASE_TTL_MS),
    },
  });
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(500)) {
    assert.ok(coreRunning(), `core exited during boot; see ${logPath}`);
    if (
      await fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
  }
  throw new Error(`core did not become healthy; see ${logPath}`);
}

function coreRunning(): boolean {
  return core?.exitCode === null && core.signalCode === null;
}

async function killCore(): Promise<void> {
  if (!coreRunning()) return;
  const dying = core!;
  const gone = new Promise((done) => dying.once("exit", done));
  dying.kill("SIGKILL");
  await gone;
}

const client = new CoreClient(base, secrets.CORE_SIGNING_SECRET!);
const threadRef = `web:${PRINCIPAL}:crash-qa-${randomUUID()}`;
let sessionId = "";

async function items(): Promise<Item[]> {
  if (!sessionId) {
    const { sessions } = await client.listSessions("all");
    sessionId = sessions.find((s) => s.threadRef.includes(threadRef))?.id ?? "";
    if (!sessionId) return [];
  }
  return (await client.getSession(sessionId)).items;
}

function failure(error: unknown): string {
  const cause = error instanceof Error && error.cause ? ` (last error: ${String(error.cause)})` : "";
  return `FAIL ${error instanceof Error ? error.message : String(error)}${cause}`;
}

interface Step {
  asked: Item;
  call: Item;
  runId: string;
  result: () => Promise<Item[]>;
}

async function step(tool: string, toolArgs: Record<string, unknown>): Promise<Step> {
  const before = new Set((await items()).map((i) => i.seq));
  const turn = await client.postTurn({
    surface: "web",
    actor: { externalId: PRINCIPAL },
    conversation: { kind: "dm", threadRef },
    text: `${DIRECTIVE}${JSON.stringify({ tool, args: toolArgs })}`,
    origin: { kind: "human" },
    addressed: true,
    skipMemory: true,
    idempotencyKey: randomUUID(),
  });
  const [asked, call] = await waitFor(
    `${tool} call`,
    async () => {
      const fresh = (await items()).filter((i) => !before.has(i.seq));
      const user = fresh.find((i) => i.kind === "UserMessage");
      const made = fresh.find((i) => i.kind === "ToolCall" && i.tool === tool);
      return user && made ? ([user, made] as const) : undefined;
    },
    120_000,
    POLL_MS,
  );
  const result = async () => (await items()).filter((i) => i.kind === "ToolResult" && i.callId === call.callId);
  return { asked, call, runId: turn.runId ?? call.turnId ?? "", result };
}

async function settled(s: Step, ms = 300_000): Promise<Item> {
  return waitFor("tool result", async () => (await s.result())[0], ms, POLL_MS);
}

async function run(tool: string, toolArgs: Record<string, unknown>): Promise<string> {
  const result = await settled(await step(tool, toolArgs));
  return result.text ?? "";
}

async function crashCase(
  name: string,
  sandboxId: string,
  opts: { sleep: number; timeout?: number; downs: number[]; firstKillAfter: number; exit: string; ends: boolean },
): Promise<void> {
  const tag = `${name}-${randomUUID().slice(0, 8)}`;
  const command = `echo L >> /tmp/crashqa-${tag}; echo out-${tag}; echo err-${tag} >&2; sleep ${opts.sleep}; echo end-${tag}; exit 3`;
  const s = await step("execute", {
    command,
    sandbox_id: sandboxId,
    timeout_seconds: opts.timeout ?? 300,
    purpose: name,
  });
  await waitFor(
    "durable job id",
    async () => (await items()).find((i) => i.seq === s.call.seq && i.body.job),
    60_000,
    POLL_MS,
  );
  await sleep(opts.firstKillAfter * 1000);
  for (const [n, down] of opts.downs.entries()) {
    await killCore();
    await sleep(down * 1000);
    await startCore();
    if (n < opts.downs.length - 1) await sleep(LEASE_TTL_MS + 5_000);
  }
  await settled(s);
  const results = await s.result();
  assert.equal(results.length, 1, `${name}: expected one result, got ${results.length}`);
  const text = results[0]!.text ?? "";
  assert.ok(text.includes(`out-${tag}`), `${name}: stdout missing: ${text}`);
  assert.ok(text.includes(`err-${tag}`), `${name}: stderr missing: ${text}`);
  assert.equal(text.includes(`end-${tag}`), opts.ends, `${name}: unexpected completion state: ${text}`);
  assert.ok(text.includes(opts.exit), `${name}: expected exit ${opts.exit}: ${text}`);
  const launches = await run("execute", {
    command: `wc -l < /tmp/crashqa-${tag}`,
    sandbox_id: sandboxId,
    purpose: "count",
  });
  assert.equal(launches.split("\n")[0]!.trim(), "1", `${name}: expected one launch: ${launches}`);
}

async function stopCase(sandboxId: string): Promise<void> {
  const tag = randomUUID().slice(0, 8);
  const s = await step("execute", {
    command: `echo L >> /tmp/crashqa-stop-${tag}; sleep 97; echo end-${tag}`,
    sandbox_id: sandboxId,
    purpose: "stop",
  });
  await sleep(3_000);
  await client.signalRun(s.runId, { kind: "abort" });
  const result = await settled(s, 60_000);
  assert.ok(!(result.text ?? "").includes(`end-${tag}`), `stop: command finished anyway: ${result.text}`);
  const left = await run("execute", {
    command: `ps -eo args | grep -c '[s]leep 97'; wc -l < /tmp/crashqa-stop-${tag}`,
    sandbox_id: sandboxId,
    purpose: "check",
  });
  assert.deepEqual(
    left
      .split("\n")
      .slice(0, 2)
      .map((l) => l.trim()),
    ["0", "1"],
    `stop: process survived or relaunched: ${left}`,
  );
}

async function timeoutEdgeCase(sandboxId: string): Promise<void> {
  for (const seconds of ["4.9", "4.95", "5"]) {
    const text = await run("execute", {
      command: `sleep ${seconds}; echo edge`,
      sandbox_id: sandboxId,
      timeout_seconds: 5,
      purpose: "edge",
    });
    const [out, exit] = text.split("\n\n");
    const finished = out === "edge" && exit === "[exit 0]";
    const timedOut = exit === "[exit 124 timed-out]" || out === "[exit 124 timed-out]";
    assert.ok(finished || timedOut, `timeout-edge sleep ${seconds}: inconsistent result: ${text}`);
  }
}

async function bench(sandboxId: string, n: number): Promise<number[]> {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = await step("execute", { command: `echo bench-${i}`, sandbox_id: sandboxId, purpose: "bench" });
    const result = await settled(s, 60_000);
    assert.ok(result.text?.startsWith(`bench-${i}\n\n[exit 0]`), `bench: unexpected result: ${result.text}`);
    ms.push(result.createdAt - s.asked.createdAt);
  }
  return ms.sort((a, b) => a - b);
}

const cases: Record<string, (id: string) => Promise<void>> = {
  "kill-during": (id) =>
    crashCase("kill-during", id, { sleep: 25, downs: [3], firstKillAfter: 3, exit: "[exit 3]", ends: true }),
  "done-while-down": (id) =>
    crashCase("done-while-down", id, { sleep: 5, downs: [20], firstKillAfter: 1, exit: "[exit 3]", ends: true }),
  "double-crash": (id) =>
    crashCase("double-crash", id, { sleep: 60, downs: [3, 3], firstKillAfter: 3, exit: "[exit 3]", ends: true }),
  "timeout-while-down": (id) =>
    crashCase("timeout-while-down", id, {
      sleep: 90,
      timeout: 10,
      downs: [25],
      firstKillAfter: 2,
      exit: "[exit 124 timed-out]",
      ends: false,
    }),
  stop: stopCase,
  "timeout-edge": timeoutEdgeCase,
};
const selected = args.only === undefined ? Object.keys(cases) : args.only.split(",").filter(Boolean);
assert.ok(
  selected.every((name) => Object.hasOwn(cases, name)),
  `--only takes a comma-separated subset of: ${Object.keys(cases).join(", ")}`,
);
const report: Record<string, Record<string, string>> = {};
let failed = false;

await startCore();
try {
  for (const provider of providers) {
    report[provider] = {};
    let sandboxId = "";
    try {
      const created = await run("sandbox", {
        action: "create",
        backend: provider,
        name: `crash-qa-${provider}`,
        purpose: "target",
      });
      sandboxId = JSON.parse(created.slice(created.indexOf("{"))).id;
      assert.ok(sandboxId, `could not create ${provider} target: ${created}`);
      for (const name of selected) {
        const started = Date.now();
        try {
          await cases[name]!(sandboxId);
          report[provider][name] = `pass ${Math.round((Date.now() - started) / 1000)}s`;
        } catch (error) {
          failed = true;
          report[provider][name] = failure(error);
          if (!coreRunning()) await startCore();
        }
      }
      const n = Number(args.bench);
      if (n > 0) {
        const ms = await bench(sandboxId, n);
        report[provider].bench =
          `short echo message-to-result median ${ms[Math.floor(ms.length / 2)]}ms p90 ${ms[Math.floor(ms.length * 0.9)]}ms (n=${n})`;
      }
    } catch (error) {
      failed = true;
      report[provider].setup = failure(error);
    } finally {
      if (sandboxId)
        await run("sandbox", { action: "retire", sandbox_id: sandboxId, purpose: "cleanup" })
          .then((text) => assert.ok(text.includes(`"retired":"${sandboxId}"`), text))
          .catch((error) => {
            failed = true;
            report[provider]!.cleanup = `retire ${sandboxId} ${failure(error)}`;
          });
    }
  }
} finally {
  await killCore();
  model.close();
}
console.log(JSON.stringify({ core: coreDir, log: logPath, report }, null, 2));
process.exit(failed ? 1 : 0);
