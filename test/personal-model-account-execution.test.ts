import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as agentRun from "../src/agent/agent-run.ts";
import * as mockAgent from "./support/mock-agent.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { resolveModel } from "../src/model/pi-models.ts";
import { testConfig } from "./support/test-config.ts";
import { COMPANY_CHATGPT_CREDENTIAL, saveCompanyChatGPTLogin } from "./support/company-chatgpt-login.ts";
import { testCapability } from "./support/session-syscalls.ts";
import { settle } from "./support/settle.ts";
import { withModelRequestContext } from "../src/model/request-context.ts";

const turns: AgentTurnInput[] = [];
let piOptions: Parameters<typeof agentRun.createAgent>[0];
function observedCreateAgent(opts: Parameters<typeof agentRun.createAgent>[0]) {
  piOptions = opts;
  return observedAgent();
}
function observedAgent() {
  const agent = mockAgent.createMockAgent();
  const runTurn = agent.runTurn;
  agent.runTurn = async (turn) => {
    turns.push(turn);
    return runTurn(turn);
  };
  return agent;
}

mock.module("../src/agent/agent-run.ts", {
  namedExports: { ...agentRun, createAgent: observedCreateAgent },
});
const { buildApp } = await import("../src/wiring.ts");

for (const provider of ["anthropic", "openai"] as const) {
  test(`queued personal ${provider} turns use only that provider's credentials after switching to company`, async () => {
    turns.length = 0;
    const built = buildApp(testConfig({ anthropicApiKey: "company-anthropic", openaiApiKey: "company-openai" }));
    await built.userModelCredentials.setApiKey("U1", "anthropic", "personal-anthropic");
    await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
    await built.config.setPersonalModelAuth("U1", true, provider);
    const submitted = await built.app.turn({
      surface: "slack",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `execute-personal-${provider}` },
      text: "hello",
      origin: { kind: "human" },
      async: true,
    });
    await built.config.setPersonalModelAuth("U1", false);
    built.runtime.start();
    try {
      const finished = await built.runs.waitFor(submitted.runId!, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      assert.equal(turns.length, 1);
      assert.deepEqual(turns[0]!.providerKeys, { [provider]: `personal-${provider}` });
      assert.equal(resolveModel(turns[0]!.runtime!.modelId!)?.provider, provider);
    } finally {
      await built.runtime.stop();
    }
  });
}

test("disconnecting a queued personal account fails without invoking any main agent or another connected provider", async () => {
  turns.length = 0;
  const built = buildApp(testConfig({ anthropicApiKey: "company-anthropic", openaiApiKey: "company-openai" }));
  await built.userModelCredentials.setApiKey("U1", "anthropic", "personal-anthropic");
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true, "openai");
  const submitted = await built.app.turn({
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "execute-disconnected-personal" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
  });
  await built.userModelCredentials.delete("U1", "openai");
  await built.config.setPersonalModelAuth("U1", false);
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "failed");
    assert.match(JSON.stringify(finished), /personal AI account is unavailable/);
    assert.equal(turns.length, 0);
  } finally {
    await built.runtime.stop();
  }
});

for (const account of ["personal", "openai", "anthropic"] as const) {
  test(`web ${account} account honors the chosen model, effort and fast mode`, async () => {
    turns.length = 0;
    const provider = account === "anthropic" ? "anthropic" : "openai";
    const model = provider === "anthropic" ? "claude-sonnet-5" : "gpt-5.6-terra";
    const built = buildApp(testConfig({ openaiApiKey: "company-openai" }));
    await built.userModelCredentials.setApiKey("U1", provider, `personal-${provider}`);
    await built.config.setPersonalModelAuth("U1", true, account === "personal" ? undefined : account);
    const submitted = await built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `web:U1:picker-${account}` },
      text: "hello",
      origin: { kind: "human" },
      async: true,
      model,
      thinkingLevel: "high",
      fastMode: true,
    });
    assert.ok(submitted.runId, JSON.stringify(submitted));
    const queued = await built.runs.get(submitted.runId!);
    assert.equal(queued?.request.model, model);
    built.runtime.start();
    try {
      const finished = await built.runs.waitFor(submitted.runId!, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      assert.equal(turns.length, 1);
      assert.deepEqual(turns[0]!.providerKeys, { [provider]: `personal-${provider}` });
      assert.deepEqual(turns[0]!.runtime, {
        modelId: model,
        effortLevel: "high",
        fastMode: true,
      });
    } finally {
      await built.runtime.stop();
    }
  });
}

test("personal web selections reject wrong providers, policy exclusions and disconnected keys", async (t) => {
  const built = buildApp(testConfig({ openaiApiKey: "company-openai", anthropicApiKey: "company-anthropic" }));
  t.after(() => built.runtime.stop());
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true, "openai");
  const submit = (model: string) =>
    built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `web:U1:invalid-${crypto.randomUUID()}` },
      text: "hello",
      origin: { kind: "human" },
      async: true,
      model,
    });
  for (const model of ["claude-sonnet-5", "unknown"])
    assert.deepEqual(await submit(model), {
      status: "refused",
      reason: "Your connected AI account cannot serve this model.",
    });
  await built.config.setWebuiModels("org:default-org", ["gpt-5.6-sol"]);
  assert.equal((await submit("gpt-5.6-terra")).status, "refused");
  await built.userModelCredentials.delete("U1", "openai");
  assert.equal((await submit("gpt-5.6-sol")).status, "refused");
});

test("a queued web selection cannot fall back to another personal provider after disconnect", async () => {
  turns.length = 0;
  const built = buildApp(testConfig());
  await built.userModelCredentials.setApiKey("U1", "anthropic", "personal-anthropic");
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true);
  const submitted = await built.app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:disconnect-after-pick" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
    model: "gpt-5.6-terra",
  });
  assert.ok(submitted.runId, JSON.stringify(submitted));
  await built.userModelCredentials.delete("U1", "openai");
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "failed");
    assert.match(JSON.stringify(finished), /cannot serve this model/);
    assert.equal(turns.length, 0);
  } finally {
    await built.runtime.stop();
  }
});

test("web subscription selections use the namespaced model and personal OAuth on Pi", async () => {
  turns.length = 0;
  const built = buildApp(testConfig());
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true, "openai");
  const submitted = await built.app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:oauth-picker" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
    model: "codex/gpt-5.6-terra",
    thinkingLevel: "high",
    fastMode: false,
  });
  assert.ok(submitted.runId, JSON.stringify(submitted));
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "done", JSON.stringify(finished.result));
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]!.providerKeys, { "openai-codex": "personal-oauth" });
    assert.deepEqual(turns[0]!.runtime, {
      modelId: "codex/gpt-5.6-terra",
      effortLevel: "high",
      fastMode: false,
    });
  } finally {
    await built.runtime.stop();
  }
});

test("a company ChatGPT login feeds pi's subscription provider while personal ChatGPT OAuth turns use their own token", async () => {
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
  const companyToken = `e30.${claims.toString("base64url")}.sig`;
  turns.length = 0;
  const built = buildApp(testConfig({ codexAuthCredential: COMPANY_CHATGPT_CREDENTIAL }));
  await saveCompanyChatGPTLogin(built.keychain, {
    auth_mode: "chatgpt",
    tokens: { access_token: companyToken, refresh_token: "r" },
  });
  assert.equal((await piOptions!.routes!.route("gpt-5.6-sol")).keys["openai-codex"], companyToken);
  assert.equal(piOptions?.routes?.servedId("gpt-5.6-sol"), "codex/gpt-5.6-sol");
  assert.equal(piOptions?.routes?.servedId("gpt-6-astra-ultrafast"), "gpt-6-astra-ultrafast");
  assert.equal(piOptions?.routes?.servedId("claude-opus-5"), "claude-opus-5");
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true, "openai");
  const submitted = await built.app.turn({
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "legacy-bare-pin" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
  });
  assert.ok(submitted.runId, JSON.stringify(submitted));
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "done", JSON.stringify(finished.result));
    assert.deepEqual(turns[0]!.providerKeys, { "openai-codex": "personal-oauth" });
    assert.equal(turns[0]!.runtime!.modelId, "codex/gpt-6.1-sol");
  } finally {
    await built.runtime.stop();
  }
});

test("a person's own fires, wakes and their subagents run on that person's account; housekeeping and shared work stay on company", async () => {
  turns.length = 0;
  const built = buildApp(testConfig({ openaiApiKey: "company-openai", backgroundWorkEnabled: true }));
  await built.app.upsertChannels([{ channelId: "C1", name: "team" }], [{ channelId: "C1", principalId: "U1" }]);
  const personal = { "openai-codex": "personal-oauth" };
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true, "openai");
  built.runtime.start();
  try {
    const fire = { kind: "automation", fire: true } as const;
    const run = async (
      surface: string,
      conversation: { kind: "dm" | "channel"; threadRef: string; channelRef?: string },
      origin: object,
    ) => {
      const { runId } = await built.app.turn({
        surface,
        actor: { externalId: "U1" },
        conversation,
        text: "can you handle the event?",
        origin,
        async: true,
      } as Parameters<typeof built.app.turn>[0]);
      return runId!;
    };
    const own = await Promise.all([
      run("cron", { kind: "dm", threadRef: "cron:U1:own" }, fire),
      run("webhook", { kind: "dm", threadRef: "webhook:U1:own" }, fire),
      run("loop", { kind: "dm", threadRef: "loop:U1:own" }, fire),
      run("slack", { kind: "dm", threadRef: "slack:U1:wake" }, { kind: "ambient" }),
      run("slack", { kind: "channel", channelRef: "C1", threadRef: "slack:C1:live" }, { kind: "ambient", live: true }),
    ]);
    const shared = [
      await run("cron", { kind: "channel", channelRef: "C1", threadRef: "cron:C1:team" }, fire),
      await run("slack", { kind: "channel", channelRef: "C1", threadRef: "slack:C1:history" }, { kind: "ambient" }),
    ];
    await built.todos!.get("U1");
    const housekeeping = (await built.crons.list()).find((cron) => cron.owner === "U1")!;
    await settle(async () => (await built.crons.listFires(housekeeping.id)).runs.at(-1)?.status === "ok");
    const [parent] = await built.runs.list({ threadRef: "slack:C1:live", limit: 1 });
    await built.runs.waitFor(parent!.id, 5_000);
    const session = (await built.sessions.getByThread("slack:C1:live"))!;
    const binding = { session, scopeId: session.scopeId, request: { ...parent!.request, runId: parent!.id } };
    const opened = await withModelRequestContext({ actorId: "U1", personalKeys: personal }, () =>
      built.sessionSyscalls
        .forTurn({ ...binding, capability: testCapability(binding) })
        .open({ task: "check the numbers", model: "codex/gpt-5.6-terra" }),
    );
    assert.ok(opened.ok, JSON.stringify(opened));
    const child = (await built.sessions.get(opened.sessionId))!;
    await settle(async () => (await built.runs.list({ threadRef: child.threadRef }))[0]?.status === "done");
    const [subagent] = await built.runs.list({ threadRef: child.threadRef });
    const firedRun = (await built.crons.listFires(housekeeping.id)).runs.at(-1)!;
    const account = async (runId: string) => {
      const finished = await built.runs.waitFor(runId, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      const turn = turns.find((t) => t.session.threadRef === finished.sessionId);
      assert.ok(turn, finished.sessionId);
      return { recorded: finished.request.modelAccount, keys: turn.providerKeys };
    };
    const housekeepingRun = (await built.runs.list({ threadRef: firedRun.threadRef, limit: 1 }))[0]!;
    assert.deepEqual(await Promise.all([...own, subagent!.id, ...shared, housekeepingRun.id].map(account)), [
      ...[...own, subagent].map(() => ({ recorded: "openai", keys: personal })),
      ...[...shared, housekeepingRun].map(() => ({ recorded: "company", keys: undefined })),
    ]);
    assert.equal(turns.find((t) => t.session.threadRef === child.threadRef)?.runtime?.modelId, "codex/gpt-5.6-terra");
  } finally {
    await built.runtime.stop();
  }
});
