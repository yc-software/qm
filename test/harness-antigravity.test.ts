import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const bridge = fileURLToPath(new URL("../skills-seed/harness/scripts/bridge.mjs", import.meta.url));
const antigravity = fileURLToPath(new URL("../skills-seed/harness/scripts/antigravity.mjs", import.meta.url));
const fakeAgy = fileURLToPath(new URL("./support/fake-agy.mjs", import.meta.url));

type Event = Record<string, unknown> & { seq: number; kind: string };

async function rig(settings: Record<string, unknown> | null = { useG1Credits: false, colorScheme: "dark" }) {
  const root = mkdtempSync(join(tmpdir(), "harness-antigravity-"));
  const home = join(root, "home");
  const agyState = join(home, ".fake-agy");
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(agyState);
  writeFileSync(join(agyState, "signed-in"), "");
  const settingsPath = join(home, ".gemini", "antigravity-cli", "settings.json");
  if (settings) writeFileSync(settingsPath, JSON.stringify(settings));
  const received = new Map<number, Event>();
  const commands: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { events: Event[]; commandCursor: number; wait: boolean };
    for (const e of body.events) received.set(e.seq, e);
    const fresh = () => commands.filter((c) => (c.seq as number) > body.commandCursor);
    for (let i = 0; body.wait && i < 20 && !fresh().length; i++) await new Promise((r) => setTimeout(r, 25));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ackedSeq: Math.max(0, ...received.keys()), commands: fresh() }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const env = {
    ...process.env,
    HOME: home,
    NODE_USE_ENV_PROXY: "",
    GEMINI_API_KEY: "personal-api-key",
    GOOGLE_CLOUD_PROJECT: "billed-project",
    MODEL_GATEWAY_TOKEN: "company-models",
    AGENT_API_TOKEN: "qm-conversation",
    VAULT_TOKEN_SLACK_COM: "connector",
    DATABASE_URL: "postgres://user:secret@db/qm",
  };
  const dir = join(root, "state");
  const init = (...extra: string[]) =>
    execFileSync(
      "node",
      [bridge, "init", "--harness", "antigravity", "--dir", dir, "--cwd", root, "--agy", fakeAgy, ...extra],
      { env, encoding: "utf8" },
    );
  const sync = `http://127.0.0.1:${port}/sync`;
  const events = () => [...received.values()].sort((a, b) => a.seq - b.seq);
  const find = (kind: string, from = 0) => events().find((e) => e.kind === kind && e.seq > from);
  const until = async (check: () => unknown) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(check(), `timed out; events: ${JSON.stringify(events().map((e) => e.kind))}`);
    return check();
  };
  const send = (command: Record<string, unknown>) => commands.push({ seq: commands.length + 1, by: "U1", ...command });
  const run = (...extra: string[]) => {
    init("--sync-url", sync, "--token", "t", ...extra);
    return promisify(execFile)("node", [bridge, "run", "--dir", dir], { env, timeout: 20_000 });
  };
  const start = (...extra: string[]) => {
    init("--sync-url", sync, "--token", "t", ...extra);
    execFileSync("node", [bridge, "start", "--dir", dir], { env });
  };
  const prompts = () => readFileSync(join(agyState, "prompts.log"), "utf8").trim().split("\n");
  return { root, home, agyState, settingsPath, dir, env, events, find, until, send, run, start, prompts, server };
}

test("Antigravity runs a turn on the person's subscription, with no company or API-key credentials reaching agy", async () => {
  const r = await rig();
  r.start("--model", "Gemini Carbon");
  r.send({ type: "send", text: "hello" });
  const request = (await r.until(() => r.find("permission_request"))) as Event;
  assert.deepEqual(
    (request.options as Array<{ kind: string }>).map((o) => o.kind),
    ["allow_once", "allow_always", "reject_once"],
  );
  r.send({ type: "answer", requestId: request.requestId, behavior: "allow" });
  const done = (await r.until(() => r.find("turn_done"))) as Event;
  r.send({ type: "send", text: "ask" });
  const question = (await r.until(() => r.find("question"))) as Event;
  r.send({ type: "answer", requestId: question.requestId, answers: { color: "blue" } });
  await r.until(() => r.find("turn_done", question.seq));
  r.send({ type: "send", text: "again" });
  const second = (await r.until(() => r.find("permission_request", question.seq))) as Event;
  r.send({ type: "answer", requestId: second.requestId, behavior: "deny" });
  await r.until(() => r.find("turn_done", second.seq));
  r.send({ type: "set_option", option: "model", value: "gemini-neon" });
  await r.until(() => r.find("options"));
  r.send({ type: "set_option", option: "mode", value: "auto" });
  const noAuto = (await r.until(() => r.find("error"))) as Event;
  r.send({ type: "stop" });
  await r.until(() => r.find("exited") && !existsSync(join(r.dir, "supervisor.pid")));
  r.server.close();

  const started = r.find("started")!;
  assert.equal(started.model, "Gemini Carbon");
  assert.equal(started.billing, "Google AI subscription");
  const quota = [
    { group: "Gemini Models", window: "5h", remaining: 0, resetsAt: "2027-01-01T05:00:00Z" },
    { group: "Claude and GPT models", window: "weekly", remaining: 1 },
  ];
  assert.deepEqual(started.quota, quota);
  assert.deepEqual(done.quota, quota);
  assert.equal(started.plan, "Google AI Ultra");
  assert.equal(started.mode, "default");
  assert.match(String(noAuto.message), /approval/);
  const turn = "input progress progress permission_request answered tool_done turn_done";
  assert.equal(
    r
      .events()
      .map((e) => e.kind)
      .join(" "),
    `started ${turn} input question answered progress turn_done ${turn} options error exited`,
  );
  assert.deepEqual(r.find("tool_done")!.diffs, [{ path: "hello.txt", lines: 2, created: true }]);
  assert.equal(r.find("tool_done", second.seq)!.status, "failed");
  assert.deepEqual(done.usage, { used: 1200, size: 1000000 });
  assert.ok(r.events().some((e) => e.text === "color=blue\n\n"));
  assert.equal(r.find("options")!.model, "Gemini Neon");
  assert.deepEqual(r.prompts(), ["hello", "ask", "again"]);
  const agyEnv = JSON.parse(readFileSync(join(r.agyState, "env.json"), "utf8")) as string[];
  for (const name of ["GEMINI_API_KEY", "GOOGLE_CLOUD_PROJECT", "MODEL_GATEWAY_TOKEN", "AGENT_API_TOKEN"])
    assert.ok(!agyEnv.includes(name), name);
  assert.ok(!agyEnv.includes("VAULT_TOKEN_SLACK_COM") && !agyEnv.includes("DATABASE_URL"));
  assert.ok(agyEnv.includes("PATH"));
  assert.deepEqual(JSON.parse(readFileSync(r.settingsPath, "utf8")), { useG1Credits: false, colorScheme: "dark" });
});

test("a crash mid-turn resumes the same session without re-running the prompt, and quota and overage changes stop work", async () => {
  const r = await rig();
  r.start();
  r.send({ type: "set_option", option: "model", value: "Gemini Carbon" });
  await r.until(() => r.find("options"));
  r.send({ type: "send", text: "crash" });
  await r.until(() => r.events().filter((e) => e.kind === "started").length === 2);
  r.send({ type: "send", text: "quota" });
  const quota = (await r.until(() => r.events().find((e) => e.code === -32003))) as Event;
  r.send({ type: "send", text: "credits" });
  const credits = (await r.until(() => r.events().find((e) => e.text === "chose=wait\n\n"))) as Event;
  r.send({ type: "send", text: "wait" });
  await r.until(() => r.prompts().includes("wait"));
  r.send({ type: "interrupt" });
  const cancelled = (await r.until(() => r.events().find((e) => e.stopReason === "cancelled"))) as Event;
  r.send({ type: "send", text: "wait" });
  await r.until(() => r.prompts().filter((p) => p === "wait").length === 2);
  writeFileSync(r.settingsPath, JSON.stringify({ useG1Credits: true }));
  const exited = (await r.until(() => r.find("exited"))) as Event;
  r.server.close();

  const [first, second] = r.events().filter((e) => e.kind === "started");
  assert.equal(second!.sessionId, first!.sessionId);
  assert.equal(second!.model, "Gemini Carbon");
  assert.equal(second!.resumed, true);
  const restart = r.events().find((e) => e.undelivered)!;
  assert.deepEqual(restart.undelivered, ["crash"]);
  assert.ok(restart.seq > first!.seq && restart.seq < second!.seq);
  assert.deepEqual(readFileSync(join(r.agyState, "resumed.log"), "utf8"), "ag-1\n");
  assert.deepEqual(r.prompts(), ["crash", "quota", "credits", "wait", "wait"]);
  assert.ok(r.events().some((e) => e.kind === "error" && e.seq < credits.seq && e.asked));
  assert.ok(!r.events().some((e) => e.kind === "permission_request"));
  assert.equal(quota.code, -32003);
  assert.equal(quota.resetsAt, "2027-01-01T05:00:00Z");
  assert.equal(cancelled.kind, "turn_done");
  assert.equal(exited.reason, "subscription_only");
});

test("an agy that keeps crashing ends the session instead of restarting forever", async () => {
  const r = await rig();
  writeFileSync(join(r.agyState, "always-crash"), "");
  r.start();
  for (let n = 1; n <= 3; n++) {
    await r.until(() => r.events().filter((e) => e.kind === "started").length === n);
    r.send({ type: "send", text: "crash" });
  }
  const exited = (await r.until(() => r.find("exited"))) as Event;
  await r.until(() => !existsSync(join(r.dir, "supervisor.pid")));
  r.server.close();
  assert.equal(exited.reason, "agy_crashed");
});

test("Antigravity fails closed before anything can bill outside the subscription", async () => {
  const cases: Array<
    [string, (r: Awaited<ReturnType<typeof rig>>) => string[] | void, string, (Record<string, unknown> | null)?]
  > = [
    ["overages unset", () => {}, "subscription_only", null],
    ["overages on", () => {}, "subscription_only", { useG1Credits: true }],
    ["API-key provider", () => {}, "subscription_only", { useG1Credits: false, modelProvider: "gemini" }],
    ["signed out", (r) => void execFileSync("rm", [join(r.agyState, "signed-in")]), "auth_required"],
    ["newer protocol", (r) => void writeFileSync(join(r.agyState, "protocol-2"), ""), "protocol_unsupported"],
    ["Team plan", (r) => void writeFileSync(join(r.agyState, "team-plan"), ""), "subscription_unverified"],
    ["no subscription quota", (r) => void writeFileSync(join(r.agyState, "no-quota"), ""), "subscription_unverified"],
    ["unknown session", () => ["--resume", "ag-404"], "session_not_found"],
    ["model not on the plan", () => ["--model", "Gemini Ultra 9"], "option_unavailable"],
  ];
  for (const [name, arrange, reason, settings] of cases) {
    const r = await rig(settings);
    await r.run(...(arrange(r) ?? []));
    r.server.close();
    assert.equal(r.find("exited")?.reason, reason, name);
    assert.equal(existsSync(join(r.agyState, "prompts.log")), false, name);
  }
  const r = await rig(null);
  const doctor = () => {
    try {
      return JSON.parse(
        execFileSync("node", [antigravity, "doctor", "--agy", fakeAgy], { env: r.env, encoding: "utf8" }),
      );
    } catch (error) {
      return JSON.parse((error as { stdout: string }).stdout);
    }
  };
  assert.equal(doctor().ready, false);
  execFileSync("node", [antigravity, "subscription-only"], { env: r.env });
  assert.deepEqual(JSON.parse(readFileSync(r.settingsPath, "utf8")), { useG1Credits: false });
  assert.equal(doctor().ready, true);
  assert.deepEqual(doctor().ignoredEnv, ["GEMINI_API_KEY", "GOOGLE_CLOUD_PROJECT"]);
  r.server.close();
});
