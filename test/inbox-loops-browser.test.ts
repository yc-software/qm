import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { API_ALIASES } from "../src/api/browser-session.ts";
import { createServer } from "../src/api/server.ts";
import { CAPABILITY_TTL_MS, CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { storeMembers, testMember } from "./support/directory-fixtures.ts";
import { testConfig } from "./support/test-config.ts";
import { browserImpersonationCookie, browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

const SECRET = "inbox-loops-browser-signing-secret-0123456789";
const config = testConfig({ signingSecret: SECRET, capabilitySecret: SECRET, publicWebUrl: "https://qm.test" });
const built = stopAtEnd(buildApp(config));
const itemImages = new Map<string, () => Response>();
const imageAuth = new Map<string, string | null>();
const server = createServer(built.app, {
  ...built,
  ...browserSessionDeps,
  itemImageFetch: async (input, init) => {
    imageAuth.set(String(input), new Headers(init?.headers).get("authorization"));
    const fake = itemImages.get(String(input));
    if (!fake) throw new TypeError(`unexpected item image fetch ${String(input)}`);
    return fake();
  },
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const flag = (user: string, on: boolean) =>
  built.featureFlags.setEnabled("inbox_loops", scopeId("personal", user), on, "test");

function browser(user: string, method: string, path: string, body?: unknown, cookie = browserSessionCookie(user)) {
  return fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: "https://qm.test", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function firstInboxLoop(user: string): Promise<string> {
  const inbox = (await (await browser(user, "GET", "/api/inbox")).json()) as { available: { id: string }[] };
  return inbox.available[0]!.id;
}

const inboxLoopsAliases = [...API_ALIASES.keys()]
  .map((key) => key.split(" ", 2) as [string, string])
  .filter(([, path]) => ["/api/inbox", "/api/loops", "/api/todos"].some((prefix) => path.startsWith(prefix)));

test("every inbox and loops page route refuses a signed-in person without the inbox_loops flag", async () => {
  assert.ok(inboxLoopsAliases.length > 0);
  for (const [method, pattern] of inboxLoopsAliases) {
    const path = pattern.replaceAll(/:[A-Za-z]+/g, "x1");
    const response = await browser("dana", method, path, method === "GET" ? undefined : {});
    assert.deepEqual(
      [response.status, await response.json()],
      [403, { error: "feature_disabled" }],
      `${method} ${path}`,
    );
  }
});

test("a person without the flag gets no default app pins", async () => {
  const response = await browser("dana", "GET", "/api/app-pins");
  assert.deepEqual([response.status, ((await response.json()) as { pins: unknown[] }).pins], [200, []]);
});

test("a person reorders their default pins and the order survives a reload", async () => {
  await flag("gus", true);
  const ids = async (response: Response) =>
    ((await response.json()) as { pins: { id: string }[] }).pins.map((p) => p.id);
  assert.deepEqual(await ids(await browser("gus", "GET", "/api/app-pins")), ["seed:todos", "seed:calendar"]);
  assert.equal((await browser("gus", "PUT", "/api/app-pins", { order: "seed:calendar" })).status, 400);
  const moved = await browser("gus", "PUT", "/api/app-pins", { order: ["seed:calendar"] });
  assert.deepEqual(await ids(moved), ["seed:calendar", "seed:todos"]);
  assert.deepEqual(await ids(await browser("gus", "GET", "/api/app-pins")), ["seed:calendar", "seed:todos"]);
});

test("the flag alone opens inbox and loops to a person", async () => {
  await flag("erin", true);
  assert.equal((await browser("erin", "GET", "/api/loops")).status, 200);
  const created = await browser("erin", "POST", "/api/loops", {
    name: "Weekly review",
    playbook: "Review.",
    successCondition: "Reviewed.",
  });
  assert.ok(created.status < 300, await created.clone().text());
  const selected = await browser("erin", "POST", "/api/inbox/selection", { loopIds: [await firstInboxLoop("erin")] });
  assert.equal(selected.status, 200);
  const sent = await browser("erin", "GET", "/api/inbox/sent");
  assert.deepEqual([sent.status, ((await sent.json()) as { error: string }).error], [409, "not_connected"]);
  await flag("erin", false);
  assert.equal((await browser("erin", "GET", "/api/loops")).status, 403);
});

test("agents keep using loops through their capability without the person flag", async () => {
  await storeMembers(built.directory, [testMember("hal")]);
  const cap = await mintCapabilityToken(
    {
      actorId: "hal",
      scopeId: scopeId("personal", "hal"),
      audienceScopeId: scopeId("personal", "hal"),
      aud: CONTROL_PLANE_AUD,
      internalAudience: true,
      personAuthority: true,
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
    SECRET,
  );
  const response = await fetch(`${base}/v1/loops`, { headers: { "x-agent-capability": cap } });
  assert.equal(response.status, 200, await response.clone().text());
});

test("loop grants and decisions refuse an impersonating admin and a token with no run to carry a card", async () => {
  await flag("fay", true);
  const loopId = await firstInboxLoop("fay");
  const impersonating = `${browserSessionCookie("admin-alice")}; ${browserImpersonationCookie("admin-alice", "fay")}`;
  for (const path of ["sync-cron", "sent-chat"])
    assert.equal(
      (await browser("fay", "POST", `/api/inbox/${path}`, { loopId, threadId: "t1" }, impersonating)).status,
      403,
    );
  const synced = await browser("fay", "POST", "/api/inbox/sync-cron", { loopId });
  const cron = `/api/crons/${((await synced.json()) as { syncCron: { id: string } }).syncCron.id}`;
  for (const [method, path, body] of [
    ["PATCH", cron, { schedule: { everyMs: 3_600_000 } }],
    ["POST", `${cron}/run`, {}],
  ] as const) {
    assert.equal((await browser("fay", method, path, body, impersonating)).status, 403);
    assert.equal((await browser("admin-alice", method, path, body)).status, 403);
    assert.equal((await browser("fay", method, path, body)).status, 200);
  }
  for (const [path, body] of [
    ["grants", { shipAction: "send" }],
    ["outputs/o1/decide", { decision: "ship" }],
    ["autopilot", { enabled: true }],
    ["items/x1/action", { kind: "prioritize", args: { priority: "urgent" } }],
    ["items/x1/followup", { message: "Draft it." }],
  ] as const) {
    const refused = await browser("fay", "POST", `/api/loops/${loopId}/${path}`, body, impersonating);
    assert.deepEqual(
      [refused.status, await refused.json()],
      [403, { error: "forbidden", message: "Unavailable while impersonating." }],
      path,
    );
  }
  await storeMembers(built.directory, [testMember("fay")]);
  const unbound = await mintCapabilityToken(
    {
      actorId: "fay",
      scopeId: scopeId("personal", "fay"),
      audienceScopeId: scopeId("personal", "fay"),
      aud: CONTROL_PLANE_AUD,
      internalAudience: true,
      personAuthority: true,
      runId: "run-not-stored",
      runLeaseToken: "lease",
      runAttempt: 1,
      threadRef: "dm:fay",
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
    SECRET,
  );
  const asUnbound = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "x-agent-capability": unbound, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const grant = await asUnbound(`/v1/loops/${loopId}/grants`, { shipAction: "send" });
  assert.deepEqual([grant.status, ((await grant.json()) as { error: string }).error], [403, "approval_unavailable"]);
  assert.deepEqual(await built.loops.grants.byLoop(loopId), []);
});

test("an inbox item image is served only as a sandboxed image, sending the Slack token only for a Slack file", async () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const file = "https://files.slack.com/files-pri/T1-F1/a.png";
  const api = "https://slack.com/api/chat.postMessage?text=hi";
  itemImages.set(file, () => new Response(png, { headers: { "content-type": "image/png" } }));
  itemImages.set(api, () => new Response("<h1>admin</h1>", { status: 403, headers: { "content-type": "text/html" } }));
  await flag("ivy", true);
  await built.keychain!.setConnectorToken("slack.com", "ivy", { accessToken: "xoxp-ivy" }, "personal");
  const loopId = await firstInboxLoop("ivy");
  await built.loops.items.ingest([
    {
      loopId,
      dedupeKey: "image-item",
      sourcePayload: {
        title: "Photo",
        snippet: "see attached",
        images: [file, api],
      },
      proposal: { data: {}, by: "agent" },
    },
  ]);
  const [item] = await built.loops.items.byLoop(loopId);
  const image = await browser("ivy", "GET", `/api/loops/${loopId}/items/${item!.id}/image?ctx=-1&i=0`);
  assert.equal(image.status, 200, await image.clone().text());
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("content-security-policy"), "sandbox");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const refused = await browser("ivy", "GET", `/api/loops/${loopId}/items/${item!.id}/image?ctx=-1&i=1`);
  assert.deepEqual([refused.status, await refused.json()], [502, { error: "upstream" }]);
  assert.deepEqual(Object.fromEntries(imageAuth), { [file]: "Bearer xoxp-ivy", [api]: null });
  await flag("ivy", false);
});
