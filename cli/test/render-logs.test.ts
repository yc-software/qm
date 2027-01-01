import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { renderDeploymentLayerTransport } from "../src/backends/render.ts";
import { streamRenderLogs } from "../src/render-api.ts";
import { deployedRender, deployment, fakeRender } from "./render-fixture.ts";

test("Render reports status, logs, and signed layer health from saved IDs", async (t) => {
  const { d, c } = fakeRender(t, true);
  mkdirSync(d.ctx.sandboxDir);
  await d.backend.up({ dryRun: false });
  await d.backend.status();
  await d.backend.logs("core", { follow: false, tail: 10 });
  await d.backend.checkLive!();
  const layerCalls = c.calls.filter((call) => call.path === "/v1/deployment-layer");
  assert.deepEqual(
    layerCalls.map((call) => call.method),
    ["PUT", "GET"],
  );
  assert.ok(layerCalls.every((call) => call.url.origin === "https://acme-core-assigned.onrender.com"));
  assert.equal(d.ctx.config.publicUrl, "https://acme-core-assigned.onrender.com");
  const logCalls = c.calls.filter((call) => call.path === "/logs");
  assert.ok(logCalls.some((call) => call.url.searchParams.get("resource") === "srv-acme-core"));
  for (const call of logCalls) {
    const startTime = call.url.searchParams.get("startTime");
    assert.ok(
      startTime === null || Date.parse(startTime) >= Date.now() - 30 * 24 * 60 * 60_000,
      `Render rejects log queries that start more than 30 days ago: ${call.url.search}`,
    );
  }
  assert.deepEqual(c.calls.find((call) => call.path === "/services/srv-acme-core/jobs")?.body, {
    startCommand:
      "env PORT=8080 timeout -s TERM -k 30 1200 node src/deployment/postdeploy-smoke.ts session http://acme-core-assigned:8080",
  });
});

function logSubscription(t: TestContext, onConnect: (url: URL, options: WebSocketInit) => void) {
  const socket = Object.assign(new EventTarget(), { binaryType: "blob", close: t.mock.fn() });
  t.mock.method(globalThis, "WebSocket", function (url: string | URL, options: WebSocketInit) {
    queueMicrotask(() => {
      socket.dispatchEvent(new Event("open"));
      onConnect(new URL(url), options);
    });
    return socket;
  });
  return socket;
}

test("Render prints a paginated tail in time order and follows logs through one subscription", async (t) => {
  const { d, c } = await deployedRender(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const entries = Array.from({ length: 101 }, (_, i) => ({
    timestamp: new Date(Date.now() - 100_000 + i).toISOString(),
    message: `line ${i}`,
  }));
  entries[0]!.timestamp = `${entries[50]!.timestamp.slice(0, -1)}000001Z`;
  entries[52]!.timestamp = entries[51]!.timestamp;
  const requests: URL[] = [];
  c.intercept = ({ path, url }) => {
    if (path !== "/logs") return;
    requests.push(url);
    return Response.json({
      logs: requests.length === 1 ? entries.slice(1) : entries.slice(0, 1),
      hasMore: requests.length === 1,
      nextStartTime: new Date(Date.now() - 60 * 60_000).toISOString(),
      nextEndTime: entries[0]!.timestamp,
    });
  };
  const socket = logSubscription(t, (url, options) => {
    assert.equal(url.origin, "wss://api.render.com");
    assert.equal(url.pathname, "/v1/logs/subscribe");
    assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${"e".repeat(64)}`);
    assert.deepEqual(url.searchParams.getAll("resource"), ["srv-acme-core"]);
    assert.equal(url.searchParams.get("ownerId"), "tea-acme");
    assert.equal(url.searchParams.get("direction"), "forward");
    assert.equal(url.searchParams.get("endTime"), null);
    assert.equal(url.searchParams.get("limit"), null);
    const start = url.searchParams.get("startTime")!;
    const end = requests[0]!.searchParams.get("endTime")!;
    assert.equal(start, end);
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ timestamp: start, message: "live" }) }));
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: new TextEncoder().encode(JSON.stringify({ timestamp: start, message: "binary" })).buffer,
      }),
    );
    socket.dispatchEvent(Object.assign(new Event("close"), { code: 1011, reason: "service restart" }));
  });
  await assert.rejects(
    async () => d.backend.logs("core", { follow: true, tail: 101 }),
    /closed \(1011\): service restart/,
  );
  const ordered = [...entries.slice(1, 51), entries[0]!, ...entries.slice(51)];
  assert.deepEqual(
    lines.slice(0, 101),
    ordered.map((entry) => `${entry.timestamp} ${entry.message}`),
  );
  assert.ok(lines[101]!.endsWith(" live"));
  assert.ok(lines[102]!.endsWith(" binary"));
  assert.equal(lines.length, 103);
  assert.deepEqual(
    requests.map((url) => url.searchParams.get("limit")),
    ["100", "1"],
  );
  assert.equal(socket.close.mock.callCount(), 1);
});

for (const [failure, expected] of [
  ["connection", /HTTP upgrade failed/],
  ["invalid JSON", SyntaxError],
  ["invalid log", /invalid log/],
] as const) {
  test(`Render log subscriptions report ${failure} failures and close the connection`, async (t) => {
    const failureCause = new Error("HTTP upgrade failed");
    const socket = logSubscription(t, () => {
      socket.dispatchEvent(
        failure === "connection"
          ? Object.assign(new Event("error"), { error: failureCause, message: failureCause.message })
          : new MessageEvent("message", { data: failure === "invalid JSON" ? "{" : "{}" }),
      );
    });
    const output: string[] = [];
    await assert.rejects(
      streamRenderLogs("test-key", new URLSearchParams(), (log) => output.push(log.message)),
      expected,
    );
    assert.deepEqual(output, []);
    assert.equal(socket.close.mock.callCount(), 1);
  });
}

test("Render layer transport rejects missing or invalid core URLs before sending a request", async (t) => {
  const d = deployment(t);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response("ok");
  });
  for (const apiUrl of [
    undefined,
    "http://core.onrender.com",
    "https://user:password@core.onrender.com",
    "https://core.onrender.com:8443",
    "https://core.onrender.com/path",
    "https://core.onrender.com?query=value",
    "https://core.onrender.com#fragment",
  ]) {
    d.ctx.config.apiUrl = apiUrl;
    await assert.rejects(
      () =>
        renderDeploymentLayerTransport({
          config: d.ctx.config,
          configDir: d.ctx.configDir,
          method: "GET",
          body: "",
        }),
      /Render requires apiUrl|Render deployment-layer URL must be/,
    );
  }
  assert.equal(requests, 0);
});
