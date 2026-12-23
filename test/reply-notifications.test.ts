import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { withWebTranscriptDeliveries } from "../src/delivery/web-transcript-delivery.ts";
import { ApnsError, type Notification } from "apns2";
import {
  createApnsPush,
  WEB_ACTIVE_QUIET_MS,
  type ApnsDeviceRecord,
  type ApnsSender,
  type WebActivityRecord,
} from "../src/notifications/apns.ts";
import {
  createNoticeSender,
  fitReplyNotice,
  watchReplyNotices,
  withMentionNotices,
  type AddressedReplyNotice,
} from "../src/notifications/reply-notifications.ts";
import { mentionedPeople } from "../src/sessions/mention-text.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import type { SessionStateBus, SessionStateEvent } from "../src/runs/session-state-bus.ts";
import { encodeWirePayload } from "../src/runs/postgres-session-state-bus.ts";
import { createMemoryEventBus } from "../src/util/event-bus.ts";
import type { ScopeId } from "../src/types.ts";
import { testRuns } from "./support/live-run.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const SCOPE = personalScope("alice@example.com") as ScopeId;

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done() && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
}

async function cronReplyInto(
  viewers: { alice?: number; bob?: number },
  thread = randomUUID(),
  fired = false,
  send?: (notices: readonly AddressedReplyNotice[]) => Promise<void>,
) {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const bus: SessionStateBus = createMemoryEventBus<SessionStateEvent>("test");
  const deliveries = withWebTranscriptDeliveries(createMemoryDeliveryStore(), sessions, testRuns(), bus);
  const threadRef = `web:alice@example.com:${thread}`;
  const facts = fired ? { fireAndForget: true as const } : {};
  const session = await sessions.getOrCreateByThread(threadRef, "dm", SCOPE, undefined, "web", facts);
  await sessions.addParticipant(session.id, "alice@example.com", "Standups");
  if (fired) await sessions.updateParticipantView(session.id, "alice@example.com", { archived: true });
  await sessions.addParticipant(session.id, "bob@example.com");
  for (const [who, readAt] of Object.entries(viewers))
    await sessions.updateParticipantView(session.id, `${who}@example.com`, { readAt });
  const shown: SessionStateEvent[] = [];
  bus.subscribe((event) => void (event.state === "notify" && shown.push(event)));
  const sendNotices = createNoticeSender({
    bus,
    desktop: async () => ["Alice@example.com"],
    ...(send ? { push: send } : {}),
  });
  for (let instance = 0; instance < 2; instance++) watchReplyNotices({ bus, sessions, send: sendNotices });
  const reply = async (text: string) => {
    await deliveries.enqueue({
      destination: { type: "web", target: threadRef, audienceScopeId: SCOPE },
      text,
      idempotencyKey: randomUUID(),
      provenance: {
        trigger: "cron",
        surface: "cron",
        fireKey: `agent:main:cron:c1:${randomUUID()}`,
        sourceScopeId: SCOPE,
        sourceThreadRef: "agent:main:cron:c1",
      },
    });
    await deliveries.pending("web");
    await new Promise((resolve) => setTimeout(resolve, 200));
  };
  return { session, sessions, shown, reply, threadRef, bus, sendNotices };
}

test("a reply landing in a web chat notifies each unread participant with notifications on once, across instances", async () => {
  const { session, shown, reply } = await cronReplyInto({});
  await reply("Standup in 10 minutes");
  assert.deepEqual(
    shown.map(({ participants, notice }) => ({ participants, notice })),
    [
      {
        participants: ["alice@example.com"],
        notice: { sessionId: session.id, title: "Standups", body: "Standup in 10 minutes" },
      },
    ],
  );
  await reply("Standup now");
  assert.deepEqual(
    shown.map(({ participants, notice }) => [participants, notice?.body]),
    [
      [["alice@example.com"], "Standup in 10 minutes"],
      [["alice@example.com"], "Standup now"],
    ],
  );
});

test("a reply already read, or in an app's edit chat, does not notify", async () => {
  const read = await cronReplyInto({ alice: Date.now() + 60_000 });
  await read.reply("seen");
  const appEdit = await cronReplyInto({}, `app-edit:${randomUUID()}`);
  await appEdit.reply("published");
  assert.deepEqual([...read.shown, ...appEdit.shown], []);
});

test("a fired session sends no reply notification until it has come back to the person", async () => {
  const fired = await cronReplyInto({}, randomUUID(), true);
  await fired.reply("done");
  assert.equal(fired.shown.length, 0);
  await fired.sessions.updateParticipantView(fired.session.id, "alice@example.com", { archived: false });
  await fired.reply("blocked: need a login");
  assert.deepEqual(
    fired.shown.map((event) => event.notice?.body),
    ["blocked: need a login"],
  );
});

test("long replies are cut to fit one session-state event on the Postgres bus", () => {
  const notice = fitReplyNotice({ sessionId: "s", title: "t", body: "é".repeat(5000) });
  const event = {
    threadRef: `web:alice@example.com:${randomUUID()}`,
    sessionId: randomUUID(),
    participants: ["alice@example.com"],
  };
  assert.ok(encodeWirePayload({ ...event, state: "notify", notice, at: Date.now() }));
  assert.ok(notice.body.endsWith("…") && notice.body.length > 3000);
});

test("a reply soon after the person's message stays quiet, while an approval and a long run notify", async () => {
  const { session, sessions, shown, bus, threadRef } = await cronReplyInto({});
  const writer = { sessionId: session.id };
  await sessions.append(writer, { kind: "UserMessage", text: "check CI", body: { speakerId: "alice@example.com" } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await sessions.append(writer, { kind: "AgentMessage", text: "CI is green" });
  bus.emit({ threadRef, sessionId: session.id, state: "idle", at: Date.now() });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(shown.length, 0);
  bus.emit({ threadRef, sessionId: session.id, state: "awaiting_approval", at: Date.now() });
  await until(() => shown.length > 0);
  assert.deepEqual(
    shown.map((event) => event.notice?.body),
    ["CI is green"],
  );
  await sessions.append(writer, { kind: "AgentMessage", text: "deployed" });
  assert.deepEqual(await sessions.claimReplyNotifications(session.id, 60_000), []);
  assert.deepEqual(
    (await sessions.claimReplyNotifications(session.id, 40)).map((claim) => [claim.principalId, claim.text]).sort(),
    [
      ["alice@example.com", "deployed"],
      ["bob@example.com", "deployed"],
    ],
  );
});

test("a mention notifies the person mentioned once, at that message, and counts on their chat until read", async () => {
  const { session, sessions, shown, sendNotices } = await cronReplyInto({});
  const pushed: AddressedReplyNotice[] = [];
  const send = async (notices: readonly AddressedReplyNotice[]) => {
    pushed.push(...notices);
    await sendNotices(notices);
  };
  await sessions.updateTitle(session.id, "Launch");
  const text = "<@Alice@example.com|Alice> and <@bob@example.com|Bob> can you look?";
  const mentions = mentionedPeople(text, "bob@example.com");
  const item = await withMentionNotices(sessions, send).append(
    { sessionId: session.id },
    {
      kind: "UserMessage",
      author: "bob@example.com",
      text,
      body: { name: "Bob", speakerId: "bob@example.com", mentions },
    },
  );
  await until(() => pushed.length > 0);
  const notice = {
    sessionId: session.id,
    title: "Bob in Launch",
    body: "@Alice and @Bob can you look?",
    seq: item.seq,
  };
  assert.deepEqual(pushed, [
    { principalId: "alice@example.com", threadRef: session.threadRef, notice, highSignal: true },
  ]);
  assert.deepEqual(
    shown.map((event) => event.notice),
    [notice],
  );
  const view = (who: string) => sessions.getForParticipant(session.id, who);
  assert.deepEqual(
    [(await view("alice@example.com"))?.mentions, (await view("bob@example.com"))?.mentions],
    [1, undefined],
  );
  await sessions.updateParticipantView(session.id, "alice@example.com", { readAt: Date.now() + 1 });
  assert.equal((await view("alice@example.com"))?.mentions, undefined);
});

test("a claimed reply is pushed to the person's iPhones over APNs, and a dead device token is forgotten", async () => {
  const devices = testMap<ApnsDeviceRecord>(["principalId"]);
  const sent: { environment: string; notification: Notification }[] = [];
  const sender = (environment: string): ApnsSender => ({
    send: async (notification) => {
      sent.push({ environment, notification });
      if (notification.deviceToken !== "bbbb") return { notification, statusCode: 200, headers: {} };
      throw new ApnsError({ statusCode: 410, notification, response: { reason: "Unregistered", timestamp: 0 } });
    },
  });
  const push = createApnsPush({
    devices,
    activity: testMap<WebActivityRecord>(),
    held: testMap<AddressedReplyNotice>(),
    unread: async (pairs) => pairs.map(() => true),
    key: { keyId: "KEY123", teamId: "TEAM456", privateKey: "unused" },
    senders: { development: sender("development"), production: sender("production") },
  });
  await push.register("alice@example.com", {
    token: "aaaa",
    topic: "org.example.qm",
    environment: "production",
    workspace: "https://qm.example.com",
  });
  await push.register("Alice@example.com", { token: "bbbb", topic: "org.example.qm", environment: "development" });
  await push.register("bob@example.com", { token: "cccc", topic: "org.example.qm", environment: "production" });
  const { session, reply, threadRef } = await cronReplyInto({}, randomUUID(), false, push.send);
  await reply("Standup in 10 minutes");
  assert.deepEqual(
    sent
      .map(({ environment, notification }) => [environment, notification.deviceToken, notification.options.topic])
      .sort(),
    [
      ["development", "bbbb", "org.example.qm"],
      ["production", "aaaa", "org.example.qm"],
      ["production", "cccc", "org.example.qm"],
    ],
  );
  const payloadFor = (token: string) =>
    sent.find(({ notification }) => notification.deviceToken === token)?.notification.buildApnsOptions();
  assert.deepEqual(payloadFor("aaaa"), {
    aps: { alert: { title: "Standups", body: "Standup in 10 minutes" }, sound: "default", "thread-id": session.id },
    sessionId: session.id,
    threadRef,
    workspace: "https://qm.example.com",
  });
  assert.equal(payloadFor("cccc")?.workspace, undefined);
  assert.deepEqual((await devices.all()).map((d) => d.token).sort(), ["aaaa", "cccc"]);
});

test("while a person uses QM on the web a plain reply skips their iPhone, and a mention or approval waits until they go quiet unless they read it first", async () => {
  const { session, sessions } = await cronReplyInto({});
  await sessions.append({ sessionId: session.id }, { kind: "AgentMessage", text: "Need your approval" });
  const devices = testMap<ApnsDeviceRecord>(["principalId"]);
  const held = testMap<AddressedReplyNotice>();
  const sent: string[] = [];
  let clock = 1_000_000;
  const sender: ApnsSender = {
    send: async (notification) => {
      sent.push(notification.deviceToken);
      return { notification, statusCode: 200, headers: {} };
    },
  };
  const push = createApnsPush({
    devices,
    activity: testMap<WebActivityRecord>(),
    held,
    unread: async (pairs) => (await sessions.getForParticipants(pairs)).map((s) => s?.unread === true),
    key: { keyId: "KEY123", teamId: "TEAM456", privateKey: "unused" },
    senders: { development: sender, production: sender },
    now: () => clock,
  });
  await push.register("alice@example.com", { token: "aaaa", topic: "org.example.qm", environment: "production" });
  await push.register("bob@example.com", { token: "cccc", topic: "org.example.qm", environment: "production" });
  await push.markWebActive("Alice@example.com");
  await push.markWebActive("carol@example.com");
  const notices = ["alice@example.com", "bob@example.com", "carol@example.com"].map((principalId) => ({
    principalId,
    threadRef: session.threadRef,
    notice: { sessionId: session.id, title: "t", body: "b" },
  }));
  const urgent = notices.map((notice) => ({ ...notice, highSignal: true as const }));
  clock += WEB_ACTIVE_QUIET_MS - 1;
  await push.send([...notices, ...urgent]);
  assert.deepEqual(sent, ["cccc", "cccc"]);
  assert.deepEqual(
    (await held.all()).map(({ principalId }) => principalId),
    ["alice@example.com"],
  );
  await push.releaseDue();
  assert.deepEqual(sent, ["cccc", "cccc"]);
  clock += 1;
  await push.releaseDue();
  assert.deepEqual(sent, ["cccc", "cccc", "aaaa"]);
  await push.markWebActive("alice@example.com");
  await push.send([urgent[0]!]);
  await sessions.updateParticipantView(session.id, "alice@example.com", { readAt: Date.now() + 1 });
  clock += WEB_ACTIVE_QUIET_MS;
  await push.releaseDue();
  assert.deepEqual(await held.all(), []);
  await push.send(notices);
  assert.deepEqual(sent.sort(), ["aaaa", "aaaa", "cccc", "cccc", "cccc"]);
});
