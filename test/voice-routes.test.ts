import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../src/api/app-types.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { browserImpersonationCookie, browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { testCore } from "./support/build-app.ts";
import type { PersistedUiState, UiStateStore } from "../src/surfaces/ui-state.ts";
import { DICTATION_MODELS, LIVE_MODELS, LIVE_VOICES } from "../src/voice/openai.ts";
import { scopeId } from "../src/types.ts";
import { VOICE_PROMPTS } from "../plugins/chassis/src/voice-prompts.ts";

const testTmp = await mkdtemp(join(tmpdir(), "dictation-route-test-"));
process.env.TMPDIR = testTmp;
const { createServer } = await import("../src/api/server.ts");
const { sweepDictationSpool } = await import("../src/api/routes/voice.ts");

const savedKeys = (keys: Record<string, string>) =>
  ({
    configured: async (provider: string) => provider in keys,
    resolve: async (provider: string) => keys[provider] ?? null,
  }) as unknown as ServerDeps["modelCredentials"];

async function serve(deps: Partial<ServerDeps>): Promise<string> {
  const server = createServer(
    {} as App,
    {
      ...testCore(),
      signingSecret: "voice-route-signing-secret-0123456789",
      replayDedupe: { claim: async () => true },
      ...browserSessionDeps,
      admin: { adminStatusOf: async (_tenant: unknown, { id }: { id: string }) => ({ isAdmin: id === "admin" }) },
      modelCredentials: savedKeys({}),
      ...deps,
    } as ServerDeps,
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  test.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const uiStateRows = new Map<string, PersistedUiState>();
const uiState = {
  get: async (id: string) => uiStateRows.get(id) ?? null,
  update: async (id: string, fn: (value: PersistedUiState) => PersistedUiState) => {
    const existing = uiStateRows.get(id);
    if (!existing) return null;
    uiStateRows.set(id, fn(existing));
    return uiStateRows.get(id)!;
  },
  insertIfAbsent: async (id: string, value: PersistedUiState) => {
    if (uiStateRows.has(id)) return false;
    uiStateRows.set(id, value);
    return true;
  },
} as unknown as UiStateStore;
const base = await serve({
  openaiApiKey: "voice-test-key",
  uiState,
  featureFlags: {
    enabled: async (key: string, id: string) => key === "web_voice" && id === scopeId("personal", "alice"),
  } as unknown as ServerDeps["featureFlags"],
});
const keyless = await serve({});
const origin = browserSessionDeps.portalUrl;
const identity = (user = "alice") => ({ cookie: browserSessionCookie(user) });
const impersonating = {
  cookie: `${browserSessionCookie("admin")}; ${browserImpersonationCookie("admin", "alice")}`,
};
const headers = { ...identity(), "content-type": "audio/mp4", origin };
const voiceHeaders = { ...identity(), "content-type": "application/json", origin };
const offer = JSON.stringify({ sdp: "v=0\r\no=offer" });

let openai: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.end("{}");
const openaiStub = createHttpServer((req, res) => openai(req, res));
await new Promise<void>((resolve) => openaiStub.listen(0, resolve));
const spoolDir = join(tmpdir(), "qm-dictation");
const spooled = async () => new Set(await readdir(spoolDir).catch(() => []));

function routeOpenAIToStub(t: TestContext, host = "https://api.openai.com") {
  const actualFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    actualFetch(String(input).replace(host, `http://localhost:${(openaiStub.address() as AddressInfo).port}`), init),
  );
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
}

test.after(() => {
  openaiStub.close();
  void rm(testTmp, { recursive: true, force: true });
});

test("dictation checks identity, origin, impersonation and format before provider access", async () => {
  for (const [requestHeaders, expected] of [
    [{}, 401],
    [{ "content-type": "audio/mp4" }, 401],
    [{ ...headers, ...impersonating }, 404],
    [{ ...headers, origin: "https://evil.test" }, 403],
    [{ ...headers, origin: "null" }, 403],
    [{ ...identity(), "content-type": "audio/mp4" }, 403],
    [{ ...headers, "content-type": "text/plain" }, 415],
  ] as const) {
    assert.equal(
      (await fetch(`${base}/api/dictation`, { method: "POST", headers: requestHeaders, body: "audio" })).status,
      expected,
      JSON.stringify(requestHeaders),
    );
  }
  for (const user of ["alice", "bob"]) {
    const capability = await fetch(`${base}/api/dictation`, { headers: identity(user) });
    assert.deepEqual(await capability.json(), { enabled: true, provider: "OpenAI" });
    assert.equal(capability.headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(await (await fetch(`${base}/api/dictation`, { headers: impersonating })).json(), {
    enabled: false,
    provider: null,
  });
});

test("without an OpenAI key nobody gets dictation or voice", async () => {
  assert.deepEqual(await (await fetch(`${keyless}/api/dictation`, { headers: identity() })).json(), {
    enabled: false,
    provider: null,
  });
  assert.deepEqual(await (await fetch(`${keyless}/api/voice`, { headers: identity() })).json(), {
    enabled: false,
  });
  const dictation = await fetch(`${keyless}/api/dictation`, { method: "POST", headers, body: "audio" });
  assert.deepEqual(
    [dictation.status, ((await dictation.json()) as { error?: string }).error],
    [404, "dictation_disabled"],
  );
  const voice = await fetch(`${keyless}/api/voice/sessions`, {
    method: "POST",
    headers: { ...identity(), origin, "content-type": "application/json" },
    body: offer,
  });
  assert.deepEqual([voice.status, ((await voice.json()) as { error?: string }).error], [404, "voice_disabled"]);
});

test("dictation uploads the whole recording to OpenAI and removes its spool file", async (t) => {
  routeOpenAIToStub(t);
  const before = await spooled();
  const audio = new Uint8Array(30 * 1024 * 1024).map((_, i) => (i * 31) & 255);
  let received = "";
  openai = (req, res) => {
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"]! } })
        .formData()
        .then(async (form) => {
          const file = form.get("file") as File;
          received = hash.update(Buffer.from(await file.arrayBuffer())).digest("hex");
          assert.equal(form.get("model"), "gpt-transcribe");
          assert.equal(file.type, "audio/mp4");
          reply(200, { text: " long recording " })(req, res);
        });
    });
  };
  const response = await fetch(`${base}/api/dictation`, { method: "POST", headers, body: audio });
  assert.deepEqual(await response.json(), { text: "long recording" });
  assert.equal(received, createHash("sha256").update(audio).digest("hex"));
  assert.deepEqual(await spooled(), before);
});

test("dictation survives OpenAI answering before reading the upload", async (t) => {
  routeOpenAIToStub(t);
  openai = reply(429, { error: { code: "rate_limit_exceeded" } }, { "retry-after": "7" });
  const response = await fetch(`${base}/api/dictation`, {
    method: "POST",
    headers,
    body: new Uint8Array(5 * 1024 * 1024),
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "7");
  assert.equal((await fetch(`${base}/api/dictation`, { headers: identity() })).status, 200);
});

test("dictation maps OpenAI errors by code", async (t) => {
  routeOpenAIToStub(t);
  const post = async (): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}/api/dictation`, { method: "POST", headers, body: "audio" });
    return {
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      ...((await response.json()) as Record<string, unknown>),
    };
  };
  const cases: [number, string, Record<string, string>, Record<string, unknown>][] = [
    [
      429,
      "rate_limit_exceeded",
      { "retry-after": "12" },
      { status: 429, retryAfter: "12", error: "provider_rate_limit" },
    ],
    [429, "rate_limit_exceeded", {}, { retryAfter: null, error: "provider_rate_limit" }],
    [429, "rate_limit_exceeded", { "retry-after": "" }, { retryAfter: null }],
    [429, "rate_limit_exceeded", { "retry-after": "1e3" }, { retryAfter: null }],
    [429, "rate_limit_exceeded", { "retry-after": "-5" }, { retryAfter: null }],
    [429, "rate_limit_exceeded", { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" }, { retryAfter: null }],
    [429, "rate_limit_exceeded", { "retry-after": "99999" }, { retryAfter: "3600" }],
    [429, "insufficient_quota", {}, { status: 503, error: "dictation_unavailable" }],
    [413, "file_too_large", {}, { status: 413, error: "audio_too_large" }],
    [400, "unsupported_format", {}, { status: 400, error: "invalid_audio" }],
    [400, "invalid_value", {}, { status: 502, error: "dictation_rejected" }],
    [400, "invalid_parameter", {}, { status: 502, error: "dictation_rejected" }],
    [401, "invalid_api_key", {}, { status: 502, error: "dictation_rejected" }],
    [409, "conflict", {}, { status: 503, error: "dictation_unavailable" }],
    [302, "redirect", { location: "https://elsewhere.test/" }, { status: 503, error: "dictation_unavailable" }],
    [500, "server_error", {}, { status: 503, error: "dictation_unavailable" }],
  ];
  for (const [status, code, providerHeaders, expected] of cases) {
    openai = reply(status, { error: { code, message: "x".repeat(1000) } }, providerHeaders);
    const result = await post();
    for (const [key, value] of Object.entries(expected))
      assert.equal(result[key], value, `${status} ${code} ${JSON.stringify(providerHeaders)}: ${key}`);
  }
  openai = reply(400, { error: { code: "invalid_value", param: "file" } });
  assert.equal((await post()).error, "invalid_audio");
});

test("dictation reports storage failures as unavailable instead of hanging", async (t) => {
  routeOpenAIToStub(t);
  const actual = fs.createWriteStream;
  t.mock.method(fs, "createWriteStream", (path: string, options: object) => {
    actual(path, options).destroy();
    return new Writable({
      write(_chunk, _encoding, done) {
        done(Object.assign(new Error("no space left on device"), { code: "ENOSPC", syscall: "write" }));
      },
    });
  });
  const response = await fetch(`${base}/api/dictation`, {
    method: "POST",
    headers,
    body: new Uint8Array(256 * 1024),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { error?: string }).error, "dictation_unavailable");
  assert.deepEqual(await spooled(), new Set());
});

test("startup sweep removes only stale spool files", async () => {
  await mkdir(spoolDir, { recursive: true });
  const stale = join(spoolDir, "stale-test");
  const fresh = join(spoolDir, "fresh-test");
  await writeFile(stale, "old");
  await writeFile(fresh, "new");
  const old = new Date(Date.now() - 2 * 3_600_000);
  await utimes(stale, old, old);
  await sweepDictationSpool();
  await assert.rejects(stat(stale));
  assert.ok(await stat(fresh));
  await sweepDictationSpool(Date.now() + 2 * 3_600_000);
  assert.deepEqual(await spooled(), new Set());
});

test("empty and interrupted uploads never reach OpenAI or leave spool files", async (t) => {
  routeOpenAIToStub(t);
  const before = await spooled();
  let calls = 0;
  openai = (req, res) => {
    calls++;
    reply(200, { text: "unexpected" })(req, res);
  };
  assert.equal(
    ((await (await fetch(`${base}/api/dictation`, { method: "POST", headers, body: "" })).json()) as { error?: string })
      .error,
    "empty_audio",
  );
  const controller = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new Uint8Array(64 * 1024));
      setTimeout(() => controller.abort(), 100);
    },
  });
  await assert.rejects(
    fetch(`${base}/api/dictation`, {
      method: "POST",
      headers,
      body,
      duplex: "half",
      signal: controller.signal,
    } as RequestInit),
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(calls, 0);
  assert.deepEqual(await spooled(), before);
});

test("dictation returns only transcript text and sanitizes provider failures", async (t) => {
  const actualFetch = globalThis.fetch;
  let failure = false;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/audio/transcriptions") return actualFetch(input, init);
    if (failure) return new Response("secret details", { status: 401 });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer voice-test-key");
    return Response.json({ text: "Review this draft.", token: "must not leak" });
  });
  const result = await fetch(`${base}/api/dictation`, { method: "POST", headers, body: "audio" });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { text: "Review this draft." });
  const native = await fetch(`${base}/api/dictation`, {
    method: "POST",
    headers: { ...identity(), "content-type": "audio/mp4", origin, "x-qm-client": "ios" },
    body: "audio",
  });
  assert.equal(native.status, 200);
  failure = true;
  const rejected = await fetch(`${base}/api/dictation`, { method: "POST", headers, body: "audio" });
  assert.equal(rejected.status, 502);
  assert.equal((await rejected.text()).includes("secret details"), false);
});

test("disconnecting a dictation request cancels its provider request", async (t) => {
  const actualFetch = globalThis.fetch;
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/audio/transcriptions") return actualFetch(input, init);
    started.resolve();
    return new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener(
        "abort",
        () => {
          cancelled.resolve();
          reject(new Error("cancelled"));
        },
        { once: true },
      );
    });
  });
  const controller = new AbortController();
  const result = fetch(`${base}/api/dictation`, { method: "POST", headers, body: "audio", signal: controller.signal });
  const rejected = assert.rejects(result);
  await started.promise;
  controller.abort();
  await Promise.all([rejected, cancelled.promise]);
});

test("desktop control requires web_voice and negotiates Realtime without chat context", async (t) => {
  routeOpenAIToStub(t);
  const connect = (headers = voiceHeaders) =>
    fetch(`${base}/api/voice/control`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sdp: "v=0\r\no=offer", briefing: "private" }),
    });
  assert.equal((await connect({ ...voiceHeaders, ...impersonating })).status, 404);
  const native = { ...voiceHeaders, ...identity("bob"), "x-qm-client": "ios" };
  assert.equal((await connect(native)).status, 404);
  assert.equal((await connect({ ...voiceHeaders, origin: "https://elsewhere.example" })).status, 403);
  openai = async (req, res) => {
    assert.equal(req.url, "/v1/realtime/calls");
    assert.equal(req.headers["openai-safety-identifier"]?.length, 64);
    assert.equal(req.headers.authorization, "Bearer voice-test-key");
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const form = await new Response(Buffer.concat(parts), {
      headers: { "content-type": req.headers["content-type"]! },
    }).formData();
    assert.equal(form.get("sdp"), "v=0\r\no=offer");
    const session = JSON.parse(String(form.get("session")));
    assert.equal(session.model, "gpt-realtime-2.1");
    assert.equal(session.audio.input.turn_detection.create_response, false);
    assert.equal(JSON.stringify(session).includes("private"), false);
    res.end("v=0\r\no=answer");
  };
  const result = await connect();
  assert.equal(result.status, 201);
  assert.deepEqual(await result.json(), { sdp: "v=0\r\no=answer" });
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void logged.push(String(line)));
  openai = reply(
    400,
    {
      error: { type: "invalid_request_error", code: "invalid_sdp", param: "sdp", message: "a=ice-pwd:private-example" },
    },
    { "x-request-id": "req_offer" },
  );
  const rejected = await connect();
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: "voice_rejected",
    message: "OpenAI rejected the request. Retrying will not help.",
  });
  const log = logged.join("\n");
  for (const detail of ["req_offer", "invalid_request_error", "invalid_sdp", "bodySha256", "redacted"])
    assert.ok(log.includes(detail));
  assert.ok(!log.includes("private-example"));
  openai = reply(400, { error: { code: "missing_required_parameter", param: "session.model" } });
  assert.equal((await connect()).status, 502);
  assert.ok(logged.some((line) => line.includes("missing_required_parameter") && line.includes("session.model")));
  openai = reply(200, {});
  assert.equal((await connect()).status, 503);
});

test("provider network failures log their cause chain", async (t) => {
  const actualFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/audio/transcriptions") return actualFetch(input, init);
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
  });
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void logged.push(String(line)));
  const result = await fetch(`${base}/api/dictation`, { method: "POST", headers, body: "audio" });
  assert.equal(result.status, 503);
  const line = logged.find(
    (entry) => entry.startsWith("[voice] dictation_provider:") && entry.includes('"aborted":false'),
  );
  assert.match(line ?? "", /fetch failed <- .*ECONNRESET.*socket hang up/);
  assert.match(line ?? "", /"path":"audio\/transcriptions"/);
});

test("voice sessions authenticate and refuse foreign origins and impersonation before spending", async () => {
  assert.equal((await fetch(`${base}/api/voice/sessions`, { method: "POST", body: offer })).status, 401);
  for (const [requestHeaders, expected] of [
    [{ ...voiceHeaders, origin: "https://evil.test" }, 403],
    [{ ...voiceHeaders, origin: "null" }, 403],
    [{ ...voiceHeaders, ...impersonating }, 404],
  ] as const) {
    const response = await fetch(`${base}/api/voice/sessions`, {
      method: "POST",
      headers: requestHeaders,
      body: offer,
    });
    assert.equal(response.status, expected, JSON.stringify(requestHeaders));
  }
  const capability = await fetch(`${base}/api/voice`, { headers: identity("bob") });
  assert.deepEqual(await capability.json(), {
    enabled: true,
    provider: "OpenAI",
    voice: "marin",
    voices: LIVE_VOICES,
    prompts: VOICE_PROMPTS,
  });
  assert.equal(capability.headers.get("cache-control"), "no-store");
});

test("voice rejects invalid and oversized offers", async () => {
  for (const body of ["{", "null", "[]", "{}", JSON.stringify({ sdp: "bad" })]) {
    const response = await fetch(`${base}/api/voice/sessions`, { method: "POST", headers: voiceHeaders, body });
    assert.equal(response.status, 400, body);
  }
  const large = await fetch(`${base}/api/voice/sessions`, {
    method: "POST",
    headers: voiceHeaders,
    body: JSON.stringify({ sdp: "v=0" + "x".repeat(70_000) }),
  });
  assert.equal(large.status, 413);
});

test("native voice works without web_voice and relays only a sanitized SDP result", async (t) => {
  const actualFetch = globalThis.fetch;
  let providerCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/live/sessions") return actualFetch(input, init);
    providerCalls++;
    return Response.json({
      session: { id: "live_route" },
      transport: { type: "webrtc", sdp: "v=0\r\no=answer" },
      api_key: "must-not-leak",
    });
  });
  const response = await fetch(`${base}/api/voice/sessions`, {
    method: "POST",
    headers: { ...voiceHeaders, ...identity("bob"), "x-qm-client": "ios" },
    body: offer,
  });
  assert.equal(response.status, 201);
  assert.equal(providerCalls, 1);
  assert.deepEqual(await response.json(), {
    session: { id: "live_route" },
    transport: { type: "webrtc", sdp: "v=0\r\no=answer" },
  });
});

test("without a key, a federated credential enables voice and signs its provider requests", async (t) => {
  const federated = await serve({ openaiFederatedCredential: async () => "federated-token", uiState });
  const actualFetch = globalThis.fetch;
  let authorization: string | null = null;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/live/sessions") return actualFetch(input, init);
    authorization = new Headers(init?.headers).get("authorization");
    return Response.json({ session: { id: "live_federated" }, transport: { type: "webrtc", sdp: "v=0\r\no=answer" } });
  });
  assert.deepEqual(await (await fetch(`${federated}/api/dictation`, { headers: identity() })).json(), {
    enabled: true,
    provider: "OpenAI",
  });
  const response = await fetch(`${federated}/api/voice/sessions`, {
    method: "POST",
    headers: voiceHeaders,
    body: offer,
  });
  assert.equal(response.status, 201);
  assert.equal(authorization, "Bearer federated-token");
});

test("a signed caller's voice body is buffered and covered by its signature", async () => {
  const path = "/v1/web/voice/sessions";
  const signed = (body: string) => signedHeaders("voice-route-signing-secret-0123456789", "POST", path, body);
  const forged = await fetch(`${base}${path}`, { method: "POST", headers: signed("{}"), body: offer });
  assert.equal(forged.status, 401);
  const matching = await fetch(`${base}${path}`, { method: "POST", headers: signed(offer), body: offer });
  assert.deepEqual([matching.status, await matching.json()], [400, { error: "invalid_offer" }]);
});

test("a chosen voice is validated, remembered per person, and used for new sessions", async (t) => {
  const put = (user: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(`${base}/api/voice`, {
      method: "PUT",
      headers: { ...identity(user), "content-type": "application/json", origin, ...extra },
      body: JSON.stringify(body),
    });
  for (const body of [{}, { voice: "nova" }, { voice: 3 }, { voice: "__proto__" }]) {
    const response = await put("carol", body);
    assert.deepEqual([response.status, await response.json()], [400, { error: "invalid_voice" }], JSON.stringify(body));
  }
  assert.equal((await put("carol", { voice: "vesper" }, { origin: "https://evil.test" })).status, 403);
  assert.equal((await put("carol", { voice: "vesper" }, impersonating)).status, 404);
  const chosen = await put("carol", { voice: "vesper" });
  assert.deepEqual([chosen.status, await chosen.json()], [200, { voice: "vesper" }]);
  const settings = (await (await fetch(`${base}/api/voice`, { headers: identity("carol") })).json()) as {
    voice: string;
  };
  assert.equal(settings.voice, "vesper");
  const other = (await (await fetch(`${base}/api/voice`, { headers: identity("dave") })).json()) as { voice: string };
  assert.equal(other.voice, "marin");

  const actualFetch = globalThis.fetch;
  const voices: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== "https://api.openai.com/v1/live/sessions") return actualFetch(input, init);
    voices.push(
      (JSON.parse(String(init?.body)) as { session: { audio: { output?: { voice?: string } } } }).session.audio.output
        ?.voice,
    );
    return Response.json({ session: { id: "live_voice" }, transport: { type: "webrtc", sdp: "v=0\r\no=answer" } });
  });
  for (const user of ["carol", "dave"]) {
    const response = await fetch(`${base}/api/voice/sessions`, {
      method: "POST",
      headers: { ...voiceHeaders, ...identity(user) },
      body: offer,
    });
    assert.equal(response.status, 201);
  }
  assert.deepEqual(voices, ["vesper", "marin"]);
});

test("each person picks Talk to QM and dictation models from the supported ones the provider offers", async (t) => {
  const actualFetch = globalThis.fetch;
  const used: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.openai.com/v1/models")
      return Response.json({
        data: ["gpt-live-1", "gpt-live-1.1", "gpt-transcribe", "whisper-1", "gpt-9"].map((id) => ({ id })),
      });
    if (url === "https://api.openai.com/v1/audio/transcriptions") {
      used.push((await new Response(init?.body, { headers: init?.headers }).formData()).get("model"));
      return Response.json({ text: "hi" });
    }
    if (url !== "https://api.openai.com/v1/live/sessions") return actualFetch(input, init);
    used.push((JSON.parse(String(init?.body)) as { session: { model: string } }).session.model);
    return Response.json({ session: { id: "live_model" }, transport: { type: "webrtc", sdp: "v=0\r\no=answer" } });
  });
  const models = (user: string, body?: unknown) => audioModels(base, user, body);
  const live = LIVE_MODELS.map((model) => ({ ...model, provider: "OpenAI" }));
  const offered = DICTATION_MODELS.filter(({ id }) => id === "gpt-transcribe" || id === "whisper-1").map((model) => ({
    ...model,
    provider: "OpenAI",
  }));
  const fresh = {
    live: { model: "gpt-live-1", models: live },
    dictation: { model: "gpt-transcribe", models: offered },
  };
  assert.deepEqual(await models("erin"), [200, fresh]);
  for (const body of [{ live: "gpt-9" }, { live: "gpt-live-1.1", dictation: "gpt-live-1.1" }, { voice: "vesper" }])
    assert.deepEqual(await models("erin", body), [400, { error: "invalid_model" }], JSON.stringify(body));
  const picked = { live: "gpt-live-1.1", dictation: "whisper-1" };
  assert.deepEqual(await models("erin", picked), [200, picked]);
  for (const user of ["erin", "frank"]) {
    const who = identity(user);
    await fetch(`${base}/api/voice/sessions`, { method: "POST", headers: { ...voiceHeaders, ...who }, body: offer });
    await fetch(`${base}/api/dictation`, { method: "POST", headers: { ...headers, ...who }, body: "audio" });
  }
  assert.deepEqual(used, ["gpt-live-1.1", "whisper-1", "gpt-live-1", "gpt-transcribe"]);
  const saved = {
    live: { model: "gpt-live-1.1", models: live },
    dictation: { model: "whisper-1", models: offered },
  };
  assert.deepEqual(await models("erin"), [200, saved]);
});

async function audioModels(server: string, user: string, body?: unknown): Promise<[number, any]> {
  const response = await fetch(`${server}/api/audio-models`, {
    method: body ? "PUT" : "GET",
    headers: { ...identity(user), "content-type": "application/json", origin },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return [response.status, await response.json()];
}
const both = await serve({
  openaiApiKey: "voice-test-key",
  modelCredentials: savedKeys({ elevenlabs: "eleven-key" }),
  uiState,
});
const elevenOnly = await serve({ modelCredentials: savedKeys({ elevenlabs: "eleven-key" }), uiState });
const dictate = async (server: string, user: string, query = "") => {
  const init = { method: "POST", headers: { ...headers, ...identity(user) }, body: "audio" };
  const response = await fetch(`${server}/api/dictation${query}`, init);
  const body = (await response.json()) as { text?: string; error?: string; message?: string };
  return { status: response.status, retryAfter: response.headers.get("retry-after"), ...body };
};

test("a person can pick an ElevenLabs model, and only their dictation goes to ElevenLabs", async (t) => {
  const uploads: unknown[] = [];
  openai = async (req, res) => {
    if (req.url === "/v1/models") return reply(500, {})(req, res);
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const type = { headers: { "content-type": req.headers["content-type"]! } };
    const form = await new Response(Buffer.concat(parts), type).formData();
    const file = form.get("file") as File;
    form.delete("file");
    uploads.push([
      req.url,
      req.headers["xi-api-key"],
      Object.fromEntries(form),
      file.name,
      file.type,
      await file.text(),
    ]);
    reply(200, { text: " Ship it ", words: [], transcription_id: "must-not-leak" })(req, res);
  };
  routeOpenAIToStub(t, "https://api.elevenlabs.io");
  routeOpenAIToStub(t);
  const scribe = [
    { id: "scribe_v3", name: "Scribe v3", description: "Most accurate", provider: "ElevenLabs" },
    { id: "scribe_v2", name: "Scribe v2", description: "Earlier model", provider: "ElevenLabs" },
  ];
  assert.deepEqual((await audioModels(both, "gina"))[1].dictation, { model: "gpt-transcribe", models: scribe });
  for (const body of [{ dictation: "scribe_v9" }, { live: "scribe_v3" }])
    assert.deepEqual(await audioModels(both, "gina", body), [400, { error: "invalid_model" }]);
  assert.deepEqual(await audioModels(both, "gina", { dictation: "scribe_v2" }), [200, { dictation: "scribe_v2" }]);
  assert.deepEqual(await dictate(both, "gina"), { status: 200, retryAfter: null, text: "Ship it" });
  await dictate(both, "hugo");
  const fields = { model_id: "scribe_v2", tag_audio_events: "false", timestamps_granularity: "none" };
  assert.deepEqual(uploads, [
    ["/v1/speech-to-text", "eleven-key", fields, "dictation.m4a", "audio/mp4", "audio"],
    ["/v1/audio/transcriptions", undefined, { model: "gpt-transcribe" }, "dictation.m4a", "audio/mp4", "audio"],
  ]);
  const capability = await fetch(`${both}/api/dictation`, { headers: identity("gina") });
  assert.deepEqual(await capability.json(), { enabled: true, provider: "ElevenLabs" });
});

test("ElevenLabs failures name ElevenLabs, say whether retrying helps and keep the key out of the log", async (t) => {
  routeOpenAIToStub(t, "https://api.elevenlabs.io");
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void logged.push(String(line)));
  const rejected = { status: 502, error: "dictation_rejected" };
  const cases: [number, unknown, Record<string, unknown>][] = [
    [401, { type: "authentication_error", code: "invalid_api_key", request_id: "req_eleven" }, rejected],
    [402, { type: "payment_required", code: "insufficient_credits" }, rejected],
    [403, { type: "authorization_error", code: "insufficient_permissions" }, rejected],
    [404, { type: "not_found", code: "model_not_found" }, rejected],
    [422, [{ loc: ["body", "model_id"], msg: "Field required", type: "missing" }], rejected],
    [429, { code: "concurrent_limit_exceeded" }, { status: 429, retryAfter: "4", error: "provider_rate_limit" }],
    [400, { code: "request_too_large" }, { status: 413, error: "audio_too_large" }],
    [400, { code: "invalid_audio" }, { status: 400, error: "invalid_audio" }],
    [500, { code: "internal_error" }, { status: 503, error: "dictation_unavailable" }],
  ];
  for (const [status, detail, expected] of cases) {
    openai = reply(status, { detail }, { "retry-after": "4" });
    const result = await dictate(elevenOnly, "ivy");
    assert.deepEqual({ ...result, ...expected }, result, String(status));
    if (status < 500) assert.match(result.message!, /^ElevenLabs /);
  }
  assert.ok(logged.some((line) => line.includes("req_eleven") && line.includes("invalid_api_key")));
  assert.ok(!logged.join().includes("eleven-key"));
});

test("a workspace offers only the voice features and models its keys cover", async (t) => {
  routeOpenAIToStub(t);
  await audioModels(both, "kai", { dictation: "scribe_v3" });
  let model: unknown;
  openai = async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    model = Buffer.concat(parts).includes("gpt-transcribe");
    reply(200, { text: "hi" })(req, res);
  };
  assert.equal((await dictate(base, "kai")).status, 200);
  assert.equal(model, true);
  assert.deepEqual(await audioModels(base, "kai", { dictation: "scribe_v3" }), [400, { error: "invalid_model" }]);
  const [, only] = await audioModels(elevenOnly, "lena");
  assert.deepEqual([only.live, only.dictation.model], [{ model: null, models: [] }, "scribe_v3"]);
  assert.deepEqual(await (await fetch(`${elevenOnly}/api/voice`, { headers: identity() })).json(), { enabled: false });
  const session = { method: "POST", headers: voiceHeaders, body: offer };
  assert.equal((await fetch(`${elevenOnly}/api/voice/sessions`, session)).status, 404);
});

test("audio is refused before it reaches a provider the person has not agreed to", async (t) => {
  routeOpenAIToStub(t, "https://api.elevenlabs.io");
  routeOpenAIToStub(t);
  let calls = 0;
  openai = (req, res) => {
    calls++;
    reply(200, { text: "hi" })(req, res);
  };
  for (const agreed of ["", "OpenAI"]) {
    const refused = await dictate(elevenOnly, "mia", `?recipients=${agreed}`);
    assert.deepEqual([refused.status, refused.error], [409, "recipient_not_agreed"]);
    assert.match(refused.message!, /ElevenLabs/);
  }
  const session = { method: "POST", headers: voiceHeaders, body: offer };
  assert.equal((await fetch(`${both}/api/voice/sessions?recipients=ElevenLabs`, session)).status, 409);
  assert.equal(calls, 0);
  assert.equal((await dictate(elevenOnly, "mia", "?recipients=OpenAI,ElevenLabs")).status, 200);
  assert.equal(calls, 1);
});

test("a phone's end-of-call report reaches the server log with only its known fields", async (t) => {
  const logged = t.mock.method(console, "info", () => undefined);
  const send = (body: unknown, who: Record<string, string> = identity()) =>
    fetch(`${base}/api/voice/reports`, {
      method: "POST",
      headers: { ...voiceHeaders, ...who },
      body: JSON.stringify(body),
    });
  const events = [{ at: 12.5, kind: "network", value: "cellular" }];
  const report = { outcome: "failed", reason: "Voice connection lost.", seconds: 14.1, sessions: ["live_1"], events };
  assert.equal((await send({ ...report, transcript: "private words" })).status, 200);
  assert.equal((await send({ outcome: "failed" })).status, 400);
  assert.equal((await send(report, impersonating)).status, 404);
  const lines = logged.mock.calls
    .map((call) => String((call.arguments as unknown[])[0]))
    .filter((line) => line.startsWith("[voice] call report"));
  assert.deepEqual(lines, [`[voice] call report ${JSON.stringify({ user: "alice", ...report })}`]);
});
