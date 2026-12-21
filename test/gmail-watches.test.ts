import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { gmailNotification } from "../src/connectors/gmail-push.ts";
import { personalScope } from "../src/types.ts";
import { buildApp } from "./support/build-app.ts";
import { sendApproved, signOffs } from "./support/signed-off-action.ts";
import { testConfig, TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";

const gmailPubSub = {
  topic: "projects/sample/topics/mail",
  audience: "https://example.test/v1/gmail/push",
  serviceAccount: "push@example.test",
};
const owner = "alice";
const setup = { email: "alice@example.test", accountId: "default", tasks: ["Flag urgent requests"] };
const path = "/v1/gmail/watches";

test("a private inbox wake needs approval, not a Loop, and only queues new inbound messages", async (t) => {
  const built = buildApp(testConfig({ gmailPubSub, signingSecret: "mail-integration-test-key-long-enough" }));
  const sign = signOffs(built.sessions);
  const server = createServer(built.app, { ...built, sessions: sign.sessions });
  const threadRef = "web:alice:mail";
  const scope = personalScope(owner);
  await built.featureFlags.setEnabled("inbox_loops", scope, false, "test");
  const { sessionId } = await built.app.turn({
    surface: "test",
    actor: { externalId: owner },
    conversation: { kind: "dm", threadRef },
    text: "Watch my inbox",
  });
  const [run] = await built.runs.list({ threadRef, limit: 1 });
  const identity = { actorId: owner, sessionId: sessionId!, runId: run!.id };
  const mint = (extra = {}) =>
    mintCapabilityToken(
      {
        ...identity,
        scopeId: scope,
        audienceScopeId: scope,
        internalAudience: true,
        personAuthority: true,
        ownerConnections: true,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
        ...extra,
      },
      TEST_CAPABILITY_SECRET,
    );
  const cap = await mint();
  server.listen(0);
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (url: string, token = cap, body?: unknown) =>
    fetch(base + url, {
      method: body ? "POST" : "GET",
      headers: { "x-agent-capability": token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await call("/v1/gmail/push", cap, {})).status, 401);
  for (const claims of [
    { personAuthority: false },
    { ownerConnections: false },
    { botActor: true },
    { scopeId: "channel:room", audienceScopeId: "channel:room" },
  ]) {
    const denied = await call(path, await mint(claims));
    assert.equal(denied.status, 403, `${JSON.stringify(claims)}: ${await denied.text()}`);
  }
  assert.equal((await call(path, await mint({ deployment: "app" }))).status, 401);
  assert.equal((await call(path, cap, { ...setup, accountId: "company" })).status, 400);
  assert.equal((await call(path, cap, { ...setup, topic: "other" })).status, 409);
  const request = { method: "POST", path, body: setup };
  assert.equal((await call(path, cap, setup)).status, 202);
  assert.deepEqual(await built.gmailWatches.list(owner), []);
  await built.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  const original = fetch;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "gmail.googleapis.com") return original(input, init);
    assert.equal(init?.method, "GET");
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: setup.email, historyId: "10" });
    assert.equal(url.searchParams.get("startHistoryId"), "10");
    const message = { id: "m1", threadId: "t1", labelIds: ["INBOX"] };
    return Response.json({
      historyId: "12",
      history: [
        {
          messagesAdded: [{ message }, { message: { ...message, id: "sent", labelIds: ["INBOX", "SENT"] } }],
          labelsAdded: [{ message, labelIds: ["INBOX"] }],
        },
      ],
    });
  });
  const approved = await sendApproved(built.inProcessApi, cap, request, sign.approve(identity, request));
  assert.equal(approved.status, 201);
  const [watch] = await built.gmailWatches.list(owner);
  assert.ok(watch);
  assert.equal(watch.expiresAt, undefined);
  assert.equal(await built.gmailWatches.disable(testTenant, "bob", watch.id), null);
  const envelope = (historyId: unknown) =>
    JSON.stringify({
      message: { data: Buffer.from(JSON.stringify({ emailAddress: setup.email, historyId })).toString("base64") },
    });
  assert.throws(() => gmailNotification(envelope("1e3")));
  const event = gmailNotification(envelope(12));
  await built.gmailWatches.receive(event);
  await built.gmailWatches.disable(testTenant, owner, watch.id);
  const [stored] = await built.gmailWatches.list(owner);
  assert.equal(stored?.historyId, "12", stored?.lastError);
  assert.ok(stored?.lastReceivedAt);
  assert.equal((await built.gmailWatches.create(testTenant, owner, setup))?.historyId, "12");
  await built.gmailWatches.receive(event);
  const fires = (await built.runs.list({ limit: 10 })).filter((r) => r.request.surface === "webhook");
  assert.equal(fires.length, 1);
  assert.equal(fires[0]?.request.actor.id, owner);
  assert.equal(fires[0]?.request.conversation.kind, "dm");
  assert.match(fires[0]!.request.text, /Flag urgent requests/);
  assert.match(fires[0]!.request.text, /m1/);
});

test("renewal, recovery and a changed profile cannot skip the saved history", async (t) => {
  const b = buildApp(testConfig({ gmailPubSub }));
  await b.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  let registrations = 0;
  let email = setup.email;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("profile")) return Response.json({ emailAddress: email, historyId: "30" });
    if (url.pathname.endsWith("watch")) {
      assert.equal(JSON.parse(String(init?.body)).topicName, gmailPubSub.topic);
      registrations++;
      return Response.json({
        historyId: String(10 * registrations),
        expiration: String(Date.now() + (registrations === 1 ? 1000 : 604800000)),
      });
    }
    assert.equal(url.searchParams.get("startHistoryId"), "10");
    return Response.json({ historyId: "30" });
  });
  const watches = b.gmailWatches;
  const w = await watches.create(testTenant, owner, { ...setup, topic: gmailPubSub.topic });
  assert.ok(w);
  await watches.maintain();
  assert.equal(registrations, 2);
  const [renewed] = await watches.list(owner);
  assert.equal(renewed?.historyId, "30", renewed?.lastError);
  assert.equal(renewed?.lastReceivedAt, undefined);
  await assert.rejects(watches.create(testTenant, owner, setup), /Disable/);
  const tasks = [...setup.tasks, "Review invoices"];
  const updated = await watches.create(testTenant, owner, { ...setup, topic: gmailPubSub.topic, tasks });
  assert.deepEqual(updated?.tasks, tasks);
  assert.equal(updated?.historyId, renewed?.historyId);
  assert.equal(updated?.expiresAt, renewed?.expiresAt);
  await watches.disable(testTenant, owner, w.id);
  email = "other@example.test";
  await assert.rejects(watches.create(testTenant, owner, setup), /mailbox changed/);
  assert.equal(registrations, 2);
  assert.equal((await watches.get(owner, w.id))?.enabled, false);
  email = setup.email;
  const switched = await watches.create(testTenant, owner, setup);
  assert.ok(switched);
  assert.equal(switched.id, w.id);
  assert.equal(switched.historyId, "30");
  assert.equal(switched.expiresAt, undefined);
  assert.equal(switched.topic, undefined);
  assert.equal(registrations, 2);
});

test("an empty intermediate page cannot advance past undelivered history during retry and recovery", async (t) => {
  const b = buildApp(testConfig({ gmailPubSub }));
  await b.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  let expired = false;
  let attempts = 0;
  const first = { id: "m1", threadId: "t", labelIds: ["INBOX"] };
  const missed = { ...first, id: "m2" };
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("profile"))
      return Response.json({ emailAddress: setup.email, historyId: expired ? "30" : "10" });
    if (url.pathname.endsWith("messages")) {
      assert.ok(url.searchParams.get("q")?.startsWith("after:"));
      return Response.json({ messages: [first, missed] });
    }
    assert.equal(url.searchParams.get("historyTypes"), "messageAdded");
    if (expired) {
      assert.equal(url.searchParams.get("startHistoryId"), "11");
      return new Response(null, { status: 404 });
    }
    if (url.searchParams.get("pageToken") === "next")
      return Response.json({ historyId: "20", history: [], nextPageToken: "last" });
    if (url.searchParams.get("pageToken") === "last") {
      attempts++;
      return new Response("upstream unavailable Bearer test-private-value", {
        status: 503,
        headers: { "retry-after": "30" },
      });
    }
    return Response.json({
      historyId: "20",
      nextPageToken: "next",
      history: [
        {
          id: "11",
          messagesAdded: [{ message: first }],
          labelsAdded: [{ message: { ...first, id: "archived" }, labelIds: ["INBOX"] }],
        },
      ],
    });
  });
  const watches = b.gmailWatches;
  const w = await watches.create(testTenant, owner, setup);
  assert.ok(w);
  const event = { email: setup.email, historyId: "20" };
  await Promise.all([watches.receive(event), watches.receive(event)]);
  await watches.disable(testTenant, owner, w.id);
  assert.equal(attempts, 1);
  const stalled = await watches.get(owner, w.id);
  assert.equal(stalled?.historyId, "11");
  assert.match(stalled?.lastError ?? "", /503.*upstream unavailable/);
  assert.equal((await b.runs.list({ limit: 10 })).length, 1);
  expired = true;
  await watches.create(testTenant, owner, setup);
  await watches.maintain();
  const saved = await watches.get(owner, w.id);
  assert.equal(saved?.historyId, "30", saved?.lastError);
  assert.equal(saved?.lastError, undefined);
  await b.errors.flush();
  const failures = await b.errors.list(testTenant, { scopeId: personalScope(owner) });
  assert.equal(failures.length, 1);
  const detail = failures[0]!.message;
  assert.match(detail, /503.*upstream unavailable/);
  assert.ok(detail.includes("retryAfterSeconds=30") && detail.includes("stack:"));
  assert.ok(!detail.includes("test-private-value"));
  assert.deepEqual(
    (await b.runs.list({ limit: 10 })).map((r) => r.dedupKey).sort(),
    ["m1", "m2"].map((id) => `webhook:gmail-${w.id}:${id}`),
  );
});
