import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { withWebTranscriptDeliveries } from "../src/delivery/web-transcript-delivery.ts";
import { generateKeyPairSync } from "node:crypto";
import { decodeProtectedHeader, importSPKI, jwtVerify } from "jose";
import { createApnsPush, type ApnsDeviceRecord, type ApnsFetch } from "../src/notifications/apns.ts";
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
    watchReplyNotices({ bus, sessions, notifiable, ...(send ? { send } : {}) });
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
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const devices = testMap<ApnsDeviceRecord>(["principalId"]);
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetch: ApnsFetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: init.body });
    const gone = url.endsWith("/bbbb");
    return { status: gone ? 410 : 200, ok: !gone, text: async () => (gone ? '{"reason":"Unregistered"}' : "") };
  };
  const push = createApnsPush({
    devices,
    fetch,
    key: {
      keyId: "KEY123",
      teamId: "TEAM456",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    },
  });
  await push.register("alice@example.com", { token: "aaaa", topic: "org.example.qm", environment: "production" });
  await push.register("Alice@example.com", { token: "bbbb", topic: "org.example.qm", environment: "sandbox" });
  await push.register("bob@example.com", { token: "cccc", topic: "org.example.qm", environment: "production" });
  const { session, reply, threadRef } = await cronReplyInto({}, randomUUID(), false, push.send);
  await reply("Standup in 10 minutes");
  assert.deepEqual(requests.map((r) => r.url).sort(), [
    "https://api.push.apple.com/3/device/aaaa",
    "https://api.sandbox.push.apple.com/3/device/bbbb",
  ]);
  const [first] = requests;
  assert.equal(first?.headers["apns-topic"], "org.example.qm");
  assert.equal(first?.headers["apns-push-type"], "alert");
  assert.deepEqual(JSON.parse(first?.body ?? ""), {
    aps: { alert: { title: "Standups", body: "Standup in 10 minutes" }, sound: "default", "thread-id": session.id },
    sessionId: session.id,
    threadRef,
  });
  const jwt = first?.headers.authorization?.replace("bearer ", "") ?? "";
  assert.equal(decodeProtectedHeader(jwt).kid, "KEY123");
  const spki = publicKey.export({ type: "spki", format: "pem" }).toString();
  assert.equal((await jwtVerify(jwt, await importSPKI(spki, "ES256"))).payload.iss, "TEAM456");
  assert.deepEqual((await devices.all()).map((d) => d.token).sort(), ["aaaa", "cccc"]);
});
