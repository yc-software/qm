import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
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
  fitReplyNotice,
  watchReplyNotices,
  type AddressedReplyNotice,
} from "../src/notifications/reply-notifications.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import type { SessionStateBus, SessionStateEvent } from "../src/runs/session-state-bus.ts";
import { encodeWirePayload } from "../src/runs/postgres-session-state-bus.ts";
import { createMemoryEventBus } from "../src/util/event-bus.ts";
import type { ScopeId } from "../src/types.ts";
import { testRuns } from "./support/live-run.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const SCOPE = personalScope("alice@example.com") as ScopeId;

async function cronReplyInto(
  viewers: { alice?: number; bob?: number },
  thread = randomUUID(),
  fired = false,
  send?: (notices: readonly AddressedReplyNotice[]) => Promise<void>,
) {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const bus: SessionStateBus = createMemoryEventBus<SessionStateEvent>("test");
  const deliveries = withWebTranscriptDeliveries(createDeliveryStore(), sessions, testRuns(), bus);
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
  const notifiable = async () => ["Alice@example.com"];
  for (let instance = 0; instance < 2; instance++)
    watchReplyNotices({
      bus,
      sessions,
      notifiable,
      readers: async (_session, people) => people,
      ...(send ? { send } : {}),
    });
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
  return { session, sessions, shown, reply, threadRef };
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

test("a reply stays unclaimed while the people who may read it cannot be looked up", async () => {
  const bus: SessionStateBus = createMemoryEventBus<SessionStateEvent>("test");
  let claimed = 0;
  watchReplyNotices({
    bus,
    sessions: { claimReplyNotifications: async () => (claimed++, []) },
    notifiable: async () => "everyone",
    readers: () => Promise.reject(new Error("lookup down")),
  });
  bus.emit({ threadRef: "web:alice@example.com:t", sessionId: "s", state: "idle", at: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(claimed, 0);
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
    key: { keyId: "KEY123", teamId: "TEAM456", privateKey: "unused" },
    senders: { development: sender("development"), production: sender("production") },
  });
  await push.register("alice@example.com", { token: "aaaa", topic: "org.example.qm", environment: "production" });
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
    ],
  );
  assert.deepEqual(sent[0]?.notification.buildApnsOptions(), {
    aps: { alert: { title: "Standups", body: "Standup in 10 minutes" }, sound: "default", "thread-id": session.id },
    sessionId: session.id,
    threadRef,
  });
  assert.deepEqual((await devices.all()).map((d) => d.token).sort(), ["aaaa", "cccc"]);
});

test("no iPhone push while the person is using QM on the web, and pushes resume once they go quiet", async () => {
  const devices = testMap<ApnsDeviceRecord>(["principalId"]);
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
    key: { keyId: "KEY123", teamId: "TEAM456", privateKey: "unused" },
    senders: { development: sender, production: sender },
    now: () => clock,
  });
  await push.register("alice@example.com", { token: "aaaa", topic: "org.example.qm", environment: "production" });
  await push.register("bob@example.com", { token: "cccc", topic: "org.example.qm", environment: "production" });
  await push.markWebActive("Alice@example.com");
  const notices = ["alice@example.com", "bob@example.com"].map((principalId) => ({
    principalId,
    threadRef: "web:alice@example.com:t",
    notice: { sessionId: "s", title: "t", body: "b" },
  }));
  clock += WEB_ACTIVE_QUIET_MS - 1;
  await push.send(notices);
  assert.deepEqual(sent, ["cccc"]);
  clock += 1;
  await push.send(notices);
  assert.deepEqual(sent.sort(), ["aaaa", "cccc", "cccc"]);
});
