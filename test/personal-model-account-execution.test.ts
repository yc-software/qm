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

test("a person's subagents, their completion wakes and cron fires run on that person's own account", async () => {
  turns.length = 0;
  const built = buildApp(testConfig({ openaiApiKey: "company-openai" }));
  const personal = { "openai-codex": "personal-oauth" };
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true, "openai");
  built.runtime.start();
  try {
    const threadRef = "web:U1:delegates";
    await built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef },
      text: "check the numbers with a helper",
      origin: { kind: "human" },
    });
    const openFrom = async (thread: string, task: { task: string; model?: string }) => {
      const [parent] = await built.runs.list({ threadRef: thread, limit: 1 });
      const session = (await built.sessions.getByThread(thread))!;
      const binding = { session, scopeId: session.scopeId, request: { ...parent!.request, runId: parent!.id } };
      return built.sessionSyscalls.forTurn({ ...binding, capability: testCapability(binding) }).open(task);
    };
    const opened = await withModelRequestContext({ actorId: "U1", personalKeys: personal }, () =>
      openFrom(threadRef, { task: "check the numbers", model: "codex/gpt-5.6-terra" }),
    );
    assert.ok(opened.ok, JSON.stringify(opened));
    const fires = await Promise.all(
      (["cron", "webhook", "loop", "slack"] as const).map((surface) =>
        built.app.turn({
          surface,
          actor: { externalId: "U1" },
          conversation: { kind: "dm", threadRef: `${surface}:U1:${surface === "cron" ? "own" : "company"}` },
          text: "handle the event",
          origin: { kind: "automation", ...(surface === "slack" ? {} : { fire: true as const }) },
          async: true,
        }),
      ),
    );
    const child = (await built.sessions.get(opened.sessionId))!;
    await settle(async () =>
      (await built.runs.list({ threadRef: child.threadRef })).some((run) => run.status === "done"),
    );
    for (const fire of fires) await settle(async () => (await built.runs.get(fire.runId!))?.status === "done");
    await settle(async () => turns.length >= 7);
    assert.deepEqual(
      turns.map((turn) => turn.providerKeys),
      turns.map((turn) => (turn.session.threadRef.endsWith(":company") ? undefined : personal)),
    );
    assert.ok(turns.some((turn) => turn.runtime?.modelId === "codex/gpt-5.6-terra"));
    const fromHook = await openFrom("webhook:U1:company", { task: "check the event" });
    assert.ok(fromHook.ok, JSON.stringify(fromHook));
    const hookChild = (await built.sessions.get(fromHook.sessionId))!;
    await settle(async () => (await built.runs.list({ threadRef: hookChild.threadRef }))[0]?.status === "done");
    const [hookRun] = await built.runs.list({ threadRef: hookChild.threadRef });
    assert.equal(hookRun!.request.modelAccount, "company");
    assert.equal(turns.at(-1)!.providerKeys, undefined);
  } finally {
    await built.runtime.stop();
  }
});
