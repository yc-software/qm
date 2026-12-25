import { ClientError, SandboxEndedError, SandboxSnapshotNotFoundError } from "@renderinc/sdk";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSdkRenderClient, RENDER_SCRIPT_DIR } from "../src/sandbox/render-client.ts";
import { createFakeRender, serveFakeRenderApi } from "./support/fake-render.ts";

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SPOOLED = new RegExp(
  [
    `^${literal("sh -c 's=$(date +%s); $(command -v setsid) timeout -k 5 ")}(\\d+)${literal(" sh '\\''")}`,
    `(${literal(RENDER_SCRIPT_DIR)}/[0-9a-f-]{36}\\.sh)`,
    literal("'\\'' & p=$!; wait $p; rc=$?; if [ $rc -eq 124 ] || [ $rc -eq 137 ]; then [ $(($(date +%s) - s)) -lt "),
    `\\1${literal(" ] || kill -s KILL -- -$p 2>/dev/null; fi; exit $rc'")}$`,
  ].join(""),
);
const cleanup = (path: string): string =>
  `rm -f '${path}'; find '${RENDER_SCRIPT_DIR}' -type f -mmin +5 -delete 2>/dev/null\n`;

function fakeStream(t: import("node:test").TestContext, stream: string) {
  const sent: Array<{ path: string; body: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = await request.text();
    sent.push({ path: url.pathname, body });
    if (url.pathname.endsWith("/files/upload/token"))
      return Response.json({ uri: "https://sandbox.example/files", method: "PUT", token: "file-secret" });
    if (url.pathname.endsWith("/runs/stream/token"))
      return Response.json({
        uri: "https://sandbox.example/stream",
        method: "POST",
        token: "stream-secret",
        executionId: "exe-test",
      });
    if (url.pathname === "/files") return new Response(null, { status: 204 });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  return sent;
}

const sandbox = {
  id: "sbx-test",
  status: "running",
  plan: "standard",
  networkPolicy: { type: "allow-all" },
  region: "oregon",
  timeoutSeconds: 86400,
  createdAt: "2026-09-12T00:00:00Z",
};
const snapshot = {
  id: "snp-test",
  name: "qm-test",
  sandboxGroupId: "sbg-test",
  sourceSandboxId: "sbx-test",
  kind: "runtime",
  status: "available",
  plan: "standard",
  requestedAt: "2026-09-12T00:00:00Z",
  capturedAt: "2026-09-12T00:00:01Z",
  expiresAt: "2026-10-12T00:00:00Z",
};

test("Render SDK adapter maps sandbox and snapshot records and forwards the creation settings", async (t) => {
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  let timeoutSeconds = 86400;
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.headers.get("authorization"), "Bearer secret");
    const path = new URL(request.url).pathname;
    const body = request.method === "POST" ? ((await request.json()) as { timeoutSeconds?: number }) : undefined;
    if (path === "/v1/sandboxes") timeoutSeconds = body?.timeoutSeconds ?? 86400;
    requests.push({ method: request.method, path, ...(body ? { body } : {}) });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json(path.includes("/snapshots") ? snapshot : { ...sandbox, timeoutSeconds });
  });
  const client = createSdkRenderClient({
    apiKey: "secret",
    workspaceId: "tea-test",
  });
  const heldAfter: number[] = [];
  const info = await client.create({
    snapshotId: "snp-base",
    lifetimeSec: 2592000,
    onCreated: async (id) => {
      assert.equal(id, sandbox.id);
      heldAfter.push(requests.length);
    },
  });
  assert.deepEqual(requests, [
    {
      method: "POST",
      path: "/v1/sandboxes",
      body: {
        ownerId: "tea-test",
        plan: "2c-4g",
        timeoutSeconds: 2592000,
        idleTimeoutSeconds: 0,
        networkPolicy: { type: "allow-all" },
        snapshotId: "snp-base",
      },
    },
    { method: "GET", path: "/v1/sandboxes/sbx-test" },
  ]);
  assert.deepEqual(heldAfter, [1]);
  assert.equal(info.id, sandbox.id);
  assert.equal(info.status, "running");
  assert.equal(info.expiresAtMs, Date.parse(sandbox.createdAt) + 2592000_000);
  const disposable = await client.create({ lifetimeSec: 86400 });
  assert.deepEqual(requests[2], {
    method: "POST",
    path: "/v1/sandboxes",
    body: {
      ownerId: "tea-test",
      plan: "2c-4g",
      timeoutSeconds: 86400,
      idleTimeoutSeconds: 0,
      networkPolicy: { type: "allow-all" },
    },
  });
  assert.equal(disposable.expiresAtMs, Date.parse(sandbox.createdAt) + 86400_000);
  await client.create({ image: "sbb-0000000000000000000a", plan: "4c-8g", lifetimeSec: 3600 });
  assert.deepEqual(requests[4], {
    method: "POST",
    path: "/v1/sandboxes",
    body: {
      ownerId: "tea-test",
      plan: "4c-8g",
      timeoutSeconds: 3600,
      idleTimeoutSeconds: 0,
      networkPolicy: { type: "allow-all" },
      buildId: "sbb-0000000000000000000a",
    },
  });
  requests.splice(0);
  const saved = await client.createSnapshot(info.id, "qm-test", "runtime");
  assert.equal(saved.id, snapshot.id);
  assert.equal(saved.sandboxGroupId, snapshot.sandboxGroupId);
  assert.equal(saved.status, "available");
  assert.equal(saved.capturedAtMs, Date.parse(snapshot.capturedAt));
  assert.deepEqual(await client.getSnapshot(saved), saved);
  await client.deleteSnapshot(saved);
  assert.deepEqual(requests[0]!.body, { kind: "runtime", name: "qm-test", ttlSeconds: 0 });
  assert.deepEqual(requests.slice(1), [
    { method: "GET", path: "/v1/sandbox-groups/sbg-test/snapshots/snp-test" },
    { method: "DELETE", path: "/v1/sandbox-groups/sbg-test/snapshots/snp-test" },
  ]);
});

test("Render SDK adapter pins creates, images, and snapshots to sandboxGroupId and finds sandboxes in any group", async (t) => {
  const seen: Array<{ method: string; path: string; query: string; body?: unknown }> = [];
  const digest = `sha256:${"a".repeat(64)}`;
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.json() : undefined;
    seen.push({ method: request.method, path: url.pathname, query: url.search, ...(body ? { body } : {}) });
    if (url.pathname === "/v1/sandbox-groups") throw new Error("must not list sandbox groups when pinned");
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (url.pathname === "/v1/sandboxes" && request.method === "GET")
      return Response.json([{ sandbox, cursor: sandbox.id }]);
    if (url.pathname === "/v1/sandbox-groups/sbg-dedicated/snapshots") return Response.json([]);
    if (url.pathname === "/v1/sandbox-groups/sbg-dedicated/builds")
      return Response.json(
        request.method === "POST"
          ? { id: "sbb-1", status: "succeeded", sourceDigest: digest }
          : [{ build: { id: "sbb-1", sourceDigest: digest }, cursor: "sbb-1" }],
      );
    return Response.json(sandbox);
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test", sandboxGroupId: "sbg-dedicated" });
  await client.create({ name: "qm-test", lifetimeSec: 60 });
  assert.equal((seen[0]!.body as { sandboxGroupId?: string }).sandboxGroupId, "sbg-dedicated");
  await client.create({ snapshotId: "snp-old", sandboxGroupId: "sbg-old" });
  assert.equal((seen[2]!.body as { sandboxGroupId?: string }).sandboxGroupId, "sbg-old");
  assert.equal((await client.listLive("qm-test")).length, 1);
  assert.doesNotMatch(seen[4]!.query, /sandboxGroupId/);
  assert.equal((await client.importImage("ghcr.io/acme/base:v1", "qm-base")).id, "sbb-1");
  assert.equal(await client.findSnapshot("qm-app-runner-1"), null);
  await client.deleteImage("qm-base", digest);
  assert.ok(
    seen.some((req) => req.method === "DELETE" && req.path === "/v1/sandbox-groups/sbg-dedicated/builds/sbb-1"),
  );
});

test("Render SDK adapter imports an image into the default group and starts a sandbox from it", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  const source = "ghcr.io/acme/base:0123456789abcdef0123456789abcdef01234567";
  fake.publishImage(source, `sha256:${"b".repeat(64)}`);
  let refused = false;
  serveFakeRenderApi(t, fake, (request) => {
    if (refused || !request.url.endsWith("/builds")) return undefined;
    refused = true;
    return Response.json({ message: "unavailable" }, { status: 503 });
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const ready = await client.importImage(source, "qm-sandbox-base-0123456");
  assert.equal(ready.status, "succeeded");
  assert.equal(ready.sourceDigest, `sha256:${"b".repeat(64)}`);
  assert.deepEqual(fake.imports, [{ source, name: "qm-sandbox-base-0123456" }]);
  const created = await client.create({ image: ready.id, lifetimeSec: 3600 });
  assert.equal(
    (await client.readFileBytes(created.id, "/root/.base-image"))?.toString().trim(),
    `${source}@sha256:${"b".repeat(64)}`,
  );
  fake.failImport("manifest unknown");
  const failed = await client.importImage(source, "qm-sandbox-base-other");
  assert.deepEqual([failed.status, failed.failureReason], ["failed", "import failed"]);

  fake.failImport();
  await client.terminate(created.id);
  fake.publishImage(source, `sha256:${"c".repeat(64)}`);
  const newer = await client.importImage(source, "qm-sandbox-base-0123456");
  await client.deleteImage("qm-sandbox-base-0123456", `sha256:${"b".repeat(64)}`);
  assert.deepEqual([...fake.images.keys()], [failed.id, newer.id]);
});

test("Render SDK adapter creates the default sandbox group of a workspace that has none", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  const source = "ghcr.io/acme/base:0123456789abcdef0123456789abcdef01234567";
  fake.publishImage(source, `sha256:${"b".repeat(64)}`);
  const http = serveFakeRenderApi(t, fake);
  http.removeSandboxGroups();
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  assert.equal((await client.importImage(source, "qm-sandbox-base-0123456")).status, "succeeded");
  assert.equal(http.sandboxGroupName(), "qm");
  assert.equal((await client.importImage(source, "qm-sandbox-base-0123456")).status, "succeeded");

  http.removeSandboxGroups();
  http.createSandboxGroupDuringNextRequest("qm");
  assert.equal((await client.importImage(source, "qm-sandbox-base-other")).status, "succeeded");

  http.keepGroupWithoutDefault();
  const creates = http.groupCreates();
  await assert.rejects(client.importImage(source, "qm-sandbox-base-third"), /set one in the Render dashboard/);
  assert.equal(http.groupCreates(), creates);
});

test("Render SDK adapter waits for a checkpoint and keeps the provider reason when it fails", async (t) => {
  const statuses = ["creating", "available", "creating", "failed"];
  t.mock.method(globalThis, "fetch", async () => {
    const status = statuses.shift()!;
    return Response.json({ ...snapshot, status, ...(status === "failed" ? { error: "Provider: no capacity" } : {}) });
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const pending = { id: "snp-test", sandboxGroupId: "sbg-test", status: "creating" as const };
  assert.equal((await client.waitSnapshot(pending)).status, "available");
  await assert.rejects(client.waitSnapshot(pending), /Render checkpoint snp-test failed: Provider: no capacity/);
});

test("Render SDK adapter keeps waiting through a transient API error while a sandbox or checkpoint starts", async (t) => {
  let sandboxReads = 0;
  let snapshotReads = 0;
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST") return Response.json({ ...sandbox, status: "creating" }, { status: 201 });
    if (path.includes("/snapshots/")) {
      return ++snapshotReads === 1
        ? Response.json({ message: "unavailable" }, { status: 503 })
        : Response.json(snapshot);
    }
    return ++sandboxReads === 1
      ? Response.json({ message: "unavailable" }, { status: 503 })
      : Response.json({ ...sandbox, status: "running" });
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  assert.equal((await client.create({ lifetimeSec: 86400 })).status, "running");
  const pending = { id: "snp-test", sandboxGroupId: "sbg-test", status: "creating" as const };
  assert.equal((await client.waitSnapshot(pending)).status, "available");
  assert.deepEqual([sandboxReads, snapshotReads], [2, 2]);
});

for (const becomesReady of [true, false]) {
  test(`Render SDK adapter limits startup requests and ${becomesReady ? "returns a ready sandbox" : "cleans up after timeout"}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-09-12T00:00:00Z") });
    const start = Date.now();
    let reads = 0;
    let creates = 0;
    let terminations = 0;
    t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/terminate")) {
        terminations++;
        return new Response(null, { status: 204 });
      }
      if (request.method === "POST") creates++;
      else reads++;
      return Response.json({
        ...sandbox,
        status: becomesReady && Date.now() - start >= 60_000 ? "running" : "creating",
      });
    });
    const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
    const outcome = client.create({ lifetimeSec: 86400 }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    let settled = false;
    void outcome.then(() => (settled = true));
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(100);
    }
    const result = await outcome;
    const elapsed = Date.now() - start;
    if (becomesReady) {
      assert.equal((result as { value: { status: string } }).value.status, "running");
      assert.ok(elapsed >= 60_000 && elapsed < 63_000, `${elapsed}ms`);
      assert.ok(reads < 60, `${reads} startup requests in ${elapsed}ms`);
    } else {
      assert.equal((result as { error: Error }).error.name, "SandboxWaitTimeoutError");
      assert.ok(elapsed >= 180_000 && elapsed < 183_000, `${elapsed}ms`);
      assert.ok(reads < 120, `${reads} startup requests in ${elapsed}ms`);
    }
    assert.equal(creates, 1);
    assert.equal(terminations, becomesReady ? 0 : 1);
  });
}

test("Render SDK adapter uploads binary files to new directories without a command", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  const http = serveFakeRenderApi(t, fake);
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const { id } = await client.create({ lifetimeSec: 86400 });
  const path = "/root/new/nested/data.bin";
  for (const bytes of [Buffer.from([0, 255, 128, 10]), Buffer.from("replacement")]) {
    await client.writeFileBytes(id, path, bytes);
    assert.deepEqual(await fake.client.readFileBytes(id, path), bytes);
  }
  assert.deepEqual(http.proxyCommands, []);
  assert.deepEqual(
    http.tokenRequests.map((request) => request.operation),
    ["upload", "upload"],
  );
  assert.equal(http.uploads.length, 2);
});

test("Render SDK adapter keeps stdout, stderr, and nonzero exit status of an uploaded script", async (t) => {
  const sent = fakeStream(
    t,
    'event: output\ndata: {"stream":"stdout","data":"hello\\n"}\n\nevent: output\ndata: {"stream":"stderr","data":"problem\\n"}\n\nevent: exit\ndata: {"exit_code":7}\n\n',
  );
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  assert.deepEqual(await client.runScript("sbx-test", "example command", 10), {
    stdout: "hello\n",
    stderr: "problem\n",
    exitCode: 7,
  });
  assert.deepEqual(
    sent.map((request) => request.path),
    ["/v1/sandboxes/sbx-test/files/upload/token", "/files", "/v1/sandboxes/sbx-test/runs/stream/token", "/stream"],
  );
  const command = (JSON.parse(sent[3]!.body) as { command: string }).command;
  assert.match(command, SPOOLED);
  assert.equal(SPOOLED.exec(command)![1], "10");
  const path = SPOOLED.exec(command)![2]!;
  assert.ok(sent[1]!.body.startsWith(cleanup(path)));
  assert.ok(sent[1]!.body.endsWith("\nexample command"));
});

function scriptedApi(t: import("node:test").TestContext, failures: Map<string, number[]>) {
  const attempts = new Map<string, number>();
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname}`;
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    const status = failures.get(key)?.shift();
    if (status === 0) throw new TypeError("fetch failed");
    if (status && status < 0) return new Response(null, { status: -status });
    if (status) return Response.json({ message: `injected ${status}` }, { status });
    if (url.pathname.endsWith("/files/upload/token"))
      return Response.json({ uri: "https://sandbox.example/files", method: "PUT", token: "file-token" });
    if (url.pathname.endsWith("/files/download/token"))
      return Response.json({ uri: "https://sandbox.example/files", method: "GET", token: "file-token" });
    if (url.pathname.endsWith("/runs/stream/token"))
      return Response.json({ uri: "https://sandbox.example/stream", method: "POST", token: "t", executionId: "exe" });
    if (url.pathname === "/stream")
      return new Response('event: exit\ndata: {"exit_code":0}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    if (url.pathname === "/files")
      return request.method === "PUT" ? new Response(null, { status: 204 }) : new Response("data");
    if (url.pathname.endsWith("/terminate") || request.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json(url.pathname.includes("/snapshots") ? snapshot : sandbox);
  });
  return (key: string) => attempts.get(key) ?? 0;
}

test("Render SDK adapter retries reads, deletes, and file transfers after a server error or a lost connection", async (t) => {
  const attempts = scriptedApi(
    t,
    new Map([
      ["GET /v1/sandboxes/sbx-test", [0]],
      ["POST /v1/sandboxes/sbx-test/terminate", [503]],
      ["GET /v1/sandbox-groups/sbg-test/snapshots/snp-test", [503]],
      ["DELETE /v1/sandbox-groups/sbg-test/snapshots/snp-test", [503]],
      ["POST /v1/sandboxes/sbx-test/files/upload/token", [-503]],
      ["PUT /files", [0]],
      ["POST /v1/sandboxes/sbx-test/files/download/token", [-503]],
      ["GET /files", [503]],
    ]),
  );
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  assert.equal((await client.get("sbx-test"))?.id, "sbx-test");
  await client.terminate("sbx-test");
  const checkpoint = { id: "snp-test", sandboxGroupId: "sbg-test", status: "available" as const };
  assert.equal((await client.getSnapshot(checkpoint)).id, "snp-test");
  await client.deleteSnapshot(checkpoint);
  await client.writeFileBytes("sbx-test", "/root/file", Buffer.from("data"));
  assert.equal(Buffer.from((await client.readFileBytes("sbx-test", "/root/file"))!).toString(), "data");
  assert.equal(attempts("GET /v1/sandboxes/sbx-test"), 2);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/terminate"), 2);
  assert.equal(attempts("GET /v1/sandbox-groups/sbg-test/snapshots/snp-test"), 2);
  assert.equal(attempts("DELETE /v1/sandbox-groups/sbg-test/snapshots/snp-test"), 2);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/files/upload/token"), 3);
  assert.equal(attempts("PUT /files"), 2);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/files/download/token"), 3);
  assert.equal(attempts("GET /files"), 2);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/runs/stream/token"), 1);
});

test("Render SDK adapter retries sandbox and checkpoint creation only on 429", async (t) => {
  const failures = new Map([
    ["POST /v1/sandboxes", [429]],
    ["POST /v1/sandboxes/sbx-test/snapshots", [429]],
  ]);
  const attempts = scriptedApi(t, failures);
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  assert.equal((await client.create({ lifetimeSec: 86400 })).id, "sbx-test");
  assert.equal((await client.createSnapshot("sbx-test", "qm-test", "runtime")).id, "snp-test");
  assert.equal(attempts("POST /v1/sandboxes"), 2);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/snapshots"), 2);
  failures.set("POST /v1/sandboxes", [503]);
  failures.set("POST /v1/sandboxes/sbx-test/snapshots", [503]);
  await assert.rejects(client.create({ lifetimeSec: 86400 }), /injected 503/);
  await assert.rejects(client.createSnapshot("sbx-test", "qm-test", "runtime"), /injected 503/);
  assert.equal(attempts("POST /v1/sandboxes"), 3);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/snapshots"), 3);
});

for (const { operation, status, cleanup } of [
  { operation: "upload", status: "terminated", cleanup: false },
  { operation: "exec", status: "errored", cleanup: false },
  { operation: "exec", status: "starting", cleanup: true },
]) {
  test(`Render SDK adapter handles ${operation} failure in a ${status} sandbox`, async (t) => {
    const commands: string[] = [];
    let tokens = 0;
    t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/sandboxes/sbx-test") return Response.json({ ...sandbox, status });
      if (path.endsWith("/files/upload/token"))
        return operation === "upload"
          ? Response.json({ message: "sandbox is not ready" }, { status: 404 })
          : Response.json({ uri: "https://sandbox.example/files", method: "PUT", token: "file-token" });
      if (path === "/files") return new Response(null, { status: 204 });
      if (path.endsWith("/runs/stream/token")) {
        tokens++;
        if (operation === "exec" && tokens === 1)
          return Response.json({ message: "sandbox is not ready" }, { status: 404 });
        return Response.json({ uri: "https://sandbox.example/stream", method: "POST", token: "t", executionId: "exe" });
      }
      if (path === "/stream") commands.push(((await request.json()) as { command: string }).command);
      return new Response('event: exit\ndata: {"exit_code":0}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
    await assert.rejects(client.runScript("sbx-test", "echo once", 30), (error: unknown) => {
      assert.ok(error instanceof ClientError);
      assert.equal(error.statusCode, 404);
      if (cleanup) assert.equal(error instanceof SandboxEndedError, false);
      else {
        assert.ok(error instanceof SandboxEndedError);
        assert.equal(error.sandboxStatus, status);
      }
      return true;
    });
    assert.equal(tokens, Number(operation === "exec") + Number(cleanup));
    assert.equal(commands.length, Number(cleanup));
    if (cleanup) assert.match(commands[0]!, /^rm -f '/);
  });
}

test("Render SDK adapter sends an exec once", async (t) => {
  const attempts = scriptedApi(t, new Map([["POST /v1/sandboxes/sbx-test/runs/stream/token", [503]]]));
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  await assert.rejects(client.runScript("sbx-test", "echo once", 30), /injected 503/);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/runs/stream/token"), 2);
  assert.equal(attempts("POST /v1/sandboxes/sbx-test/files/upload/token"), 1);
});

test(
  "Render SDK adapter removes a sandbox or a checkpoint that Render creates after the submit deadline",
  { timeout: 10_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 60_000 ? 50 : ms));
    let checkpointStatus = "creating";
    const cleaned = { sandbox: Promise.withResolvers<void>(), checkpoint: Promise.withResolvers<void>() };
    const deletes: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/v1/sandboxes") {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return Response.json({ ...sandbox, id: "sbx-late", status: "creating" }, { status: 201 });
      }
      if (path === "/v1/sandboxes/sbx-late/terminate") {
        cleaned.sandbox.resolve();
        return new Response(null, { status: 204 });
      }
      if (request.method === "POST" && path === "/v1/sandboxes/sbx-test/snapshots") {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return Response.json({ ...snapshot, id: "snp-late", status: "creating" }, { status: 202 });
      }
      if (request.method === "GET" && path === "/v1/sandbox-groups/sbg-test/snapshots/snp-late") {
        const status = checkpointStatus;
        checkpointStatus = "available";
        return Response.json({ ...snapshot, id: "snp-late", status });
      }
      if (request.method === "DELETE" && path === "/v1/sandbox-groups/sbg-test/snapshots/snp-late") {
        deletes.push(checkpointStatus);
        if (checkpointStatus === "creating")
          return Response.json({ message: "capture in progress", code: "snapshot_creating" }, { status: 409 });
        cleaned.checkpoint.resolve();
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected ${request.method} ${path}`);
    });
    const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
    await assert.rejects(client.create({ lifetimeSec: 86400 }), { name: "TimeoutError" });
    await cleaned.sandbox.promise;
    await assert.rejects(client.createSnapshot("sbx-test", "qm-test", "runtime"), { name: "TimeoutError" });
    await cleaned.checkpoint.promise;
    assert.deepEqual(deletes, ["available"]);
  },
);

test("Render SDK adapter treats only HTTP 404 as a missing sandbox", async (t) => {
  let status = 404;
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: "unavailable" }, { status }));
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  assert.equal(await client.get("sbx-test"), null);
  await client.terminate("sbx-test");
  status = 401;
  await assert.rejects(client.get("sbx-test"), /unavailable/);
  await assert.rejects(client.terminate("sbx-test"), /unavailable/);
});

test("Render SDK adapter aborts stalled sandbox and checkpoint reads on timeout", async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 30_000 ? 20 : ms));
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", (input: Request | string | URL, init?: RequestInit) => {
    signals.push(new Request(input, init).signal);
    return new Promise<Response>(() => undefined);
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const ref = { id: "snp-test", sandboxGroupId: "sbg-test", status: "available" as const };
  await assert.rejects(client.get("sbx-test"), { name: "TimeoutError" });
  await assert.rejects(client.getSnapshot(ref), { name: "TimeoutError" });
  assert.ok(signals.length === 2 && signals.every((s) => s.aborted));
});

test("Render SDK adapter rejects truncated streams and removes the uploaded script", async (t) => {
  const sent = fakeStream(t, 'event: output\ndata: {"stream":"stdout","data":"partial"}\n\n');
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  await assert.rejects(client.runScript("sbx-test", "side effect", 10), /terminal event/);
  const commands = sent
    .filter((request) => request.path === "/stream")
    .map((request) => (JSON.parse(request.body) as { command: string }).command);
  assert.equal(commands.length, 2);
  assert.match(commands[0]!, SPOOLED);
  assert.equal(commands[1], `rm -f '${SPOOLED.exec(commands[0]!)![2]}'`);
});

test("Render SDK adapter keeps scripts and secrets out of run token requests and runs scripts past the argument limit", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  const http = serveFakeRenderApi(t, fake);
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const { id } = await client.create({ lifetimeSec: 86400 });
  const secret = "turn-secret-value-4711";
  const payload = "x".repeat(200 * 1024);
  const result = await client.runScript(
    id,
    `export QM_TURN_TOKEN='${secret}'\npayload='${payload}'\nprintf '%s:%s' "$QM_TURN_TOKEN" "\${#payload}"`,
    30,
  );
  assert.deepEqual(result, { stdout: `${secret}:${payload.length}`, stderr: "", exitCode: 0 });
  const runs = http.tokenRequests.filter((request) => request.operation === "stream");
  assert.equal(runs.length, 1);
  for (const request of http.tokenRequests) {
    assert.equal(request.body.includes(secret), false);
    assert.equal(request.body.includes(payload.slice(0, 64)), false);
  }
  assert.match(http.proxyCommands[0]!, SPOOLED);
  assert.ok(http.proxyCommands.every((command) => command.length < 400 && !command.includes(secret)));
  assert.equal(http.uploads.length, 1);
  assert.ok(http.uploads[0]!.path.startsWith(`${RENDER_SCRIPT_DIR}/`));
  const spoolDir = join(fake.home(id), RENDER_SCRIPT_DIR);
  assert.ok(!existsSync(spoolDir) || readdirSync(spoolDir).length === 0);
});

test("Render SDK adapter removes scripts that an earlier run left behind", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  serveFakeRenderApi(t, fake);
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const { id } = await client.create({ lifetimeSec: 86400 });
  const spoolDir = join(fake.home(id), RENDER_SCRIPT_DIR);
  mkdirSync(spoolDir, { recursive: true });
  const stale = join(spoolDir, "00000000-0000-0000-0000-000000000000.sh");
  const recent = join(spoolDir, "11111111-1111-1111-1111-111111111111.sh");
  writeFileSync(stale, "export QM_TURN_TOKEN='left-behind'");
  writeFileSync(recent, "echo starting");
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(stale, old, old);
  assert.equal((await client.runScript(id, "echo ran", 30)).stdout, "ran\n");
  assert.deepEqual(readdirSync(spoolDir), ["11111111-1111-1111-1111-111111111111.sh"]);
});

test("Render SDK adapter bounds a stalled run token request by the script deadline and a short cleanup", async (t) => {
  const commands: string[] = [];
  let tokens = 0;
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith("/files/upload/token"))
      return Response.json({ uri: "https://sandbox.example/files", method: "PUT", token: "file-token" });
    if (url.pathname === "/files") return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/runs/stream/token")) {
      tokens++;
      if (tokens === 1) return new Promise<Response>(() => undefined);
      return Response.json({ uri: "https://sandbox.example/stream", method: "POST", token: "t", executionId: "exe" });
    }
    commands.push(((await request.json()) as { command: string }).command);
    return new Response('event: exit\ndata: {"exit_code":0}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const started = Date.now();
  await assert.rejects(client.runScript("sbx-test", "sleep 60", 1));
  assert.ok(Date.now() - started < 15_000);
  assert.equal(tokens, 2);
  assert.equal(commands.length, 1);
  assert.match(commands[0]!, /^rm -f '/);
});

test("Render SDK adapter removes an uploaded script when the run cannot start", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  let refuse = true;
  const http = serveFakeRenderApi(t, fake, (request) => {
    if (!refuse || !new URL(request.url).pathname.endsWith("/runs/stream/token")) return undefined;
    refuse = false;
    return Response.json({ message: "unavailable" }, { status: 503 });
  });
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const { id } = await client.create({ lifetimeSec: 86400 });
  await assert.rejects(client.runScript(id, "export QM_TURN_TOKEN='never-run'; echo ran", 30), /unavailable/);
  assert.equal(http.uploads.length, 1);
  assert.deepEqual(http.proxyCommands, [`rm -f '${http.uploads[0]!.path}'`]);
  assert.equal(existsSync(join(fake.home(id), http.uploads[0]!.path)), false);
});

test("Render SDK adapter preserves missing checkpoint details and accepts deletion", async (t) => {
  let status = 404;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ message: "unavailable", ...(status === 404 ? { code: "snapshot_not_found" } : {}) }, { status }),
  );
  const client = createSdkRenderClient({ apiKey: "secret", workspaceId: "tea-test" });
  const checkpoint = {
    id: "snp-gone",
    sandboxGroupId: "sbg-test",
    status: "available" as const,
  };
  await assert.rejects(client.getSnapshot(checkpoint), (error: unknown) => {
    assert.ok(error instanceof SandboxSnapshotNotFoundError);
    assert.equal(error.statusCode, 404);
    assert.equal(error.code, "snapshot_not_found");
    assert.match(error.message, /unavailable/);
    return true;
  });
  await client.deleteSnapshot(checkpoint);
  status = 403;
  await assert.rejects(client.deleteSnapshot(checkpoint), /unavailable/);
});
