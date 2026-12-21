import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { gmailNotification } from "../src/connectors/gmail-push.ts";
import { mailboxNotice } from "../src/connectors/watch-sources.ts";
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
const source = { kind: "gmail" as const, email: "alice@example.test", accountId: "default" };
const setup = { source, tasks: ["Flag urgent requests"] };
const path = "/v1/watchers";
const managed = { ...setup, source: { ...source, topic: gmailPubSub.topic } };

async function privateClient(t: TestContext, built: ReturnType<typeof buildApp>) {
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
  const approve = (body: unknown) => {
    const request = { method: "POST", path, body };
    return sendApproved(built.inProcessApi, cap, request, sign.approve(identity, request));
  };
  return { call, cap, mint, approve };
}

test("an installed workspace wakes only the approving channel member, once per new message", async (t) => {
  const b = buildApp(testConfig({ signingSecret: "watch-integration-test-key-long-enough" }));
  const channelId = "C123";
  const channel = { kind: "slack" as const, teamId: "T123", channelId };
  t.mock.method(b.slackInstallation, "get", async () => ({ teamId: channel.teamId }));
  const { call, cap, approve } = await privateClient(t, b);
  assert.deepEqual(await (await call(path + "?accounts=slack")).json(), { teamId: channel.teamId });
  const body = { source: channel, tasks: ["Flag release blockers"] };
  assert.equal((await call(path, cap, { ...body, source: { ...channel, teamId: "T456" } })).status, 409);
  assert.equal((await call(path, cap, body)).status, 202);
  const roster = (members: string[]) =>
    b.slackCore.pushDirectory(
      {
        channels: [{ channelId, name: "releases", isPrivate: true }],
        channelRosterIds: [channelId],
        channelMembers: members.map((principalId) => ({ channelId, principalId })),
        channelsSyncedAt: Date.now(),
      },
      testTenant,
    );
  await roster([owner]);
  const approved = await approve(body);
  assert.equal(approved.status, 201, await approved.text());
  const [watch] = await b.watchers.list(owner);
  assert.ok(watch);
  assert.deepEqual(await b.watchers.list("bob"), []);
  await assert.rejects(b.watchers.create(testTenant, "bob", body), /membership/);
  await b.watchers.create(testTenant, owner, { source: channel, tasks: ["Flag blockers", "Check open issues"] });
  const timestamp = (suffix: string) => `${Math.ceil(Date.now() / 1000)}.${suffix}`;
  const event = {
    kind: "channel" as const,
    container: channelId,
    ts: timestamp("000123"),
    authorId: "U2",
    text: "private content 43425",
    sub: "100.000001",
    source: { workspace: channel.teamId, account: "default", assistant: "B1" },
  };
  const send = (patch = {}) => b.slackCore.ingestSurfaceEvents([{ ...event, ...patch }], { tenant: testTenant });
  const fires = async () => (await b.runs.list({ limit: 10 })).filter((r) => r.request.surface === "webhook");
  for (const other of [
    { source: { ...event.source, workspace: "T456" } },
    { container: "C999" },
    { bot: true },
    { handled: true },
    { editedAt: Date.now() },
    { deleted: true },
    { kind: "dm" },
    { ts: "1.000001" },
  ])
    await send(other);
  await b.slackCore.ingestSurfaceEvents([event], { tenant: testTenant, partial: true });
  assert.equal((await fires()).length, 0);
  const directory = b.directory as Required<Pick<typeof b.directory, "channelRosters">>;
  const gap = t.mock.method(directory, "channelRosters", async () => new Map());
  await assert.rejects(send(), /roster unavailable/);
  gap.mock.restore();
  await Promise.all([send(), send()]);
  const [fire] = await fires();
  assert.equal(fire?.request.actor.id, owner);
  assert.equal(fire.request.conversation.kind, "dm");
  for (const ref of [channelId, event.ts, event.sub, "Check open issues"]) assert.ok(fire.request.text.includes(ref));
  assert.ok(!fire.request.text.includes(event.text));
  await roster([]);
  await send({ ts: timestamp("000456") });
  assert.match((await b.watchers.get(owner, watch.id))?.lastError ?? "", /membership/);
  await roster([owner, "bob"]);
  await b.watchers.create(testTenant, "bob", body);
  const membership = t.mock.method(directory, "channelRosters");
  await send({ ts: timestamp("000678") });
  assert.equal(membership.mock.callCount(), 1);
  assert.deepEqual((await fires()).map((r) => r.request.actor.id).sort(), [owner, owner, "bob"]);
  await b.watchers.disable(testTenant, owner, watch.id);
  await send({ ts: timestamp("000789") });
  assert.deepEqual((await fires()).map((r) => r.request.actor.id).sort(), [owner, owner, "bob", "bob"]);
});

test("a private inbox wake needs approval, not a Loop, and only queues new inbound messages", async (t) => {
  const built = buildApp(testConfig({ gmailPubSub, signingSecret: "mail-integration-test-key-long-enough" }));
  const { call, cap, mint, approve } = await privateClient(t, built);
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
  assert.equal((await call(path, cap, { ...setup, source: { ...source, accountId: "company" } })).status, 400);
  assert.equal((await call(path, cap, { ...setup, source: { ...source, topic: "other" } })).status, 409);
  assert.equal((await call(path, cap, setup)).status, 202);
  assert.deepEqual(await built.watchers.list(owner), []);
  await built.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  const original = fetch;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "gmail.googleapis.com") return original(input, init);
    assert.equal(init?.method, "GET");
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: source.email, historyId: "10" });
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
  const approved = await approve(setup);
  assert.equal(approved.status, 201);
  const watches = built.watchers;
  const [watch] = await watches.list(owner);
  assert.ok(watch);
  assert.equal(watch.expiresAt, undefined);
  assert.equal(await watches.disable(testTenant, "bob", watch.id), null);
  const envelope = (historyId: unknown) =>
    JSON.stringify({
      message: { data: Buffer.from(JSON.stringify({ emailAddress: source.email, historyId })).toString("base64") },
    });
  for (const invalid of ["1e3", "+12", "-1", "0x10", " 1", ""])
    assert.throws(() => gmailNotification(envelope(invalid)));
  const numeric = Buffer.from(`{"emailAddress":"alice@example.test","historyId":9007199254740993}`).toString("base64");
  assert.equal(gmailNotification(JSON.stringify({ message: { data: numeric } })).historyId, "9007199254740993");
  const event = mailboxNotice(gmailNotification(envelope(12)));
  await watches.notify(event);
  await watches.disable(testTenant, owner, watch.id);
  const [stored] = await watches.list(owner);
  assert.equal(stored?.cursor, "12", stored?.lastError);
  assert.ok(stored?.lastReceivedAt);
  assert.equal((await watches.create(testTenant, owner, setup))?.cursor, "12");
  await watches.notify(event);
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
  let email = source.email;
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
  const watches = b.watchers;
  const w = await watches.create(testTenant, owner, managed);
  assert.ok(w);
  await watches.maintain();
  assert.equal(registrations, 2);
  const [renewed] = await watches.list(owner);
  assert.equal(renewed?.cursor, "30", renewed?.lastError);
  assert.equal(renewed?.lastReceivedAt, undefined);
  await assert.rejects(watches.create(testTenant, owner, setup), /Disable/);
  const tasks = [...setup.tasks, "Review invoices"];
  const updated = await watches.create(testTenant, owner, { ...managed, tasks });
  assert.deepEqual(updated?.tasks, tasks);
  assert.equal(updated?.cursor, renewed?.cursor);
  assert.equal(updated?.expiresAt, renewed?.expiresAt);
  await watches.disable(testTenant, owner, w.id);
  email = "other@example.test";
  await assert.rejects(watches.create(testTenant, owner, setup), /mailbox changed/);
  assert.equal(registrations, 2);
  assert.equal((await watches.get(owner, w.id))?.enabled, false);
  email = source.email;
  const switched = await watches.create(testTenant, owner, setup);
  assert.ok(switched);
  assert.equal(switched.id, w.id);
  assert.equal(switched.cursor, "30");
  assert.equal(switched.expiresAt, undefined);
  assert.deepEqual(switched.source, source);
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
      return Response.json({ emailAddress: source.email, historyId: expired ? "30" : "10" });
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
  const watches = b.watchers;
  const w = await watches.create(testTenant, owner, setup);
  assert.ok(w);
  const notice = mailboxNotice({ email: source.email, historyId: "20" });
  await Promise.all([watches.notify(notice), watches.notify(notice)]);
  await watches.disable(testTenant, owner, w.id);
  assert.equal(attempts, 1);
  const stalled = await watches.get(owner, w.id);
  assert.equal(stalled?.cursor, "11");
  assert.match(stalled?.lastError ?? "", /503.*upstream unavailable/);
  assert.equal((await b.runs.list({ limit: 10 })).length, 1);
  expired = true;
  await watches.create(testTenant, owner, setup);
  await watches.maintain();
  const saved = await watches.get(owner, w.id);
  assert.equal(saved?.cursor, "30", saved?.lastError);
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
    ["m1", "m2"].map((id) => `webhook:watch-${w.id}:${id}`),
  );
});
