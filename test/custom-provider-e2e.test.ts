import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { oneShot } from "../src/agent/agent-run.ts";
import { buildModelRuntime } from "../src/model/model-runtime.ts";
import { configurePublicFetch } from "../src/util/network.ts";
import { resolveModel, modelSupported, modelServiceable } from "../src/model/pi-models.ts";
import { KEYLESS_ENDPOINT, setCustomProviders } from "../src/model/custom-providers.ts";
import { createCustomProviderStore } from "../src/model/model-credential-store.ts";
import type { Api, Model } from "@earendil-works/pi-ai";
import { verificationUpstream } from "./support/model-verification-upstream.ts";
import { testMap } from "./support/test-database.ts";

const ADMIN = { "content-type": "application/json", "x-admin-actor": "admin-alice@default-org" };

const allowUpstream = (url: string) => configurePublicFetch(new Set([new URL(url).origin]), () => false);

afterEach(() => configurePublicFetch(new Set()));

test("QA: full custom-provider lifecycle against a live fake upstream", async () => {
  const seen: Array<{ path: string; auth: string | undefined; model?: string }> = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const record = { path: req.url ?? "", auth: req.headers.authorization as string | undefined } as (typeof seen)[0];
      if (req.url?.endsWith("/models")) {
        seen.push(record);
        if (record.auth !== "Bearer sk-qa-good") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "bad key" } }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "qa-chat" }] }));
      }
      if (req.url?.endsWith("/chat/completions")) {
        record.model = (JSON.parse(body) as { model?: string }).model;
        seen.push(record);
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: "cmpl-qa", object: "chat.completion.chunk", model: "qa-chat", choices: [{ index: 0, delta, finish_reason: finish }], usage: finish ? { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } : undefined })}\n\n`;
        res.write(chunk({ role: "assistant", content: "QA UPSTREAM REPLY" }, null));
        res.write(chunk({}, "stop"));
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      seen.push(record);
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;

  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-custom-")) }));
  allowUpstream(upstreamUrl);
  const server = createInsecureTestServer(built.app, { ...testCore(built), modelCredentialFetch: fetch });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const api = (path: string, init?: RequestInit) => fetch(`${base}${path}`, { headers: ADMIN, ...init });

  try {
    let r = await api("/v1/admin/custom-providers");
    assert.equal(r.status, 200);
    assert.deepEqual(((await r.json()) as { providers: unknown[] }).providers, []);

    r = await api("/v1/admin/custom-providers/openai", {
      method: "PUT",
      body: JSON.stringify({
        name: "X",
        protocol: "openai",
        baseUrl: upstreamUrl,
        apiKey: "sk-qa-good",
        models: [{ id: "m" }],
      }),
    });
    assert.equal(r.status, 400, "reserved slug refused");
    r = await api("/v1/admin/custom-providers/qa", {
      method: "PUT",
      body: JSON.stringify({
        name: "QA",
        protocol: "openai",
        baseUrl: "ftp://nope",
        apiKey: "sk-qa-good",
        models: [{ id: "m" }],
      }),
    });
    assert.equal(r.status, 400, "non-http url refused");
    r = await api("/v1/admin/custom-providers/qa", {
      method: "PUT",
      body: JSON.stringify({ name: "QA", protocol: "openai", baseUrl: upstreamUrl, apiKey: "sk-qa-good", models: [] }),
    });
    assert.equal(r.status, 400, "no models refused");
    r = await api("/v1/admin/custom-providers/qa", {
      method: "PUT",
      body: JSON.stringify({
        name: "QA",
        protocol: "openai",
        baseUrl: upstreamUrl,
        apiKey: "sk-wrong",
        models: [{ id: "qa-chat" }],
      }),
    });
    assert.equal(r.status, 400, "bad key rejected by REAL upstream 401");
    assert.equal(((await r.json()) as { error: string }).error, "invalid_api_key");

    r = await api("/v1/admin/custom-providers/qa", {
      method: "PUT",
      body: JSON.stringify({
        name: "QA Provider",
        protocol: "openai",
        baseUrl: upstreamUrl,
        apiKey: "sk-qa-good",
        models: [{ id: "qa-chat", name: "QA Chat", contextWindow: 64000, maxTokens: 4096, reasoning: true }],
      }),
    });
    assert.equal(r.status, 200);
    assert.ok(
      seen.some((s) => s.path.endsWith("/models") && s.auth === "Bearer sk-qa-good"),
      "validation actually reached the upstream",
    );

    r = await api("/v1/admin/custom-providers");
    const listing = JSON.stringify(await r.json());
    assert.ok(listing.includes('"hasKey":true'));
    assert.ok(!listing.includes("sk-qa-good"), "key never readable");

    const model = resolveModel("custom/qa/qa-chat");
    assert.ok(model, "custom model resolves");
    assert.equal(model!.provider, "qa");
    assert.equal(model!.reasoning, true);
    assert.equal((model as { baseUrl?: string }).baseUrl, upstreamUrl);
    assert.equal(modelSupported("custom/qa/qa-chat"), true);
    assert.equal(modelServiceable("custom/qa/qa-chat", { anthropic: false, openai: false, openrouter: false }), true);

    const reply = await oneShot(
      "qa",
      model as unknown as Model<Api>,
      { qa: "sk-qa-good" },
      "you are terse",
      "say anything",
    );
    assert.equal(reply, "QA UPSTREAM REPLY");
    const call = seen.find((s) => s.path.endsWith("/chat/completions"));
    assert.ok(call, "completion request reached the upstream");
    assert.equal(call!.model, "qa-chat");
    assert.equal(call!.auth, "Bearer sk-qa-good", "stored key was sent to the custom endpoint");

    r = await api("/v1/admin/custom-providers/qa", {
      method: "PUT",
      body: JSON.stringify({
        name: "QA Provider v2",
        protocol: "openai",
        baseUrl: upstreamUrl,
        models: [{ id: "qa-chat" }],
      }),
    });
    assert.equal(r.status, 200);
    r = await api("/v1/admin/custom-providers");
    assert.ok(JSON.stringify(await r.json()).includes('"hasKey":true'), "key survives keyless edit");

    r = await api("/v1/admin/custom-providers/qa", { method: "DELETE" });
    assert.equal(r.status, 200);
    assert.equal(resolveModel("custom/qa/qa-chat"), undefined, "model gone after delete");
    r = await api("/v1/admin/custom-providers/qa", { method: "DELETE" });
    assert.equal(r.status, 404, "second delete 404s");

    r = await fetch(`${base}/v1/admin/custom-providers`, { headers: { "content-type": "application/json" } });
    assert.notEqual(r.status, 200, "unauthenticated read refused");
  } finally {
    server.close();
    upstream.close();
  }
});

test("QA: openai-responses custom provider serves a real turn through the generated Pi registry", async () => {
  const upstream = await verificationUpstream();
  const upstreamUrl = `${upstream.url}/v1`;
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-responses-")) }));
  allowUpstream(upstreamUrl);
  const server = createInsecureTestServer(built.app, { ...testCore(built), modelCredentialFetch: fetch });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const api = (path: string, init?: RequestInit) => fetch(`${base}${path}`, { headers: ADMIN, ...init });
  const spec = {
    name: "Responses Provider",
    protocol: "openai-responses",
    baseUrl: upstreamUrl,
    models: [{ id: "responses-custom-model", name: "Responses Custom Model" }],
  };
  try {
    let response = await api("/v1/admin/custom-providers/responses-provider", {
      method: "PUT",
      body: JSON.stringify({ ...spec, apiKey: "sk-responses-test" }),
    });
    assert.equal(response.status, 200);
    const validation = upstream.requests.find((request) => request.path === "/v1/models");
    assert.equal(validation?.authorization, "Bearer sk-responses-test");
    assert.equal(((await response.json()) as { status: { protocol: string } }).status.protocol, "openai-responses");

    const model = resolveModel("custom/responses-provider/responses-custom-model");
    assert.ok(model);
    assert.equal(model.api, "openai-responses");
    const reply = await oneShot(
      "qa-responses",
      model as Model<Api>,
      { "responses-provider": "sk-responses-test" },
      "be terse",
      "reply",
    );
    assert.equal(reply, "VERIFIED MODEL REPLY");
    const request = upstream.requests.find((item) => item.path === "/v1/responses");
    assert.ok(request);
    assert.equal(request.body.model, "responses-custom-model");
    assert.equal(request.body.stream, true);
    assert.ok(Array.isArray(request.body.input));
    assert.equal(
      upstream.requests.some((item) => item.path.endsWith("/chat/completions")),
      false,
    );

    response = await api("/v1/admin/custom-providers/responses-provider", {
      method: "PUT",
      body: JSON.stringify({ ...spec, name: "Responses Provider Edited" }),
    });
    assert.equal(response.status, 200);
    response = await api("/v1/admin/custom-providers");
    const providers = (await response.json()) as {
      providers: Array<{ id: string; name: string; protocol: string; hasKey: boolean }>;
    };
    const saved = providers.providers.find((provider) => provider.id === "responses-provider");
    assert.equal(saved?.name, "Responses Provider Edited");
    assert.equal(saved?.protocol, "openai-responses");
    assert.equal(saved?.hasKey, true);
  } finally {
    server.close();
    await upstream.close();
  }
});

test("QA: anthropic-protocol custom provider serves a real turn (correct wire shape + headers)", async () => {
  const seen: Array<{ path: string; apiKeyHeader?: string; version?: string; model?: string }> = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const record = {
        path: req.url ?? "",
        apiKeyHeader: req.headers["x-api-key"] as string | undefined,
        version: req.headers["anthropic-version"] as string | undefined,
      } as (typeof seen)[0];
      if (req.url?.endsWith("/v1/models")) {
        seen.push(record);
        res.writeHead(record.apiKeyHeader === "sk-ant-qa" ? 200 : 401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [] }));
      }
      if (req.url?.endsWith("/v1/messages?beta=true")) {
        record.model = (JSON.parse(body) as { model?: string }).model;
        seen.push(record);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_qa", type: "message", role: "assistant", content: [], model: "claude-compat", stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ANTHROPIC QA REPLY" } })}\n\n`,
        );
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        return res.end();
      }
      seen.push(record);
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-ant-")) }));
  allowUpstream(upstreamUrl);
  const server = createInsecureTestServer(built.app, { ...testCore(built), modelCredentialFetch: fetch });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const r = await fetch(`${base}/v1/admin/custom-providers/antcompat`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({
        name: "Ant Compat",
        protocol: "anthropic",
        baseUrl: upstreamUrl,
        apiKey: "sk-ant-qa",
        models: [{ id: "claude-compat", name: "Claude Compat" }],
      }),
    });
    assert.equal(r.status, 200, "anthropic-protocol registration validates against /v1/models with x-api-key");
    const model = resolveModel("custom/antcompat/claude-compat");
    assert.ok(model);
    assert.equal((model as { api?: string }).api, "anthropic-messages");
    const reply = await oneShot("qa-ant", model as unknown as Model<Api>, { antcompat: "sk-ant-qa" }, "terse", "go");
    assert.equal(reply, "ANTHROPIC QA REPLY");
    const call = seen.find((s) => s.path.endsWith("/v1/messages?beta=true"));
    assert.ok(call, "messages request reached the anthropic-compatible upstream");
    assert.equal(call!.model, "claude-compat");
    assert.equal(call!.apiKeyHeader, "sk-ant-qa", "anthropic wire auth uses x-api-key");
  } finally {
    server.close();
    upstream.close();
  }
});

test("QA: registrations survive a restart (shared durable backing + same secret)", async () => {
  const backing = testMap<never>() as Parameters<typeof createCustomProviderStore>[0]["backing"];
  const secret = "restart-secret-restart-secret-restart-secret";
  const first = createCustomProviderStore({ backing, keyMaterial: secret });
  await first.upsert(
    {
      id: "survivor",
      name: "Survivor",
      protocol: "openai",
      baseUrl: "https://gw.example.com/v1",
      models: [{ id: "survivor-model" }],
    },
    "sk-live-key",
    "admin-alice@default-org",
  );
  const second = createCustomProviderStore({ backing, keyMaterial: secret });
  const enabled = await second.enabled();
  assert.equal(enabled[0]?.id, "survivor", "spec survives the restart");
  assert.equal(await second.resolveKey("survivor"), "sk-live-key", "key decrypts after restart with the same secret");
  setCustomProviders(enabled);
  assert.ok(resolveModel("custom/survivor/survivor-model"), "hydrated model resolves");
  setCustomProviders([]);
});

test("QA: a corrupt stored key degrades that provider only — admin surface stays intact", async () => {
  const backing = testMap<never>() as Parameters<typeof createCustomProviderStore>[0]["backing"];
  const writer = createCustomProviderStore({ backing, keyMaterial: "first-secret-first-secret-first-secret-1" });
  await writer.upsert(
    {
      id: "corrupted",
      name: "Corrupted",
      protocol: "openai",
      baseUrl: "https://gw.example.com/v1",
      models: [{ id: "corrupted-model" }],
    },
    "sk-will-be-unreadable",
    "admin-alice@default-org",
  );
  const reader = createCustomProviderStore({ backing, keyMaterial: "other-secret-other-secret-other-secret-2" });
  await assert.rejects(reader.resolveKey("corrupted"), "decryption fails with the wrong secret");
  const statuses = await reader.statuses();
  assert.equal(statuses[0]?.id, "corrupted");
  assert.equal(statuses[0]?.hasKey, true, "admin surface (no secrets) unaffected");
  const enabled = await reader.enabled();
  assert.equal(enabled[0]?.id, "corrupted", "spec listing unaffected — only the key is lost");
});

test("QA: a custom model named like a built-in registers and sends its own model id upstream", async () => {
  const seen: Array<{ model?: string; auth?: string }> = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        return res.end();
      }
      seen.push({ model: (JSON.parse(body) as { model?: string }).model, auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "cmpl-own", object: "chat.completion.chunk", model: "claude-opus-5", choices: [{ index: 0, delta, finish_reason: finish }], usage: finish ? { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } : undefined })}\n\n`;
      res.write(chunk({ role: "assistant", content: "OWN KEY REPLY" }, null));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-custom-own-")) }));
  allowUpstream(upstreamUrl);
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const r = await fetch(`${base}/v1/admin/custom-providers/own`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({
        name: "Own endpoint",
        protocol: "openai",
        baseUrl: upstreamUrl,
        apiKey: "sk-own",
        validate: false,
        models: [{ id: "claude-opus-5", name: "Claude Opus Mine" }],
      }),
    });
    assert.equal(r.status, 200);
    const model = resolveModel("custom/own/claude-opus-5");
    assert.equal(model?.provider, "own");
    assert.equal(model?.name, "Claude Opus Mine");
    assert.equal(String(resolveModel("claude-opus-5")?.provider), "anthropic");
    const reply = await oneShot("qa", model as unknown as Model<Api>, { own: "sk-own" }, "you are terse", "hi");
    assert.equal(reply, "OWN KEY REPLY");
    assert.deepEqual(seen, [{ model: "claude-opus-5", auth: "Bearer sk-own" }]);
  } finally {
    server.close();
    upstream.close();
  }
});

test("QA: a custom provider saved without a key check cannot reach a loopback address or follow a redirect to one", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
  const hits: string[] = [];
  const listener = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} ${req.headers.authorization ?? req.headers["x-api-key"] ?? "-"}`);
    res.writeHead(500).end();
  });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  const listenerOrigin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const redirected: string[] = [];
  const redirector = createServer((req, res) => {
    redirected.push(`${req.method} ${req.url}`);
    res.writeHead(307, { location: `${listenerOrigin}${req.url}` }).end();
  });
  await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", r));
  const redirectorOrigin = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;

  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-custom-loopback-")) }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  allowUpstream(redirectorOrigin);
  try {
    for (const protocol of ["openai", "openai-responses", "anthropic"] as const) {
      for (const [target, origin] of [
        ["loopback", listenerOrigin],
        ["redirect", redirectorOrigin],
      ] as const) {
        const id = `${target}-${protocol}`;
        const saved = await fetch(`${base}/v1/admin/custom-providers/${id}`, {
          method: "PUT",
          headers: ADMIN,
          body: JSON.stringify({
            name: id,
            protocol,
            baseUrl: protocol === "anthropic" ? origin : `${origin}/v1`,
            apiKey: "sk-saved-unchecked",
            validate: false,
            models: [{ id: "m" }],
          }),
        });
        assert.equal(saved.status, 200);
        const key = await built.customProviders.resolveKey(id);
        assert.equal(key, "sk-saved-unchecked");
        const runtime = await buildModelRuntime({ [id]: key! });
        const reply = await runtime
          .streamSimple(resolveModel(`custom/${id}/m`) as Model<Api>, {
            systemPrompt: "terse",
            messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
          })
          .result();
        assert.equal(reply.stopReason, "error", id);
      }
    }
    assert.deepEqual(hits, []);
    assert.deepEqual(redirected, ["POST /v1/chat/completions", "POST /v1/responses", "POST /v1/messages?beta=true"]);
    assert.deepEqual(
      [...new Set(logged)],
      ["openai", "openai-responses", "anthropic"].map(
        (protocol) =>
          `[model] custom provider loopback-${protocol}: 127.0.0.1 is a private network address; a deployment operator can allow this exact origin with PRIVATE_NETWORK_ALLOWED_ORIGINS`,
      ),
    );
  } finally {
    server.close();
    listener.close();
    redirector.close();
  }
});

test("QA: a stored custom provider key that no HTTP header can carry stays out of model calls and their errors", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-custom-header-key-")) }));
  await built.customProviders.upsert(
    { id: "legacy", name: "Legacy", protocol: "openai", baseUrl: "https://llm.example.test/v1", models: [{ id: "m" }] },
    "sk-legacy-first\nsk-legacy-second",
    "admin-alice@default-org",
  );
  await built.refreshCustomProviders();
  const route = await built.modelRoutes.route("custom/legacy/m");
  assert.equal(route.keys.legacy, undefined);
  const runtime = await buildModelRuntime(route.keys, route.gateway, "turn");
  const reply = await runtime
    .streamSimple(route.model, {
      systemPrompt: "terse",
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    })
    .result();
  assert.equal(reply.stopReason, "error");
  assert.doesNotMatch(String(reply.errorMessage), /sk-legacy/);
});

test("QA: an Ollama provider saved without models or a key discovers its tool-capable models and serves a turn", async () => {
  const seen: Array<{ path: string; auth?: string; body: string }> = [];
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, body });
      const json = (value: object) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      const name = body ? (JSON.parse(body) as { model?: string }).model : undefined;
      if (req.url === "/api/tags")
        return json({
          models: [
            { name: "embedder", capabilities: ["embedding"] },
            { name: "qwen3:8b", capabilities: ["completion", "tools", "thinking"], details: { context_length: 40960 } },
          ],
        });
      if (req.url === "/api/generate") return json({ done: true, done_reason: "load" });
      if (req.url === "/api/ps") return json({ models: [{ name: "qwen3:8b", context_length: 4096 }] });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: name, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(chunk({ role: "assistant", content: "LOCAL REPLY" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qa-ollama-")) }));
  allowUpstream(upstreamUrl);
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const r = await fetch(`${base}/v1/admin/custom-providers/local`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ name: "Laptop", protocol: "ollama", baseUrl: upstreamUrl, models: [] }),
    });
    assert.equal(r.status, 200);
    const { status } = (await r.json()) as { status: { models: unknown[]; hasKey: boolean } };
    assert.deepEqual(status.models, [{ id: "qwen3:8b", reasoning: true, contextWindow: 4096 }]);
    assert.equal(status.hasKey, false);
    const model = resolveModel("custom/local/qwen3:8b") as unknown as Model<Api>;
    assert.equal(model.baseUrl, `${upstreamUrl}/v1`);
    const reply = await oneShot("ollama", model, { local: KEYLESS_ENDPOINT }, "you are terse", "say anything");
    assert.equal(reply, "LOCAL REPLY");
    const call = seen.find((s) => s.path === "/v1/chat/completions");
    assert.equal((JSON.parse(call!.body) as { model: string }).model, "qwen3:8b");
    assert.equal(call!.auth, `Bearer ${KEYLESS_ENDPOINT}`);
  } finally {
    server.close();
    upstream.close();
    await built.runtime.stop();
  }
});
