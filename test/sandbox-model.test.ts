import "./support/auto-fake-sprites.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer as httpServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { configurePublicFetch } from "../src/util/network.ts";
import {
  mintCapabilityToken,
  verifyCapabilityToken,
  CONTROL_PLANE_AUD,
  SANDBOX_MODEL_AUD,
} from "../src/auth/capability-token.ts";
import { testConfig, TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import type { ProvisionOptions } from "../src/sandbox/sandbox.ts";
import { personalScope } from "../src/types.ts";

const key = "company-gateway-secret";
const endUser = createHmac("sha256", TEST_CAPABILITY_SECRET).update("U1").digest("hex").slice(0, 32);
const routes = {
  "claude-haiku-5-5": "router/claude-haiku-latest",
  "gpt-6-luna": "openai/gpt-6-luna",
};

async function listen(server: ReturnType<typeof httpServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("sandbox SDK calls reach the company gateway with the sandbox token as their API key", async (t) => {
  const calls: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  let status = 200;
  const upstream = httpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({ url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : {} });
    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json", "retry-after": "7" });
      return void res.end(JSON.stringify({ error: { message: `rejected key ${key}` } }));
    }
    if (req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      return void res.end("event: message_stop\ndata: {}\n\n");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "scored" } }] }));
  });
  const upstreamUrl = await listen(upstream);
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const config = testConfig({
    signingSecret: "ingress-secret".repeat(3),
    modelGateway: { url: `${upstreamUrl}/v1`, apiKey: key, apiKeyHeader: "api-key", models: routes },
  });
  const built = buildApp(config, { modelCredentialFetch: async () => new Response("unavailable", { status: 503 }) });
  let overBudget = false;
  const server = createServer(built.app, {
    ...built,
    modelGatewayTransport: {
      url: `${upstreamUrl}/v1`,
      apiKey: key,
      apiKeyHeader: "api-key",
      models: routes,
      actorKey: TEST_CAPABILITY_SECRET,
    },
    budget: {
      check: async () => ({ allowed: !overBudget, spentUsd: 0, limitUsd: 1 }),
      record: async () => {},
    },
  });
  const base = `${await listen(server as unknown as ReturnType<typeof httpServer>)}/v1/sandbox-model`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const claims = {
    actorId: "U1",
    scopeId: personalScope("U1"),
    aud: SANDBOX_MODEL_AUD,
    exp: Date.now() + 60_000,
  };
  const token = await mintCapabilityToken(claims, TEST_CAPABILITY_SECRET);
  const post = (path: string, body: unknown, credential = token) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify(body),
    });
  const openai = (body: unknown, credential = token) => post("/v1/chat/completions", body, credential);

  const chat = { model: "gpt-6-luna", messages: [{ role: "user", content: "score this" }], user: "spoofed" };
  const response = await openai(chat);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { choices: [{ message: { role: "assistant", content: "scored" } }] });
  assert.equal(calls[0]!.url, "/v1/chat/completions");
  assert.equal(calls[0]!.headers["api-key"], key);
  assert.equal(calls[0]!.headers.authorization, undefined);
  assert.equal(calls[0]!.headers["x-qm-actor"], endUser);
  assert.equal(calls[0]!.headers["x-qm-scope"], `personal:${endUser}`);
  assert.equal(calls[0]!.headers["x-qm-purpose"], "sandbox");
  assert.deepEqual(calls[0]!.body, { ...chat, model: "openai/gpt-6-luna", user: endUser });
  assert.ok(!JSON.stringify(calls[0]!.body).includes("U1"));

  const messages = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 10,
      stream: true,
      messages: [],
      metadata: { user_id: "spoofed", trace: "t1" },
    }),
  });
  assert.equal(messages.status, 200);
  assert.equal(messages.headers.get("content-type"), "text/event-stream");
  assert.match(await messages.text(), /message_stop/);
  assert.equal(calls[1]!.url, "/v1/messages");
  assert.equal(calls[1]!.headers["anthropic-version"], "2023-06-01");
  assert.equal(calls[1]!.headers["x-api-key"], undefined);
  assert.equal(calls[1]!.body.model, "router/claude-haiku-latest");
  assert.deepEqual(calls[1]!.body.metadata, { user_id: endUser, trace: "t1" });

  const models = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
  const listed = ((await models.json()) as { data: Array<{ id: string; owned_by: string; endpoints?: string[] }> })
    .data;
  assert.deepEqual(
    listed.filter((m) => !m.endpoints).map((m) => [m.id, m.owned_by]),
    Object.keys(routes).map((id) => [id, "gateway"]),
  );

  assert.equal(
    (await post("/v1/embeddings", { model: "gpt-6-luna", input: "x", encoding_format: "float" })).status,
    200,
  );
  assert.equal(calls[2]!.url, "/v1/embeddings");
  assert.deepEqual(calls[2]!.body, { model: "openai/gpt-6-luna", input: "x", encoding_format: "float", user: endUser });

  assert.equal((await post("/v1/responses", { model: "gpt-6-luna", input: "x", user: "spoofed" })).status, 200);
  assert.equal(calls[3]!.url, "/v1/responses");
  assert.deepEqual(calls[3]!.body, { model: "openai/gpt-6-luna", input: "x", user: endUser });

  const port = (server.address() as AddressInfo).port;
  const rawReq = (method: string, suffix: string, rawBody?: string, cap = false) =>
    new Promise<number>((resolve, reject) => {
      const headers: Record<string, string> = cap
        ? { "x-agent-capability": token }
        : { authorization: `Bearer ${token}` };
      if (rawBody !== undefined) headers["content-type"] = "application/json";
      const r = httpRequest({ host: "127.0.0.1", port, method, path: `/v1/sandbox-model${suffix}`, headers }, (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode!));
      });
      r.once("error", reject).end(rawBody);
    });
  const chatJson = JSON.stringify(chat);
  const blocked =
    "GET /v1/files,DELETE /v1/files/f1,POST /v1/batches,GET /v1/organization/admin,POST /key/generate,POST /v1/responses/compact,GET /v1/responses/r1,POST /v1/models,GET /v1/chat/completions,PUT /v1/chat/completions,PATCH /v1/messages,GET /v1/../files,GET /v1/%2e%2e/files,POST //v1/chat/completions,POST /v1/chat%2fcompletions,POST /v1/chat/completions/".split(
      ",",
    );
  for (const entry of blocked) {
    const [method, suffix] = entry.split(" ") as [string, string];
    const body = method === "POST" ? chatJson : undefined;
    assert.ok([401, 404].includes(await rawReq(method, suffix, body)), entry);
    assert.equal(await rawReq(method, suffix, body, true), 404, entry);
  }
  assert.equal(await rawReq("GET", "/v1/models?foo=bar"), 400);
  assert.equal(await rawReq("POST", "/v1/embeddings?encoding_format=float", chatJson), 400);
  assert.equal(await rawReq("POST", "/v1/chat/completions?", chatJson), 400);
  const badBodies = [
    "",
    "{bad",
    "null",
    "[]",
    '"x"',
    "{}",
    '{"input":"x"}',
    '{"model":""}',
    '{"model":"  "}',
    '{"model":7}',
  ];
  for (const b of badBodies) assert.equal(await rawReq("POST", "/v1/chat/completions", b), 400, b);
  for (const model of ["gpt-4o", "constructor", "__proto__"])
    assert.equal((await openai({ ...chat, model })).status, 400, model);
  assert.equal(
    (await openai(chat, await mintCapabilityToken({ ...claims, aud: CONTROL_PLANE_AUD }, TEST_CAPABILITY_SECRET)))
      .status,
    403,
  );
  assert.equal(
    (await openai(chat, await mintCapabilityToken({ ...claims, exp: 1 }, TEST_CAPABILITY_SECRET))).status,
    401,
  );
  assert.equal((await openai(chat, "not-a-token")).status, 401);
  const imageMessage = (source: object) => ({
    model: "claude-haiku-5-5",
    max_tokens: 10,
    messages: [{ role: "user", content: [{ type: "image", source }] }],
  });
  const jpegAsPng = await post(
    "/v1/messages",
    imageMessage({ type: "base64", media_type: "image/png", data: "/9j/4AAQ" }),
  );
  assert.equal(jpegAsPng.status, 400);
  assert.match(
    await jpegAsPng.text(),
    /messages\[0\]\.content\[0\] is declared image\/png but its bytes are image\/jpeg/,
  );
  const empty = await post("/v1/messages", imageMessage({ type: "base64", media_type: "image/jpeg", data: "" }));
  assert.equal(empty.status, 400);
  const pngAsWebp = { type: "image_url", image_url: { url: "data:image/webp;base64,iVBORw0KGgo=" } };
  assert.equal((await openai({ ...chat, messages: [{ role: "user", content: [pngAsWebp] }] })).status, 400);
  assert.equal(calls.length, 4);

  status = 429;
  const limited = await openai(chat);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "7");
  assert.ok(!(await limited.text()).includes(key));
  for (const upstreamStatus of [401, 403, 500, 503]) {
    status = upstreamStatus;
    assert.equal((await openai(chat)).status, upstreamStatus < 500 ? 502 : upstreamStatus, String(upstreamStatus));
  }
  status = 200;

  overBudget = true;
  assert.equal((await openai(chat)).status, 429);
  overBudget = false;
  await built.config.setSecurityPosture(personalScope("U1"), "strict");
  assert.equal((await openai(chat)).status, 403);
  assert.equal(calls.length, 9);
});

test("a sandbox-model token is refused on every other route", async (t) => {
  const config = testConfig({ signingSecret: "ingress-secret".repeat(3) });
  const built = buildApp(config);
  const server = createServer(built.app, built);
  const base = await listen(server as unknown as ReturnType<typeof httpServer>);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const token = await mintCapabilityToken(
    { actorId: "U1", scopeId: personalScope("U1"), aud: SANDBOX_MODEL_AUD, exp: Date.now() + 60_000 },
    TEST_CAPABILITY_SECRET,
  );
  const control = await mintCapabilityToken(
    { actorId: "U1", scopeId: personalScope("U1"), aud: CONTROL_PLANE_AUD, exp: Date.now() + 60_000 },
    TEST_CAPABILITY_SECRET,
  );
  const browser = (headers: Record<string, string>) =>
    fetch(`${base}/v1/browser-model/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "x", messages: [] }),
    });
  assert.equal((await browser({ "x-agent-capability": token })).status, 403);
  assert.equal((await browser({ authorization: `Bearer ${token}` })).status, 401);
  assert.equal((await browser({ authorization: `Bearer ${control}` })).status, 401);
  const admin = await fetch(`${base}/v1/admin/model-providers`, { headers: { "x-agent-capability": token } });
  assert.equal(admin.status, 403);
});

test("gateway deployments hand the sandbox a gateway URL and turn token, never the gateway key", async () => {
  const config = testConfig({
    signingSecret: "ingress-secret".repeat(3),
    apiBaseUrl: "https://core.example.test/",
    modelGateway: { url: "https://models.invalid", apiKey: key, apiKeyHeader: "api-key", models: routes },
  });
  const built = buildApp(config, { modelCredentialFetch: async () => new Response("unavailable", { status: 503 }) });
  await selectDefaultSandbox(built, "U1", personalScope("U1"));
  let captured: ProvisionOptions | undefined;
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => {
    captured = opts;
    return provision(owner, opts);
  };
  const turn = (text: string, thread: string) =>
    built.app.turn({
      surface: "test",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `dm:U1:${thread}` },
      text,
    });
  assert.equal((await turn("!run echo models", "run")).status, "ok");
  const env = captured!.env!;
  assert.equal(env.MODEL_GATEWAY_URL, "https://core.example.test/v1/sandbox-model");
  assert.ok(!Object.values(env).includes(key));
  const claims = await verifyCapabilityToken(env.MODEL_GATEWAY_TOKEN!, TEST_CAPABILITY_SECRET);
  assert.equal(claims?.aud, SANDBOX_MODEL_AUD);
  assert.equal(claims?.actorId, "U1");
  assert.equal(claims?.scopeId, personalScope("U1"));
  assert.match((await turn("!sysprompt", "prompt")).reply ?? "", /MODEL_GATEWAY_TOKEN/);

  await built.config.setSecurityPosture(personalScope("U1"), "strict");
  assert.doesNotMatch((await turn("!sysprompt", "strict-prompt")).reply ?? "", /MODEL_GATEWAY/);
});

test("deployments without a gateway still hand the sandbox the model URL and a turn token", async () => {
  const config = testConfig({ signingSecret: "ingress-secret".repeat(3), apiBaseUrl: "https://core.example.test" });
  const built = buildApp(config);
  await selectDefaultSandbox(built, "U1", personalScope("U1"));
  let captured: ProvisionOptions | undefined;
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => {
    captured = opts;
    return provision(owner, opts);
  };
  await built.app.turn({
    surface: "test",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "dm:U1:no-gateway" },
    text: "!run echo none",
  });
  assert.equal(captured?.env?.MODEL_GATEWAY_URL, "https://core.example.test/v1/sandbox-model");
  const claims = await verifyCapabilityToken(captured!.env!.MODEL_GATEWAY_TOKEN!, TEST_CAPABILITY_SECRET);
  assert.equal(claims?.aud, SANDBOX_MODEL_AUD);
});

test("sandbox code reaches a company's own provider through core's chat completions, key kept in core", async (t) => {
  const seen: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  const upstream = httpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push({ path: req.url!, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : {} });
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ data: [{ id: "gpt-6-astra" }] }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "gpt-6-astra", choices: [{ index: 0, delta, finish_reason: finish }], usage: finish ? { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } : undefined })}\n\n`;
    const [tool] = (seen.at(-1)!.body.tools ?? []) as Array<{ function: { name: string } }>;
    const fn = { name: tool?.function.name, arguments: '{"q":"moat"}' };
    const called = { index: 0, id: "call_1", type: "function", function: fn };
    const tooled = Boolean(tool);
    res.write(chunk({ role: "assistant", ...(tooled ? { tool_calls: [called] } : { content: "a castle" }) }, null));
    res.write(chunk({}, tooled ? "tool_calls" : "stop"));
    res.end("data: [DONE]\n\n");
  });
  const upstreamUrl = `${await listen(upstream)}/v1`;
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const config = testConfig({ signingSecret: "ingress-secret".repeat(3) });
  const built = buildApp(config, { modelCredentialFetch: fetch });
  configurePublicFetch(new Set([new URL(upstreamUrl).origin]), () => false);
  t.after(() => configurePublicFetch(new Set()));
  const spent: number[] = [];
  const record = async (_tenant: unknown, _actor: unknown, usd: number) => void spent.push(usd);
  const budget = { check: async () => ({ allowed: true, spentUsd: 0, limitUsd: 1 }), record };
  const server = createServer(built.app, { ...built, modelCredentialFetch: fetch, budget });
  const root = await listen(server as unknown as ReturnType<typeof httpServer>);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await built.customProviders.upsert(
    {
      id: "acme",
      name: "Acme",
      protocol: "openai",
      baseUrl: upstreamUrl,
      models: [{ id: "gpt-6-astra" }],
    },
    "sk-acme-company",
    "admin-alice",
  );
  await built.refreshCustomProviders();
  const base = `${root}/v1/sandbox-model`;
  const token = await mintCapabilityToken(
    { actorId: "U1", scopeId: personalScope("U1"), aud: SANDBOX_MODEL_AUD, exp: Date.now() + 60_000 },
    TEST_CAPABILITY_SECRET,
  );
  const call = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  const listed = (await (
    await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${token}` } })
  ).json()) as { data: Array<{ id: string; owned_by: string; endpoints?: string[] }> };
  assert.deepEqual(
    listed.data.find((m) => m.id === "custom/acme/gpt-6-astra"),
    { id: "custom/acme/gpt-6-astra", object: "model", owned_by: "organization", endpoints: ["/v1/chat/completions"] },
  );

  const image = "data:image/png;base64,iVBORw0KGgo=";
  const chat = {
    model: "custom/acme/gpt-6-astra",
    max_tokens: 50,
    messages: [
      { role: "system", content: "describe" },
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ],
  };
  const reply = await call("/v1/chat/completions", chat);
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  assert.equal(
    (JSON.parse(text) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content,
    "a castle",
  );
  assert.ok(!text.includes("sk-acme-company"));
  const sent = seen.find((s) => s.path.endsWith("/chat/completions"))!;
  assert.equal(sent.auth, "Bearer sk-acme-company");
  assert.equal(sent.body.model, "gpt-6-astra");
  assert.match(JSON.stringify(sent.body.messages), /iVBORw0KGgo=/);

  const lookup = { id: "call_0", type: "function", function: { name: "lookup", arguments: '{"q":"keep"}' } };
  const turns = [
    { role: "assistant", content: null, tool_calls: [lookup] },
    { role: "tool", tool_call_id: "call_0", content: "a keep" },
  ];
  const tooled = await call("/v1/chat/completions", {
    ...chat,
    messages: [{ role: "user", content: "look it up" }, ...turns],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    tool_choice: "required",
    parallel_tool_calls: false,
  });
  const choice = ((await tooled.json()) as { choices: Array<{ finish_reason: string; message: object }> }).choices[0]!;
  assert.deepEqual(choice, {
    index: 0,
    message: {
      role: "assistant",
      content: "",
      tool_calls: [{ ...lookup, id: "call_1", function: { name: "lookup", arguments: '{"q":"moat"}' } }],
    },
    finish_reason: "tool_calls",
  });
  const wire = seen.at(-1)!.body as { messages: unknown[]; tools: Array<{ function: { name: string } }> };
  assert.deepEqual(wire.messages.slice(-2), turns);
  assert.deepEqual(
    [wire.tools[0]!.function.name, seen.at(-1)!.body.tool_choice, seen.at(-1)!.body.parallel_tool_calls],
    ["lookup", "required", false],
  );

  const format = { type: "json_schema", json_schema: { schema: { type: "object" } } };
  const structured = await call("/v1/chat/completions", { ...chat, response_format: format });
  assert.match(await structured.text(), /"content":"{\\"q\\":\\"moat\\"}"/);
  assert.deepEqual(seen.at(-1)!.body.tool_choice, { type: "function", function: { name: "structured_result" } });
  const charged = spent.length;
  const other = { type: "function", function: { name: "other" } };
  const missed = await call("/v1/chat/completions", { ...chat, tools: wire.tools, tool_choice: other });
  assert.match(await missed.text(), /did not call the other tool; it called \[\\"lookup\\"\]/);
  assert.equal(spent.length, charged + 1);

  const before = seen.length;
  assert.equal((await call("/v1/chat/completions", { ...chat, stream: true })).status, 400);
  const unparsed = { ...turns[0], tool_calls: [{ ...lookup, function: { name: "lookup", arguments: "{" } }] };
  for (const messages of [[unparsed], [turns[1]]])
    assert.equal((await call("/v1/chat/completions", { ...chat, messages })).status, 400);
  assert.equal((await call("/v1/embeddings", { model: "custom/acme/gpt-6-astra", input: "x" })).status, 400);
  assert.equal((await call("/v1/chat/completions", { ...chat, model: "custom/acme/other" })).status, 400);
  assert.equal(seen.length, before);
});
