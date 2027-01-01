import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHmac } from "node:crypto";
import { composioUserIds } from "../src/api/routes/composio.ts";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { gmailNotification } from "../src/connectors/gmail-push.ts";
import { installCronQueue } from "../src/cron/job-queue.ts";
import { grantAppRole } from "../src/persistence/app-role-grants.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { principalDestination } from "../src/reach/reach.ts";
import { buildApp } from "./support/build-app.ts";
import { composioCap } from "./support/composio-fixture.ts";
import { liveRunStore } from "./support/live-run.ts";
import { storeMembers } from "./support/directory-fixtures.ts";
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

const composioWebhookSecret = "app-signing-key-for-tests";
async function client(t: TestContext, appOnly = false) {
  const config = testConfig({
    ...(appOnly ? { composioWebhookSecret, publicUrl: "https://example.test" } : { gmailPubSub }),
    signingSecret: "watch-integration-test-key-long-enough",
  });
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
  const call = async (body?: unknown, extra = {}, url = path) =>
    fetch(base + url, {
      method: body ? "POST" : "GET",
      headers: { "x-agent-capability": await mint(extra), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const approve = async (body: unknown, extra = {}, status = 201, url = path) => {
    assert.equal((await call(body, extra, url)).status, 202);
    const action = { method: "POST", path: url, body };
    const result = await sendApproved(
      b.inProcessApi,
      await mint(extra),
      action,
      sign.approve({ ...claims, ...extra }, action),
    );
    assert.equal(result.status, status, await result.text());
  };
  const fires = async () =>
    (await b.runs.list({ limit: 10 })).filter((r) => r.request.conversation.threadRef.startsWith("webhook:watch-"));
  const start = async () => {
    const url = ownerUrl(config.databaseUrl!).toString();
    await installCronQueue(url);
    const db = createPgPool(url);
    await grantAppRole((sql, args) => db.q(sql, args), APP_ROLE, "pgboss").finally(() => db.close());
    t.after(() => b.scheduler.stop());
    b.scheduler.start(1000);
    await b.scheduler.ready();
  };
  return {
    b,
    config,
    base,
    start,
    call,
    approve,
    fires,
    current: async () => (await b.watchers.list(testTenant, owner))[0],
  };
}

test("a private watch batches new posts per owner and rechecks channel membership", async (t) => {
  const { b, call, approve, current, fires, config, start } = await client(t);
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
  await b.featureFlags.setEnabled("watch_without_approval", composioCap.scopeId, true, "admin");
  const runtime = { modelId: "claude-sonnet-5-5", effortLevel: "low", fastMode: false };
  assert.equal((await call({ ...body, runtime })).status, 201);
  assert.equal((await call({ ...body, runtime: { ...runtime, effortLevel: "auto" } })).status, 400);
  assert.deepEqual(await b.watchers.list(testTenant, "bob"), []);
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
  const send = (patch = {}, partial = false) => b.slackCore.ingestSurfaceEvents([{ ...event, ...patch }], { partial });
  const admin = createPgPool(ownerUrl(config.databaseUrl!).toString());
  t.after(() => admin.close());
  await admin.q("ALTER TABLE watch_receipts ADD CONSTRAINT reject_receipt CHECK (false) NOT VALID");
  try {
    await assert.rejects(send({ files: [{ fileId: "F" }] }), /reject_receipt/);
    assert.deepEqual(await admin.q("SELECT ts FROM channel_messages WHERE ts=$1", [event.ts]), []);
    assert.deepEqual(await admin.q("SELECT ts FROM channel_files WHERE ts=$1", [event.ts]), []);
  } finally {
    await admin.q("ALTER TABLE watch_receipts DROP CONSTRAINT reject_receipt");
  }
  const removed = timestamp(7);
  await assert.rejects(send({ ts: removed }), /Check worker unavailable/);
  assert.deepEqual(await admin.q("SELECT id FROM watch_receipts"), [{ id: removed }]);
  await send({ ts: removed, deleted: true });
  await send({ ts: removed });
  await b.watchers.run(null);
  assert.deepEqual(await admin.q("SELECT id FROM watch_receipts"), []);
  await start();
  for (const patch of [
    { container: "C2" },
    { ts: timestamp(8), bot: true },
    { ts: timestamp(9), handled: true },
    { ts: "999999999999999999999.0" },
    { ts: "1.0" },
    { kind: "dm" },
    { editedAt: 1 },
  ])
    await send(patch);
  await send({}, true);
  await assert.rejects(send({ source: { ...event.source, workspace: "T2" } }), /different workspace/);
  assert.deepEqual(await admin.q("SELECT id FROM watch_receipts"), []);
  assert.equal((await fires()).length, 0);
  const directory = b.directory as Required<Pick<typeof b.directory, "channelRosters">>;
  const gap = t.mock.method(directory, "channelRosters", async () => new Map());
  await send();
  await settle(async () => !!(await current())?.lastError?.includes("roster unavailable"));
  assert.equal((await fires()).length, 0);
  gap.mock.restore();
  assert.deepEqual(await admin.q("SELECT id,thread_id FROM watch_receipts"), [{ id: event.ts, thread_id: null }]);
  await assert.rejects(
    send({ kind: undefined, deleted: true, source: { ...event.source, workspace: "T2" } }),
    /different workspace/,
  );
  await send({ editedAt: 2, sub: "100.456", authorId: "U3" }, true);
  await b.watchers.run(null);
  assert.deepEqual(await admin.q("SELECT id,thread_id,claimed FROM watch_receipts WHERE run_key IS NOT NULL"), [
    { id: event.ts, thread_id: null, claimed: false },
  ]);
  await Promise.all([send(), send()]);
  const [run] = await fires();
  assert.equal(run?.request.actor.id, owner);
  assert.equal(run.request.conversation.kind, "dm");
  assert.partialDeepStrictEqual(run.request.origin, { kind: "automation", webhookOrigin: true });
  assert.equal(run.request.model, runtime.modelId);
  assert.equal(run.request.thinkingLevel, runtime.effortLevel);
  assert.equal(run.request.fastMode, false);
  for (const ref of [event.ts, "100.456", "U3", channelId, body.instruction]) assert.ok(run.request.text.includes(ref));
  assert.ok(!run.request.text.includes(event.sub));
  assert.ok(!run.request.text.includes(event.text));
  await roster();
  const denied = await b.app.turn({
    surface: "webhook",
    actor: { externalId: owner },
    conversation: { kind: "dm", threadRef: "late-channel" },
    text: run.request.text,
    origin: run.request.origin,
  });
  assert.equal(denied.status, "refused");
  await send({ ts: timestamp(2) });
  await settle(async () => !!(await current())?.lastError?.includes("membership"));
  assert.match((await current())?.lastError ?? "", /membership/);
  await roster(owner, "bob");
  await admin.q(`UPDATE watchers SET json=jsonb_set(json,'{runtime,modelId}','"retired"')`);
  await bob();
  const check = t.mock.method(directory, "channelRosters");
  const timestamp3 = timestamp(3);
  const posts = [timestamp3, timestamp(5), timestamp(6)];
  await b.slackCore.ingestSurfaceEvents(posts.map((ts) => ({ ...event, ts })));
  await settle(async () => (await fires()).length === 3);
  assert.equal(check.mock.callCount(), 2);
  assert.equal((await admin.q("SELECT ts FROM channel_messages WHERE ts=ANY($1)", [posts])).length, posts.length);
  assert.equal((await admin.q("SELECT id FROM watch_receipts WHERE id=ANY($1)", [posts])).length, posts.length * 2);
  for (const { request } of (await fires()).filter((r) => r.request.text.includes(timestamp3)))
    assert.ok(posts.every((ts) => request.text.includes(ts)));
  const fallback = (await fires()).find((r) => r.request.actor.id === owner && r.request.text.includes(timestamp3));
  assert.ok(fallback);
  assert.equal(fallback.request.model, undefined);
  assert.ok(fallback.request.text.includes("retired"));
  assert.equal((await current())?.runtime?.modelId, "retired");
  assert.equal((await call({ ...body, runtime: null })).status, 201);
  assert.equal((await current())?.runtime, undefined);
  assert.equal((await call({ source: channel, instruction: null })).status, 201);
  await send({ ts: timestamp(4) });
  await settle(async () => (await fires()).length === 4);
  assert.deepEqual((await fires()).map((r) => r.request.actor.id).sort(), [owner, owner, "bob", "bob"]);
});

test("only the owner can approve a feed, replay is safe and pausing retains its checkpoint", async (t) => {
  const { b, call, approve, start, current, fires } = await client(t);
  await b.featureFlags.setEnabled("inbox_loops", composioCap.scopeId, false, "test");
  assert.deepEqual(await (await call()).json(), { gmail: { configured: true, topic: gmailPubSub.topic }, watches: [] });
  assert.equal((await call({}, {}, "/v1/gmail/push")).status, 401);
  assert.equal((await call({}, {}, "/v1/composio/push")).status, 401);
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
  await start();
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
  await b.featureFlags.setEnabled("watch_without_approval", composioCap.scopeId, true, "admin");
  for (const patch of [{ topic: gmailPubSub.topic }, { accountId: "personal" }])
    assert.equal((await call({ ...setup, source: { ...source, ...patch } })).status, 202);
  assert.deepEqual((await current())?.source, source);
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
      assert.equal(q.get("labelIds"), "INBOX");
      assert.ok(q.get("q")?.startsWith("after:") && q.get("q")?.endsWith(" -in:sent"));
      return Response.json({ messages: ["m1", "m2"].map((id) => ({ id, threadId: "t" })) });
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
  const [failed] = await list(testTenant, owner);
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
  const [ok] = await list(testTenant, owner);
  assert.equal(ok?.cursor, "30", ok?.lastError);
  assert.ok(ok.lastCheckedAt && !ok.lastReceivedAt && !ok.lastError);
  const wakes = await b.runs.list({ limit: 10 });
  assert.equal(wakes.length, 1);
  for (const { request } of wakes) assert.ok(!request.text.includes(gmailPubSub.topic));
  assert.equal(wakes.filter((r) => r.request.text.includes("m1")).length, 1);
  assert.equal(wakes.filter((r) => r.request.text.includes("m2")).length, 1);
  const replacement = await save(testTenant, owner, setup);
  assert.equal(replacement?.cursor, ok.cursor);
  assert.equal(replacement?.expiresAt, undefined);
  const restored = await save(testTenant, owner, managed);
  const edit = await save(testTenant, owner, { ...managed, instruction: "Flag invoices and drafts" });
  assert.equal(edit?.cursor, ok.cursor);
  assert.equal(edit.expiresAt, restored?.expiresAt);
  await save(testTenant, owner, { source: managed.source, instruction: null });
  emailAddress = "other@example.test";
  await assert.rejects(save(testTenant, owner, setup), /mailbox changed/);
  assert.equal((await list(testTenant, owner))[0]?.enabled, false);
  emailAddress = source.email;
  const switched = await save(testTenant, owner, setup);
  assert.equal(switched?.cursor, "30");
  assert.equal(switched.expiresAt, undefined);
  assert.equal(registrations, 3);
});

test("a standing grant wakes its delegate in that group only and stops on revocation", async (t) => {
  const { b, call, approve, fires } = await client(t);
  const scopeId = "group:G1";
  const group = { scopeId, audienceScopeId: scopeId, ownerConnections: false };
  const host = "gmail.googleapis.com";
  const members = [owner, "bob"];
  await storeMembers(
    b.directory,
    members.map((principalId) => ({ principalId, displayName: principalId, type: "internal", slackId: principalId })),
  );
  await b.directory.upsertGroup(testTenant, "G1", members, "slack");
  await b.featureFlags.setEnabled("watch_without_approval", composioCap.scopeId, true, "admin");
  const kc = b.keychain!;
  await kc.setConnectorToken(host, "bob", { accessToken: "delegated" });
  const grant = await kc.grantConnectorToScope({
    host,
    principalId: "bob",
    audienceScopeId: scopeId,
    purpose: "Invoices",
  });
  assert.ok(grant);
  const body = {
    source: { kind: "gmail", email: "bob@example.test", grantId: grant.id },
    instruction: "Flag invoices",
  };
  const once = await kc.createGrant({
    credentialId: grant.credentialId,
    ownerId: "bob",
    audienceScopeId: scopeId,
    mode: "once",
    purpose: "Read once",
  });
  await approve({ ...body, source: { ...body.source, grantId: once.id } }, group, 400);
  assert.equal((await kc.getGrant(once.id))?.status, "active");
  assert.equal((await call(body)).status, 403);
  assert.equal((await call(setup, group)).status, 403);
  let historyId = "1";
  const original = fetch;
  const api = t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== host) return original(input, init);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer delegated");
    if (url.pathname.endsWith("profile")) return Response.json({ emailAddress: body.source.email, historyId });
    return Response.json({
      historyId,
      history: [
        {
          messagesAdded: Array.from({ length: 100 }, (_, i) => ({
            message: { id: `${historyId}:${i}`, threadId: "t", labelIds: ["INBOX"] },
          })),
        },
      ],
    });
  });
  await b.directory.upsertGroup(testTenant, "G2", members, "slack");
  await approve(body, { ...group, scopeId: "group:G2", audienceScopeId: "group:G2" }, 400);
  await approve(body, group);
  const currentGroup = async () => (await b.watchers.list(testTenant, owner, scopeId))[0]!;
  const watch = await currentGroup();
  assert.deepEqual(await (await call(undefined, group)).json(), { gmail: { configured: true }, watches: [watch] });
  assert.equal(watch.ownerScopeId, scopeId);
  assert.deepEqual(await b.watchers.list(testTenant, owner), []);
  const row = { tenantId: testTenant.id, id: watch.id };
  historyId = "2";
  await b.watchers.run(row);
  const runs = await b.runs.list({ limit: 101 });
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.equal(run?.request.actor.id, owner);
  assert.equal(run.request.conversation.channelRef, "G1");
  assert.ok(run.request.origin.kind === "automation");
  assert.equal(JSON.parse(run.request.origin.screenData!).messages.length, 100);
  assert.ok(run.request.text.includes(grant.credentialId));
  historyId = "3";
  const count = api.mock.callCount();
  await b.directory.upsertGroup(testTenant, "G1", ["bob"], "slack");
  await b.watchers.run(row);
  assert.equal(api.mock.callCount(), count);
  await b.directory.upsertGroup(testTenant, "G1", members, "slack");
  await kc.revokeGrant("bob", grant.id);
  await b.watchers.run(row);
  assert.equal(api.mock.callCount(), count);
  assert.equal((await fires()).length, 1);
  assert.equal((await currentGroup()).enabled, false);
  await kc.grantConnectorToScope({ host, principalId: "bob", audienceScopeId: scopeId, purpose: "Different access" });
  const queued = await b.app.turn({
    surface: "webhook",
    actor: { externalId: owner },
    conversation: { kind: "group", channelRef: "G1", threadRef: "late" },
    text: run.request.text,
    origin: run.request.origin,
  });
  assert.equal(queued.status, "refused");
  assert.match(queued.reason ?? "", /standing grant/);
});

test("an org admin outside a group runs a watch there on its standing grant and pauses anyone's", async (t) => {
  const { b, call, approve } = await client(t);
  const admin = { actorId: "admin-alice", scopeId: "personal:admin-alice", audienceScopeId: "personal:admin-alice" };
  const scope = "group:G1";
  const url = `/v1/admin/watchers?scope=${encodeURIComponent(scope)}`;
  const people = ["bob", "admin-alice"];
  await storeMembers(
    b.directory,
    people.map((principalId) => ({ principalId, displayName: principalId, type: "internal", slackId: principalId })),
  );
  await b.directory.upsertGroup(testTenant, "G1", ["bob"], "slack");
  const host = "gmail.googleapis.com";
  await b.keychain!.setConnectorToken(host, "bob", { accessToken: "delegated" });
  const grant = await b.keychain!.grantConnectorToScope({
    host,
    principalId: "bob",
    audienceScopeId: scope,
    purpose: "Mail",
  });
  const source = { kind: "gmail" as const, email: "bob@example.test", grantId: grant!.id };
  const body = { source, instruction: "Flag invoices" };
  const original = fetch;
  let historyId = "1";
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const { hostname, pathname } = new URL(String(input));
    if (hostname !== host) return original(input, init);
    if (pathname.endsWith("profile")) return Response.json({ emailAddress: source.email, historyId });
    const message = { id: historyId, threadId: "t", labelIds: ["INBOX"] };
    return Response.json({ historyId, history: [{ messagesAdded: [{ message }] }] });
  });
  assert.equal((await call(body, {}, url)).status, 403);
  await approve(body, admin, 201, url);
  type Watch = { id: string; owner: string; enabled: boolean; lastError?: string };
  const watches = async () => ((await (await call(undefined, admin, url)).json()) as { watches: Watch[] }).watches;
  const watch = (await watches())[0]!;
  assert.equal(watch.owner, "admin-alice");
  const check = () => b.watchers.run({ tenantId: testTenant.id, id: watch.id });
  historyId = "2";
  await check();
  const [run] = await b.runs.list({ limit: 10 });
  assert.equal(run?.request.actor.id, "admin-alice");
  assert.equal(run.request.conversation.channelRef, "G1");
  const isAdmin = t.mock.method(b.admin, "adminStatusOf", async () => ({ isAdmin: false, role: null }));
  historyId = "3";
  await check();
  assert.match((await watches())[0]!.lastError ?? "", /membership/);
  isAdmin.mock.restore();
  await b.watchers.save(testTenant, "bob", body, scope);
  assert.equal((await call({ ...body, owner: "bob" }, admin, url)).status, 403);
  assert.equal((await call({ ...setup, instruction: null, owner: "bob" })).status, 403);
  await approve({ source, instruction: null, owner: "bob" }, admin, 201, url);
  assert.deepEqual((await watches()).map((w) => [w.owner, w.enabled]).sort(), [
    ["admin-alice", true],
    ["bob", false],
  ]);
  const events = await b.auditLog.tail(testTenant, { limit: 5, scopeLabel: scope, action: "watch.pause" });
  assert.deepEqual(
    events.map((e) => e.principalId),
    ["admin-alice"],
  );
});

test("a signed app delivery triggers a history batch on the approved account without direct push", async (t) => {
  const { b, base, start, call, approve, fires, current } = await client(t, true);
  assert.deepEqual(await (await call()).json(), { gmail: { configured: false, webhook: true }, watches: [] });
  assert.equal((await call(setup)).status, 409);
  await start();
  await b.featureFlags.setEnabled("watch_without_approval", composioCap.scopeId, true, "admin");
  await b.keychain!.save({
    ownerId: owner,
    service: "composio",
    envKey: "COMPOSIO_API_KEY",
    secret: "test-project-key",
  });
  const accountId = "ca_first",
    user_id = composioUserIds(owner)[0]!,
    trigger_id = "ti_test",
    trigger_slug = "GMAIL_NEW_GMAIL_MESSAGE";
  const body = { ...setup, source: { ...source, accountId, webhook: true } };
  const type = "composio.trigger.message",
    path = "/v1/composio/push";
  const real = fetch;
  let historyId = "10",
    emailAddress = source.email,
    polling = true,
    registrations = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === base) return real(input, init);
    assert.equal(url.hostname, "backend.composio.dev");
    if (url.pathname.endsWith(`/connected_accounts/${accountId}`))
      return Response.json({ id: accountId, user_id, status: "ACTIVE", toolkit: { slug: "gmail" } });
    if (url.pathname.endsWith("/webhook_subscriptions"))
      return Response.json({
        items: [
          {
            version: "V3",
            secret: composioWebhookSecret,
            webhook_url: "https://example.test" + path,
            enabled_events: [type],
          },
        ],
      });
    const request = JSON.parse(String(init.body));
    assert.equal(request.connected_account_id, accountId);
    assert.equal(request.user_id, user_id);
    if (url.pathname.endsWith(`/trigger_instances/${trigger_slug}/upsert`)) {
      assert.equal(request.type, "webhook");
      registrations++;
      return Response.json({ type: polling ? "poll" : "webhook", trigger_id });
    }
    assert.equal(request.method, "GET");
    if (request.endpoint.endsWith("/profile")) return Response.json({ status: 200, data: { historyId, emailAddress } });
    assert.ok(request.endpoint.includes("/history?"));
    return Response.json({
      status: 200,
      data: {
        historyId,
        history: [
          {
            messagesAdded: ["msg1", "msg2", "msg3", "msg4"]
              .slice(0, Number(historyId) - 9)
              .map((id) => ({ message: { id, threadId: "t1", labelIds: ["INBOX"] } })),
          },
        ],
      },
    });
  });
  assert.equal((await call({ ...setup, source: { ...source, accountId, topic: gmailPubSub.topic } })).status, 400);
  await approve(body, {}, 400);
  assert.equal(await current(), undefined);
  polling = false;
  await approve(body);
  assert.equal((await call({ ...body, instruction: "Updated rule" })).status, 201);
  assert.equal(registrations, 2);
  const push = async (extra = {}, key = composioWebhookSecret, time = Math.floor(Date.now() / 1000)) => {
    const raw = JSON.stringify({
      type,
      metadata: { trigger_id, user_id, trigger_slug, connected_account_id: accountId, ...extra },
      data: { message_text: "do not forward" },
    });
    const signature = createHmac("sha256", key).update(`event.${time}.${raw}`).digest("base64");
    return (
      await real(base + path, {
        method: "POST",
        headers: {
          "webhook-id": "event",
          "webhook-signature": `v1,${signature}`,
          "webhook-timestamp": String(time),
          "content-type": "application/json",
        },
        body: raw,
      })
    ).status;
  };
  historyId = "11";
  assert.equal(await push({}, "wrong"), 401);
  assert.equal(await push({}, undefined, 1), 401);
  const notifications = t.mock.method(b.watchers, "notify");
  for (const extra of [{ trigger_id: "ti_other" }, { connected_account_id: "ca_other" }, { user_id: "other" }])
    assert.equal(await push(extra), 202);
  const watch = await current();
  assert.ok(watch && notifications.mock.calls.every((c) => c.arguments[0] !== watch.route));
  assert.deepEqual(await Promise.all([push(), push()]), [202, 202]);
  await settle(async () => (await current())?.cursor === historyId);
  const runs = await fires();
  assert.equal(runs.length, 1);
  const text = runs[0]!.request.text;
  for (const ref of [accountId, "msg1", "msg2"]) assert.ok(text.includes(ref));
  assert.ok(!text.includes("do not forward"));
  await b.scheduler.stop();
  const turn = b.app.turn.bind(b.app);
  const interrupt = t.mock.method(b.app, "turn", async (...args: Parameters<typeof turn>) => {
    await turn(...args);
    throw new Error("lost acknowledgement");
  });
  historyId = "12";
  await b.watchers.run({ tenantId: testTenant.id, id: watch.id });
  assert.match((await current())?.lastError ?? "", /lost acknowledgement/);
  assert.equal((await current())?.cursor, "11");
  interrupt.mock.restore();
  historyId = "13";
  await b.watchers.run({ tenantId: testTenant.id, id: watch.id });
  assert.equal((await current())?.cursor, "13");
  const pending = runs[0]!.request;
  emailAddress = "different@example.test";
  const denied = await b.app.turn({
    surface: "webhook",
    actor: { externalId: owner },
    conversation: { kind: "dm", threadRef: "changed-app" },
    text: pending.text,
    origin: pending.origin,
  });
  assert.equal(denied.status, "refused");
  const requests = (await fires()).map((r) => r.request.text);
  for (const id of ["msg1", "msg2", "msg3", "msg4"])
    assert.equal(requests.filter((text) => text.includes(id)).length, 1);
  await approve({ source: body.source, instruction: null });
  assert.equal((await current())?.enabled, false);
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
  for (const id of ["1e3", "1.00000000000000001", "-0"]) assert.throws(() => parse(id));
  assert.equal(parse('"00123"').historyId, "00123");
  assert.equal(parse("9007199254740993").historyId, "9007199254740993");
});

test("watchers resolve delivery destinations, default to owner DM, and surface delivery health and undelivered errors", async (t) => {
  const { b, call, current, fires, config } = await client(t);
  await b.featureFlags.setEnabled("watch_without_approval", composioCap.scopeId, true, "admin");
  await b.keychain!.setConnectorToken("gmail.googleapis.com", owner, { accessToken: "test" }, "default");
  let historyId = "1";
  const original = fetch;
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "gmail.googleapis.com") return original(input, init);
    if (url.pathname.endsWith("profile")) return Response.json({ emailAddress: source.email, historyId });
    return Response.json({
      historyId,
      history: [{ messagesAdded: [{ message: { id: `m-${historyId}`, threadId: "t", labelIds: ["INBOX"] } }] }],
    });
  });

  const ownerDm = principalDestination(owner, owner);
  const threadDest = { type: "slack", target: "D1:171.001", audienceScopeId: composioCap.scopeId };
  const dmDest = { type: "slack", target: "D1", audienceScopeId: composioCap.scopeId };
  const destExtra = {
    destinations: [
      { key: "thread", label: "this thread", ...threadDest },
      { key: "dm", label: "the DM", ...dmDest },
    ],
    defaultDestinationKey: "thread",
  };

  assert.equal((await call({ ...setup, destinationKey: "missing" }, destExtra)).status, 400);
  assert.equal((await call(setup, destExtra)).status, 201);
  assert.deepEqual((await current())?.destination, threadDest);
  assert.equal((await call({ ...setup, destinationKey: "dm" }, destExtra)).status, 201);
  assert.deepEqual((await current())?.destination, dmDest);
  assert.equal((await call({ ...setup, instruction: "Flag all invoices" }, destExtra)).status, 201);
  assert.deepEqual((await current())?.destination, dmDest);
  assert.equal((await call({ ...setup, destinationKey: null }, destExtra)).status, 201);
  assert.deepEqual((await current())?.destination, ownerDm);

  const admin = createPgPool(ownerUrl(config.databaseUrl!).toString());
  t.after(() => admin.close());

  const completeNext = async (result: { status: "ok"; reply?: string } | { status: "silent" }) => {
    const prev = (await fires()).length;
    historyId = String(Number(historyId) + 1);
    await b.watchers.run({ tenantId: testTenant.id, id: (await current())!.id });
    const run = (await fires())[0]!;
    assert.equal((await fires()).length, prev + 1);
    const claim = await b.runs.claimById(run.id, "w-test", 60_000);
    assert.equal(claim?.id, run.id);
    await b.runs.complete(run.id, claim!.leaseToken!, result);
    return run;
  };

  const r1 = await completeNext({ status: "ok", reply: "Invoice #1" });
  assert.equal(r1.request.origin.kind, "automation");
  assert.deepEqual(r1.request.origin.destination, ownerDm);
  await settle(async () => (await b.deliveries.listByKeys([`run:${r1.id}`])).length === 1);
  const [d1] = await b.deliveries.listByKeys([`run:${r1.id}`]);
  assert.deepEqual(d1!.destination, ownerDm);
  assert.equal(d1!.text, "Invoice #1");
  assert.equal((await current())?.deliveredCount, 0);
  assert.equal((await current())?.undeliveredCount, 0);
  assert.equal((await current())?.lastError, undefined);

  const failedAt = Date.now();
  await b.deliveries.fail(d1!.id, "channel_not_found", failedAt);
  await b.watchers.run({ tenantId: testTenant.id, id: (await current())!.id });
  const afterFail = await current();
  assert.equal(afterFail?.deliveredCount, 0);
  assert.equal(afterFail?.undeliveredCount, 1);
  assert.match(afterFail?.lastError ?? "", /channel_not_found/);

  const r2 = await completeNext({ status: "ok", reply: "Invoice #2" });
  await settle(async () => (await b.deliveries.listByKeys([`run:${r2.id}`])).length === 1);
  await admin.q(`DELETE FROM deliveries WHERE idempotency_key = $1`, [`run:${r2.id}`]);
  const afterMissing = await current();
  assert.equal(afterMissing?.undeliveredCount, 2);
  assert.match(afterMissing?.lastError ?? "", /not delivered/);

  await completeNext({ status: "silent" });
  assert.equal((await current())?.undeliveredCount, 2);

  const r3 = await completeNext({ status: "ok", reply: "Invoice #3" });
  await settle(async () => (await b.deliveries.listByKeys([`run:${r3.id}`])).length === 1);
  const [d3] = await b.deliveries.listByKeys([`run:${r3.id}`]);
  const ackAt = Date.now() + 10;
  await b.deliveries.ack(d3!.id, ackAt);
  const listed = ((await (await call()).json()) as { watches: Awaited<ReturnType<typeof b.watchers.list>> })
    .watches[0]!;
  assert.equal(listed.deliveredCount, 1);
  assert.equal(listed.undeliveredCount, 2);
  assert.equal(listed.lastDeliveredAt, ackAt);
  assert.equal(listed.lastError, undefined);

  const rCorrupt = await completeNext({ status: "silent" });
  await admin.q(`UPDATE runs SET result = '{not-json' WHERE id = $1`, [rCorrupt.id]);
  const afterCorrupt = await current();
  assert.equal(afterCorrupt?.undeliveredCount, 3);
  assert.match(afterCorrupt?.lastError ?? "", /result unreadable/);
});
