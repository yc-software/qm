import assert from "node:assert/strict";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { CODEX_SUBSCRIPTION_PROVIDER, getRequiredModel } from "../src/model/pi-models.ts";
import { buildModelRuntime } from "../src/model/model-runtime.ts";
import { providerTurnError } from "../src/model/provider-error.ts";

const subscriptionToken = `e30.${Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } }),
).toString("base64url")}.test`;

test("a derived ChatGPT access token authenticates pi-ai's oauth-only codex provider for its own runtime only", async () => {
  const runtime = await buildModelRuntime({ [CODEX_SUBSCRIPTION_PROVIDER]: subscriptionToken });
  assert.equal(runtime.hasConfiguredAuth(CODEX_SUBSCRIPTION_PROVIDER), true);
  assert.equal((await runtime.getAuth(CODEX_SUBSCRIPTION_PROVIDER))?.auth.apiKey, subscriptionToken);
  const metered = await buildModelRuntime({ openai: "sk-metered-test-key" });
  assert.equal(metered.hasConfiguredAuth(CODEX_SUBSCRIPTION_PROVIDER), false);
  assert.equal(await metered.getAuth(CODEX_SUBSCRIPTION_PROVIDER), undefined);
});

test("codex subscription requests reach chatgpt.com with the bare model id on both streaming paths", async (t) => {
  const runtime = await buildModelRuntime({ [CODEX_SUBSCRIPTION_PROVIDER]: subscriptionToken });
  const fetched = t.mock.method(globalThis, "fetch", async () => Response.json({ error: {} }, { status: 400 }));
  for (const method of ["stream", "streamSimple"] as const) {
    const messages = [{ role: "user" as const, content: "hello", timestamp: 0 }];
    const options = { transport: "sse", maxRetries: 0 } as const;
    const response = await runtime[method](getRequiredModel("codex/gpt-5.6-sol"), { messages }, options).result();
    assert.ok(fetched.mock.callCount(), `${method} must reach the provider request: ${response.errorMessage}`);
    const [url, init] = fetched.mock.calls.at(-1)!.arguments as unknown as [string, RequestInit];
    assert.match(url, /^https:\/\/chatgpt\.com\/backend-api\//);
    const encoded = new Headers(init.headers).get("content-encoding") === "zstd";
    const text = encoded ? zstdDecompressSync(init.body as Uint8Array).toString() : String(init.body);
    assert.equal(JSON.parse(text).model, "gpt-5.6-sol", `${method} must send the provider's own model id`);
    assert.equal(response.model, "codex/gpt-5.6-sol", `${method} keeps QM's namespaced id on the assistant message`);
  }
});

test("a used-up ChatGPT plan reported over the websocket is an account failure, not a glitch to retry", async (t) => {
  const data = JSON.stringify({ type: "error", error: { type: "usage_limit_reached", message: "The limit" } });
  const socket = Object.assign(new EventTarget(), {
    readyState: 1,
    close() {},
    send: () => setImmediate(() => socket.dispatchEvent(new MessageEvent("message", { data }))),
  });
  t.mock.method(globalThis, "WebSocket", function () {
    setImmediate(() => socket.dispatchEvent(new Event("open")));
    return socket;
  });
  const runtime = await buildModelRuntime({ [CODEX_SUBSCRIPTION_PROVIDER]: subscriptionToken });
  const failed = await runtime.streamSimple(getRequiredModel("codex/gpt-5.6-sol"), { messages: [] }).result();
  const { code, retryable } = providerTurnError(failed);
  assert.deepEqual([code, retryable], ["account", false]);
});
