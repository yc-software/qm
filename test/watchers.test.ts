import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { gmailNotification } from "../src/connectors/gmail-push.ts";
import { installCronQueue } from "../src/cron/job-queue.ts";
import { grantAppRole } from "../src/persistence/app-role-grants.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { buildApp } from "./support/build-app.ts";
import { composioCap } from "./support/composio-fixture.ts";
import { liveRunStore } from "./support/live-run.ts";
import { settle } from "./support/settle.ts";
import { sendApproved, signOffs } from "./support/signed-off-action.ts";
import { testConfig, TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { APP_ROLE, ownerUrl, testTenant } from "./support/test-tenant.ts";

const gmailPubSub = {
  topic: "projects/test/topics/mail",
  audience: "https://example.test",
  serviceAccount: "a@example.test",
};
const owner = "alice";
const source = { kind: "gmail" as const, accountId: "default", email: "alice@example.test" };
const setup = { source, instruction: "Flag invoices" };
const path = "/v1/watchers";

async function client(t: TestContext) {
  const config = testConfig({ gmailPubSub, signingSecret: "watch-integration-test-key-long-enough" });
  const b = buildApp(config);
  const sign = signOffs(b.sessions);
  const server = createServer(b.app, { ...b, runs: liveRunStore(b.runs), sessions: sign.sessions });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const claims = {
    ...composioCap,
    audienceScopeId: composioCap.scopeId,
    aud: CONTROL_PLANE_AUD,
    sessionId: "dm:live",
    runId: "live:alice",
  };
  const mint = (overrides = {}) => mintCapabilityToken({ ...claims, ...overrides }, TEST_CAPABILITY_SECRET);
  const cap = await mint();
  const call = async (body?: unknown, extra = {}, url = path) =>
    fetch(base + url, {
      method: body ? "POST" : "GET",
      headers: { "x-agent-capability": await mint(extra), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const approve = async (body: unknown) => {
    assert.equal((await call(body)).status, 202);
    const action = { method: "POST", path, body };
    const result = await sendApproved(b.inProcessApi, cap, action, sign.approve(claims, action));
    assert.equal(result.status, 201, await result.text());
  };
  const fires = () => b.runs.list({ limit: 10 });
  return { b, config, call, approve, fires, current: async () => (await b.watchers.list(owner))[0] };
}

test("a private watch follows current channel membership and wakes once per post", async (t) => {
  const { b, call, approve, current, fires } = await client(t);
  const channelId = "C123",
    teamId = "T123";
  const channel = { kind: "slack" as const, channelId, teamId };
  const body = { source: channel, instruction: "Flag blockers" };
  t.mock.method(b.slackInstallation, "get", async () => ({ teamId }));
  assert.deepEqual(await (await call(undefined, {}, path + "?accounts=slack")).json(), { teamId });
  assert.equal((await call({ ...body, source: { ...channel, teamId: "T2" } })).status, 409);
  const roster = (...members: string[]) =>
    b.slackCore.pushDirectory(
      {
        channels: [{ channelId, name: "private", isPrivate: true }],
        channelRosterIds: [channelId],
        channelMembers: members.map((principalId) => ({ channelId, principalId })),
        channelsSyncedAt: Date.now(),
      },
      testTenant,
    );
  await roster(owner);
  await approve(body);
  assert.deepEqual(await b.watchers.list("bob"), []);
  const bob = () => b.watchers.save(testTenant, "bob", body);
  await assert.rejects(bob(), /membership/);
  const timestamp = (sequence: number) => `${Math.ceil(Date.now() / 1000)}.00000${sequence}`;
  const event = {
    kind: "channel" as const,
    container: channelId,
    ts: timestamp(1),
    authorId: "U2",
    text: "not copied",
    sub: "100.123",
    source: { workspace: teamId, account: "default", assistant: "B1" },
  };
  const send = (patch = {}, partial = false) =>
    b.slackCore.ingestSurfaceEvents([{ ...event, ...patch }], { tenant: testTenant, partial });
  for (const patch of [
    { source: { ...event.source, workspace: "T2" } },
    { container: "C2" },
    { bot: true },
    { handled: true },
    { editedAt: 1 },
    { deleted: true },
    { kind: "dm" },
    { ts: "1.0" },
  ])
    await send(patch);
  await send({}, true);
  assert.equal((await fires()).length, 0);
  const directory = b.directory as Required<Pick<typeof b.directory, "channelRosters">>;
  const gap = t.mock.method(directory, "channelRosters", async () => new Map());
  await assert.rejects(send(), /roster unavailable/);
  gap.mock.restore();
  await Promise.all([send(), send()]);
  const [run] = await fires();
  assert.equal(run?.request.actor.id, owner);
  assert.equal(run.request.conversation.kind, "dm");
  for (const ref of [event.ts, event.sub, channelId, body.instruction]) assert.ok(run.request.text.includes(ref));
  assert.ok(!run.request.text.includes(event.text));
  await roster();
  await send({ ts: timestamp(2) });
  assert.match((await current())?.lastError ?? "", /membership/);
  await roster(owner, "bob");
  await bob();
  const check = t.mock.method(directory, "channelRosters");
  await send({ ts: timestamp(3) });
  assert.equal(check.mock.callCount(), 1);
  await approve({ source: channel, instruction: null });
  await send({ ts: timestamp(4) });
  assert.deepEqual((await fires()).map((r) => r.request.actor.id).sort(), [owner, owner, "bob", "bob"]);
});

test("only the owner can approve a feed, replay is safe and pausing retains its checkpoint", async (t) => {
  const { b, call, approve, config, current, fires } = await client(t);
  await b.featureFlags.setEnabled("inbox_loops", composioCap.scopeId, false, "test");
  assert.equal((await call({}, {}, "/v1/gmail/push")).status, 401);
  for (const extra of [
    { personAuthority: false },
    { ownerConnections: false },
    { botActor: true },
    { scopeId: "channel:room", audienceScopeId: "channel:room" },
  ])
    assert.equal((await call(undefined, extra)).status, 403);
  assert.equal((await call(undefined, { deployment: "app" })).status, 401);
  for (const [patch, status] of [
    [{ accountId: "company" }, 400],
    [{ topic: "other" }, 409],
  ] as const)
    assert.equal((await call({ ...setup, source: { ...source, ...patch } })).status, status);
  assert.equal((await call(setup)).status, 202);
  assert.equal(await current(), undefined);
  assert.ok(config.databaseUrl);
  const url = ownerUrl(config.databaseUrl).toString();
  await installCronQueue(url);
  const db = createPgPool(url);
  await grantAppRole((sql, args) => db.q(sql, args), APP_ROLE, "pgboss").finally(() => db.close());
  t.after(() => b.scheduler.stop());
  b.scheduler.start(1000);
  await b.scheduler.ready();
  await b.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  const original = fetch;
  let historyId = "10";
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "gmail.googleapis.com") return original(input, init);
    assert.equal(init.method, "GET");
    if (url.pathname.endsWith("profile")) return Response.json({ emailAddress: source.email, historyId });
    assert.equal(url.searchParams.get("startHistoryId"), "10");
    const message = { id: "m1", threadId: "t", labelIds: ["INBOX"] };
    return Response.json({
      historyId,
      history: [{ messagesAdded: [{ message }, { message: { ...message, id: "sent", labelIds: ["INBOX", "SENT"] } }] }],
    });
  });
  await approve(setup);
  assert.equal((await current())?.expiresAt, undefined);
  assert.equal(await b.watchers.save(testTenant, "bob", { source, instruction: null }), null);
  historyId = "12";
  const push = () => b.watchers.notify(`gmail:${source.email}`);
  await Promise.all([push(), push()]);
  await settle(async () => (await current())?.cursor === historyId);
  assert.ok((await current())?.lastReceivedAt);
  await approve({ source, instruction: null });
  await approve(setup);
  assert.equal((await current())?.cursor, historyId);
  await push();
  await settle(async () => !!(await current())?.lastReceivedAt);
  const runs = await fires();
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.request.actor.id, owner);
  assert.equal(runs[0]?.request.conversation.kind, "dm");
  assert.match(runs[0].request.text, /m1/);
});

test("sync renews without skipping pages, recovers expired history and rejects account changes", async (t) => {
  const b = buildApp(testConfig({ gmailPubSub }));
  await b.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  const managed = { ...setup, source: { ...source, topic: gmailPubSub.topic } };
  let registrations = 0,
    emailAddress = source.email,
    expired = false;
  const message = { id: "m1", threadId: "t", labelIds: ["INBOX"] };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("profile")) return Response.json({ emailAddress, historyId: "30" });
    if (url.pathname.endsWith("watch")) {
      assert.equal(JSON.parse(String(init.body)).topicName, gmailPubSub.topic);
      return Response.json({
        historyId: String(++registrations * 10),
        expiration: Date.now() + (registrations === 1 ? 1 : 604800000),
      });
    }
    const q = url.searchParams;
    if (url.pathname.endsWith("messages")) {
      assert.ok(q.get("q")?.startsWith("after:"));
      return Response.json({ messages: [message, { ...message, id: "m2" }] });
    }
    assert.equal(q.get("startHistoryId"), expired ? "11" : "10");
    assert.equal(q.get("historyTypes"), "messageAdded");
    if (expired) return new Response(null, { status: 404 });
    if (q.get("pageToken") === "last")
      return new Response("unavailable Bearer test-private-value", { status: 503, headers: { "retry-after": "30" } });
    if (q.has("pageToken")) return Response.json({ historyId: "20", history: [], nextPageToken: "last" });
    return Response.json({
      historyId: "20",
      nextPageToken: "next",
      history: [
        {
          id: "11",
          messagesAdded: [{ message }],
          labelsAdded: [{ message: { ...message, id: "old" }, labelIds: ["INBOX"] }],
        },
      ],
    });
  });
  const { save, list, run } = b.watchers;
  const watch = await save(testTenant, owner, managed);
  assert.ok(watch);
  await run(null);
  const [failed] = await list(owner);
  assert.equal(failed?.cursor, "11");
  assert.match(failed.lastError ?? "", /503.*unavailable/);
  await b.errors.flush();
  const errors = await b.errors.list(testTenant, { scopeId: watch.ownerScopeId });
  assert.equal(errors.length, 1);
  const detail = errors[0]!.message;
  assert.ok(
    detail.includes("retryAfterSeconds=30") && detail.includes("stack:") && !detail.includes("test-private-value"),
  );
  expired = true;
  await run(null);
  const [ok] = await list(owner);
  assert.equal(ok?.cursor, "30", ok?.lastError);
  assert.ok(ok.lastCheckedAt && !ok.lastReceivedAt && !ok.lastError);
  const wakes = await b.runs.list({ limit: 10 });
  assert.equal(wakes.length, 2);
  for (const { request } of wakes) assert.ok(!request.text.includes(gmailPubSub.topic));
  await assert.rejects(save(testTenant, owner, setup), /Disable/);
  const edit = await save(testTenant, owner, { ...managed, instruction: "Flag invoices and drafts" });
  assert.equal(edit?.cursor, ok.cursor);
  assert.equal(edit.expiresAt, ok.expiresAt);
  await save(testTenant, owner, { source: managed.source, instruction: null });
  emailAddress = "other@example.test";
  await assert.rejects(save(testTenant, owner, setup), /mailbox changed/);
  assert.equal((await list(owner))[0]?.enabled, false);
  emailAddress = source.email;
  const switched = await save(testTenant, owner, setup);
  assert.equal(switched?.cursor, "30");
  assert.equal(switched.expiresAt, undefined);
  assert.equal(registrations, 2);
});

test("mail cursors preserve exact integers", () => {
  const parse = (id: string) =>
    gmailNotification(
      JSON.stringify({
        message: { data: Buffer.from(`{"emailAddress":"alice@example.test","historyId":${id}}`).toString("base64") },
      }),
    );
  for (const id of ["1e3", "+12", "-1", "0x10", " 1", ""]) assert.throws(() => parse(JSON.stringify(id)));
  assert.equal(parse("9007199254740993").historyId, "9007199254740993");
});
