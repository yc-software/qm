import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  createAgent,
  oneShot,
  agentConfigOptions,
  seedRawMessagesIntoSession,
  toPiMessage,
} from "../src/agent/agent-run.ts";
import { configRouteOptions, createModelRoutes } from "../src/model/model-route.ts";
import { auxiliaryModelFor, getRequiredModel } from "../src/model/pi-models.ts";
import { modelGatewayRequest } from "../src/model/provider-endpoints.ts";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { storedItem } from "../src/sessions/items.ts";
import type { DetectInput, TurnLlmRequestRecord } from "../src/agent/agent.ts";
import { testConfig } from "./support/test-config.ts";
import { ProviderTurnError } from "../src/core/turn-error.ts";
import { transportFromModel } from "../src/agent/provider-payload.ts";
import { anthropicStream } from "./support/gateway-stream.ts";
import { countTempDirs } from "./support/temp-dirs.ts";

test("toPiMessage gives assistant seeds a usage block so Pi's pre-prompt compaction check can't crash", () => {
  const user = toPiMessage({ role: "user", text: "ship it" }) as Record<string, unknown>;
  assert.equal("usage" in user, false, "user seeds carry no usage (Pi UserMessage has none)");

  const asst = toPiMessage({ role: "assistant", text: "done" }) as {
    stopReason?: string;
    usage?: { totalTokens: number };
  };
  assert.equal(asst.stopReason, "stop");
  assert.ok(asst.usage, "assistant seed has a usage block");
  assert.equal(asst.usage!.totalTokens, 0);
});

test("seedRawMessagesIntoSession pushes the reconstructed tool round (incl. toolResult) onto the live array + persists", () => {
  const liveMessages: unknown[] = [];
  const persisted: unknown[] = [];
  const stubSession = {
    agent: { state: { messages: liveMessages } },
    sessionManager: { appendMessage: (m: unknown) => persisted.push(m) },
  };
  const at = { sessionId: "s", createdAt: 1 };
  const history = [
    storedItem({ kind: "UserMessage", text: "sign up" }, { ...at, seq: 1 }),
    storedItem({ kind: "ToolCall", callId: "c1", tool: "execute", body: { command: "browse" } }, { ...at, seq: 2 }),
    storedItem(
      { kind: "ToolResult", callId: "c1", tool: "execute", text: "user: a / pass: b", isError: false },
      { ...at, seq: 3 },
    ),
    storedItem({ kind: "AgentMessage", text: "done" }, { ...at, seq: 4 }),
  ];
  seedRawMessagesIntoSession(stubSession, reconstructMessagesFromHistory(history));

  assert.deepEqual(
    (liveMessages as Array<{ role: string }>).map((m) => m.role),
    ["user", "assistant", "toolResult", "assistant"],
  );
  assert.deepEqual(persisted, liveMessages);
  const toolResult = liveMessages[2] as { role: string; toolCallId: string; content: Array<{ text: string }> };
  assert.equal(toolResult.toolCallId, "c1");
  assert.match(toolResult.content[0]!.text, /pass: b/);
});

test("agentConfigOptions leaves controlTools off unless a self-API (signing secret + api base) is configured", () => {
  assert.equal(agentConfigOptions(testConfig()).controlTools, false);
  assert.equal(
    agentConfigOptions(testConfig({ signingSecret: "sek" })).controlTools,
    false,
    "secret alone isn't enough",
  );
  assert.equal(
    agentConfigOptions(testConfig({ apiBaseUrl: "https://core.test" })).controlTools,
    false,
    "api base alone isn't enough",
  );
  assert.equal(
    agentConfigOptions(testConfig({ signingSecret: "sek", apiBaseUrl: "https://core.test" })).controlTools,
    true,
  );
});

test("configRouteOptions carries the deployment provider into Pi auxiliary model selection", () => {
  const opts = configRouteOptions(testConfig({ modelProvider: "openai", openaiApiKey: "sk-openai-test" }));
  assert.equal(opts.defaultModelId, "gpt-6.1-sol");
  assert.equal(auxiliaryModelFor(opts.defaultModelId!), "gpt-5.6-luna");
});

test("Pi title generation returns no title without an auxiliary-model credential", async () => {
  const agent = createAgent({
    routes: createModelRoutes({ defaultModelId: "gpt-5.6-sol", resolveProviderKeys: async () => ({}) }),
  });
  assert.equal(await agent.generateTitle!("User:\nPrioritize the public qm issues"), undefined);
});

async function fakeAnthropic(
  t: TestContext,
  respond: (body: string, request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => respond(body, request, response));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function streamSse(response: ServerResponse, sse: string): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(sse);
}

function gatewayAgent(url: string, target: string) {
  return createAgent({
    routes: createModelRoutes({
      defaultModelId: "claude-opus-4-8",
      modelGateway: { url, apiKey: "gateway-key", apiKeyHeader: "api-key", models: { "claude-haiku-4-5": target } },
    }),
    titleModelId: "claude-haiku-4-5",
  });
}

test("page selection routes Sonnet or its override through the gateway independently of the judge", async (t) => {
  const url = await fakeAnthropic(t, (_body, _request, response) => streamSse(response, anthropicStream("{}")));
  const models: Record<string, string> = { "claude-sonnet-5": "sonnet", "claude-haiku-4-5": "haiku" };
  const routes = createModelRoutes({ modelGateway: { url, apiKey: "gateway-key", apiKeyHeader: "api-key", models } });
  const selector = (pageSelectorModelId?: string) =>
    createAgent({
      routes,
      ...agentConfigOptions(testConfig({ judgeModelId: "claude-opus-4-8", pageSelectorModelId })),
    });
  const agent = selector();
  assert.equal((await agent.pickPages!("select", "query"))?.modelId, "claude-sonnet-5");
  models["claude-sonnet-5-5"] = "newer-sonnet";
  assert.equal((await agent.pickPages!("select", "query"))?.modelId, "claude-sonnet-5-5");
  assert.equal((await selector("sonnet").pickPages!("select", "query"))?.modelId, "claude-sonnet-5-5");
  assert.equal((await selector("claude-haiku-4-5").pickPages!("select", "query"))?.modelId, "claude-haiku-4-5");
});

test("Pi title generation surfaces provider failures to its caller", async (t) => {
  const url = await fakeAnthropic(t, (_body, _request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "title model rejected request" } }));
  });
  await assert.rejects(gatewayAgent(url, "title-model").generateTitle!("User:\nInvestigate the deploy"));
});

test("Pi title generation rejects a reply-shaped answer with the rule that fired and the rejected text", async (t) => {
  const url = await fakeAnthropic(t, (_body, _request, response) =>
    streamSse(response, anthropicStream("Sorry, I can't summarize that")),
  );
  await assert.rejects(gatewayAgent(url, "title-model").generateTitle!("User:\nInvestigate the deploy"), {
    name: "TitleRejected",
    rule: "reply_opener",
    message: 'reply_opener: "Sorry, I can\'t summarize that"',
  });
});

test("Pi title generation accepts the prompted NONE sentinel without reporting a failure", async (t) => {
  const url = await fakeAnthropic(t, (_body, _request, response) => streamSse(response, anthropicStream(" NONE\n")));
  assert.equal(await gatewayAgent(url, "title-model").generateTitle!("User:\nHello"), undefined);
});

type DetectAttempt = { reply: string; stopReason: string } | "overloaded";

async function detectAgainst(
  t: TestContext,
  attempts: readonly DetectAttempt[],
): Promise<{ outcome: string; rows: TurnLlmRequestRecord[] }> {
  let served = 0;
  const url = await fakeAnthropic(t, (_body, _request, response) => {
    const attempt = attempts[Math.min(served++, attempts.length - 1)]!;
    const start = {
      type: "message_start",
      message: {
        id: `msg_detect_${served}`,
        type: "message",
        role: "assistant",
        model: "claude-haiku-4-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1200, output_tokens: 0 },
      },
    };
    const events =
      attempt === "overloaded"
        ? [start, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]
        : [
            start,
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: attempt.reply } },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: attempt.stopReason, stop_sequence: null },
              usage: { output_tokens: 8 },
            },
            { type: "message_stop" },
          ];
    streamSse(response, events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const agent = gatewayAgent(url, "detect-model");
  const rows: TurnLlmRequestRecord[] = [];
  const outcome = await agent.shouldRespond!({
    session: { id: "session-1" } as DetectInput["session"],
    runtime: { modelId: "claude-haiku-4-5" },
    message: "hey bot, can you check this?",
    recentContext: "",
    assistant: "QM",
    systemPrompt: "be brief",
    history: [],
    recordModelCall: () => {},
    recordLlmRequest: async (rec) => {
      await new Promise((resolve) => setImmediate(resolve));
      rows.push(rec);
    },
  }).then(
    (verdict) => (verdict.respond ? "respond" : "decline"),
    (error: unknown) => (error instanceof ProviderTurnError ? error.code : "error"),
  );
  return { outcome, rows };
}

test(
  "Pi turn detection records each model call it was billed for, refused or retried, for the session's ledger",
  { timeout: 20_000 },
  async (t) => {
    const card = getRequiredModel("claude-haiku-4-5").cost;
    const yes = { reply: "YES — they asked the assistant", stopReason: "end_turn" };
    for (const [attempts, expected, outputs] of [
      [[{ reply: "", stopReason: "refusal" }], "refusal", [8]],
      [["overloaded", yes], "respond", [0, 8]],
    ] as const) {
      const { outcome, rows } = await detectAgainst(t, attempts);
      assert.equal(outcome, expected);
      assert.equal(rows.length, outputs.length);
      for (const [step, output] of outputs.entries()) {
        const { usage, ...row } = rows[step]!;
        assert.deepEqual(row, { turnSeq: null, step, model: "claude-haiku-4-5", truncated: false });
        const { costUsd, ...tokens } = usage!;
        assert.deepEqual(tokens, { input: 1200, output, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 + output });
        assert.ok(Math.abs(costUsd - (1200 * card.input + output * card.output) / 1_000_000) < 1e-12);
      }
    }
  },
);

test("agentConfigOptions omits the optional fields when the config leaves them unset", () => {
  const opts = { ...agentConfigOptions(testConfig()), ...configRouteOptions(testConfig()) };
  for (const key of ["defaultModelId", "titleModelId", "apiKey"] as const) {
    assert.equal(key in opts, false, `${key} must be omitted, not undefined`);
  }
});

test("oneShot removes its temp dirs even when the session call throws", async () => {
  const prefix = "pi-onesh-test";
  const before = countTempDirs(`${prefix}-agent-`);

  const fakeModel = { id: "claude-sonnet-4-5" } as unknown as Parameters<typeof oneShot>[1];

  await assert.rejects(oneShot(prefix, fakeModel, "test-key", "system", "prompt"));

  const after = countTempDirs(`${prefix}-agent-`);
  assert.equal(after, before, "oneShot must leave no agent dirs behind");
});

test("oneShot completes an authenticated Pi 0.82 turn", async (t) => {
  let apiKey: string | undefined;
  let requestBody = "";
  const url = await fakeAnthropic(t, (body, request, response) => {
    apiKey = request.headers["x-api-key"] as string | undefined;
    requestBody = body;
    streamSse(response, anthropicStream("working"));
  });
  const baseModel = getBuiltinModel("anthropic", "claude-haiku-4-5");
  assert(baseModel);
  const model = { ...baseModel, baseUrl: url };

  assert.equal(await oneShot("pi-positive-test", model, "test-key", "system", "hello"), "working");
  assert.equal(apiKey, "test-key");
  assert.match(requestBody, /system/);
  assert.match(requestBody, /hello/);
});

test("oneShot routes configured models through the model gateway without mutating transport metadata", async (t) => {
  let lastBody = "";
  let stopReason = "end_turn";
  const requests: Array<{ gatewayKey?: string; providerKey?: string; model?: string; marker?: string }> = [];
  const url = await fakeAnthropic(t, (body, request, response) => {
    lastBody = body;
    const requestModel = (JSON.parse(body) as { model?: string }).model;
    requests.push({
      ...(request.headers["api-key"] ? { gatewayKey: String(request.headers["api-key"]) } : {}),
      ...(request.headers["x-api-key"] ? { providerKey: String(request.headers["x-api-key"]) } : {}),
      ...(requestModel ? { model: requestModel } : {}),
      ...(request.headers["x-model-marker"] ? { marker: String(request.headers["x-model-marker"]) } : {}),
    });
    streamSse(response, anthropicStream("gateway", stopReason));
  });
  const modelGateway = {
    url,
    apiKey: "gateway-secret",
    apiKeyHeader: "api-key",
    models: { "claude-haiku-4-5": "router/haiku", "retired-model-name": "router/retired" },
  };
  const model = { ...getRequiredModel("claude-haiku-4-5"), headers: { "x-model-marker": "preserved" } };
  assert.equal(await oneShot("pi-gateway-test", model, {}, "system", "hello", { modelGateway }), "gateway");
  const directModel = { ...getRequiredModel("claude-opus-4-8"), baseUrl: modelGateway.url };
  await assert.rejects(
    oneShot("pi-unmapped-test", directModel, {}, "system", "hello", { modelGateway }),
    /No API key found|Provider is not configured/,
  );

  assert.equal(
    await oneShot("pi-direct-test", directModel, "direct-provider-key", "system", "hello", { modelGateway }),
    "gateway",
  );
  assert.deepEqual(requests, [
    { gatewayKey: "gateway-secret", providerKey: "gateway-secret", model: "router/haiku", marker: "preserved" },
    { providerKey: "direct-provider-key", model: "claude-opus-4-8" },
  ]);
  const routed = modelGatewayRequest(modelGateway, model);
  assert.equal(routed?.model.id, "claude-haiku-4-5");
  assert.equal(routed?.target, "router/haiku");
  assert.deepEqual(transportFromModel(model), {
    modelId: "claude-haiku-4-5",
    headers: { "x-model-marker": "preserved" },
  });
  const agent = createAgent({ routes: createModelRoutes({ defaultModelId: "claude-haiku-4-5", modelGateway }) });
  const compact = agent.compactHistory!;
  const input: Parameters<typeof compact>[0] = {
    session: { id: "summary-session" } as Parameters<typeof compact>[0]["session"],
    history: [
      storedItem(
        { kind: "UserMessage", text: "what? local recovery what?" },
        { sessionId: "summary-session", seq: 136, createdAt: 0 },
      ),
    ],
    recordModelCall: () => {},
  };
  assert.equal(await compact(input), "gateway");
  assert.deepEqual(requests.at(-1), {
    gatewayKey: "gateway-secret",
    providerKey: "gateway-secret",
    model: "router/haiku",
  });
  const body = JSON.parse(lastBody) as { messages: Array<{ content: Array<{ text?: string }> }> };
  const prompt = body.messages
    .flatMap((message) => message.content)
    .map((block) => block.text ?? "")
    .join("\n");
  assert.ok(prompt.indexOf("</conversation>") > prompt.indexOf("user#136"));
  assert.match(prompt.slice(prompt.indexOf("</conversation>")), /Create a structured context checkpoint summary/);
  stopReason = "max_tokens";
  await assert.rejects(compact(input), /did not complete \(length\)/);
});

test("Pi judge uses supported reasoning effort when configured with Astra", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let request: { model?: string; reasoning?: { effort?: string } } | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const encoded = new Headers(init?.headers).get("content-encoding") === "zstd";
    const text = encoded ? zstdDecompressSync(init?.body as Uint8Array).toString() : String(init?.body);
    request = JSON.parse(text);
    return new Response(JSON.stringify({ error: { message: "offline judge test" } }), { status: 400 });
  }) as typeof fetch;
  const agent = createAgent({
    routes: createModelRoutes({ resolveProviderKeys: async () => ({ openai: "sk-offline-test-key" }) }),
    judgeModelId: "gpt-6-astra",
  });
  await assert.rejects(agent.judge!("Judge the answer.", "answer"), /offline judge test/);
  assert.ok(request);
  assert.equal(request.model, "gpt-6-astra");
  assert.equal(request.reasoning?.effort, "low");
});

test("oneShot stops a request whose abort lands before Pi starts its run", { timeout: 10_000 }, async (t) => {
  let requests = 0;
  const url = await fakeAnthropic(t, () => {
    requests += 1;
  });
  const baseModel = getBuiltinModel("anthropic", "claude-haiku-4-5");
  assert(baseModel);
  const model = { ...baseModel, baseUrl: url };
  const controller = new AbortController();
  const signal = controller.signal;
  const subscribe = signal.addEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    subscribe(...args);
    controller.abort();
  }) as AbortSignal["addEventListener"];

  const outcome = await oneShot("pi-abort-test", model, "test-key", "system", "hello", { signal }).then(
    (text) => ({ text }),
    (error: unknown) => ({ error }),
  );

  assert.deepEqual(outcome, { text: undefined });
  assert.equal(requests, 0);
});
