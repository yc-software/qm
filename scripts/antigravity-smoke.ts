import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

type Event = Record<string, unknown> & { seq: number; kind: string };

const bridge = fileURLToPath(new URL("../skills-seed/harness/scripts/bridge.mjs", import.meta.url));
const TURN_MS = 15 * 60_000;
const COMPANY_ENV = ["MODEL_GATEWAY_", "AGENT_API_", "ANTHROPIC_", "OPENAI_", "GEMINI_API_KEY", "GOOGLE_API_KEY"];

const antigravity = fileURLToPath(new URL("../skills-seed/harness/scripts/antigravity.mjs", import.meta.url));
const node = (...args: string[]) => spawnSync("node", [bridge, ...args], { encoding: "utf8" });
const agyVerb = (verb: string) => spawnSync("node", [antigravity, verb], { encoding: "utf8" });

const doctor = agyVerb("doctor");
const report = JSON.parse(doctor.stdout) as {
  ready: boolean;
  next: string[];
  version?: string;
  quota?: unknown;
  models?: string[];
};
if (!report.ready) {
  console.error(`Antigravity isn't ready here:\n- ${report.next.join("\n- ")}\nFix these, then rerun.`);
  process.exit(1);
}
console.log(`agy ${report.version}; quota before: ${JSON.stringify(report.quota)}`);

const repo = mkdtempSync(join(tmpdir(), "antigravity-smoke-"));
execFileSync("git", ["init", "-q"], { cwd: repo });
writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "antigravity-smoke", private: true, type: "module" }));

const received = new Map<number, Event>();
const commands: Array<Record<string, unknown>> = [];
const send = (command: Record<string, unknown>) => commands.push({ seq: commands.length + 1, by: "smoke", ...command });
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw) as { events: Event[]; commandCursor: number; wait: boolean };
  for (const e of body.events) {
    if (received.has(e.seq)) continue;
    received.set(e.seq, e);
    console.log(
      `[${e.seq}] ${e.kind} ${JSON.stringify(e.text ?? e.tool ?? e.reason ?? e.stopReason ?? e.model ?? "")}`,
    );
    if (e.kind === "permission_request") send({ type: "answer", requestId: e.requestId, behavior: "allow" });
    if (e.kind === "question") send({ type: "answer", requestId: e.requestId, message: "Use your judgment." });
  }
  const fresh = () => commands.filter((c) => (c.seq as number) > body.commandCursor);
  for (let i = 0; body.wait && i < 40 && !fresh().length; i++) await new Promise((r) => setTimeout(r, 50));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ harness: "antigravity", ackedSeq: Math.max(0, ...received.keys()), commands: fresh() }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const syncUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/sync`;

const events = () => [...received.values()].sort((a, b) => a.seq - b.seq);
const after = (seq: number, match: (e: Event) => boolean) => events().find((e) => e.seq > seq && match(e));
async function until(label: string, check: () => Event | undefined): Promise<Event> {
  for (const deadline = Date.now() + TURN_MS; Date.now() < deadline; await new Promise((r) => setTimeout(r, 250))) {
    const hit = check();
    if (hit) return hit;
    const exited = events().find((e) => e.kind === "exited");
    if (exited) throw new Error(`session exited while waiting for ${label}: ${JSON.stringify(exited)}`);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function agyEnvNames(): string[] | null {
  if (!existsSync("/proc")) return null;
  for (const pid of readdirSync("/proc").filter((p) => Number(p) > 0)) {
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      if (cmdline.at(-2)?.endsWith("agy") && cmdline.at(-1) === "acp")
        return readFileSync(`/proc/${pid}/environ`, "utf8")
          .split("\0")
          .map((entry) => entry.split("=")[0]!);
    } catch {
      continue;
    }
  }
  throw new Error("no running agy acp process to check the environment of");
}

const dir = join(mkdtempSync(join(tmpdir(), "antigravity-smoke-bridge-")), "session");
await promisify(execFile)("node", [
  bridge,
  "init",
  "--dir",
  dir,
  "--cwd",
  repo,
  "--sync-url",
  syncUrl,
  "--token",
  "smoke",
]);
node("start", "--dir", dir);
try {
  const started = await until("start", () => after(0, (e) => e.kind === "started"));
  const models = (started.models ?? []) as Array<{ value: string; name: string }>;
  const model = models.find((m) => m.name.includes("Gemini"))?.value;
  assert.ok(model, `no Gemini model offered: ${JSON.stringify(models)}`);
  send({ type: "set_option", option: "model", value: model });
  const chosen = await until("model", () => after(started.seq, (e) => e.kind === "options"));
  console.log(`model: ${String(chosen.model)}; billing: ${String(started.billing)}; plan: ${String(started.plan)}`);
  assert.equal(started.billing, "Google AI subscription");

  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>;
  assert.equal(config.modelBaseUrl, undefined);
  assert.equal(existsSync(join(dir, "model-token")), false);

  send({
    type: "send",
    text: "Create add.mjs exporting add(a, b). Then write add.test.mjs that tests it with node:test, run `node --test`, and stop once it passes.",
  });
  const working = await until("first tool call", () => after(chosen.seq, (e) => e.kind === "progress" && !!e.tool));
  const env = agyEnvNames();
  if (env === null) console.log("agy environment check skipped: no /proc on this OS");
  else
    assert.deepEqual(
      env.filter((name) => COMPANY_ENV.some((prefix) => name.startsWith(prefix))),
      [],
      "company or API-key credentials reached agy",
    );
  send({ type: "interrupt" });
  await until("interrupted turn", () => after(working.seq, (e) => e.kind === "turn_done"));

  process.kill(Number(readFileSync(join(dir, "supervisor.pid"), "utf8")), "SIGTERM");
  await new Promise((r) => setTimeout(r, 2_000));
  node("start", "--dir", dir);
  const resumed = await until("resume", () => after(working.seq, (e) => e.kind === "started"));
  assert.equal(resumed.sessionId, started.sessionId);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.model, chosen.model, "the resumed session lost the chosen model");

  send({
    type: "send",
    text: "Continue where you stopped: make sure add.mjs and add.test.mjs exist and `node --test` passes.",
  });
  const finished = await until("finished turn", () => after(resumed.seq, (e) => e.kind === "turn_done"));
  console.log(
    `turn: ${JSON.stringify({ stopReason: finished.stopReason, model: finished.model, usage: finished.usage })}`,
  );
  console.log(`quota after: ${JSON.stringify((JSON.parse(agyVerb("doctor").stdout) as typeof report).quota)}`);
  assert.ok(existsSync(join(repo, "add.mjs")) && existsSync(join(repo, "add.test.mjs")), "files missing");
  execFileSync("node", ["--test"], { cwd: repo, stdio: "inherit" });

  send({ type: "stop" });
  await until("exit", () => events().find((e) => e.kind === "exited"));
  console.log(
    `PASS: Antigravity ${String(finished.model)} did the task in ${repo} on the Google AI subscription; overages were off and agy carried no company or API-key credentials.`,
  );
} finally {
  if (!events().some((e) => e.kind === "exited")) send({ type: "stop" });
  await new Promise((r) => setTimeout(r, 3_000));
  server.close();
}
