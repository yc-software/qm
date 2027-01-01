import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { storeMembers, testMember } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Check } from "typebox/value";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import type { IngestEvent } from "../src/surface-cache/types.ts";
import type { SurfaceContextQuery, SurfaceContextResult } from "../src/reach/reach.ts";
import { genericChatPrincipal, createGenericChatSurface } from "../src/surfaces/generic-chat/adapter.ts";
import { GENERIC_CHAT_CLAIM_MS, createGenericChatClient } from "../src/surfaces/generic-chat/client.ts";
import {
  postGenericChatMessage,
  setGenericChatTyping,
  type GenericChatMessages,
} from "../src/surfaces/generic-chat/messages.ts";
import { genericChatSender } from "../src/surfaces/generic-chat/outbound.ts";
import { NON_WEB_PATHS } from "../src/surfaces/contract.ts";
import { createGenericChatApprovals, genericChatCard } from "../src/surfaces/generic-chat/approvals.ts";
import type { KeychainApprovalView } from "../src/credentials/keychain-approval.ts";
import { setGenericChatReaction } from "../src/surfaces/generic-chat/reactions.ts";
import { genericChatAccount, signGenericChat, signGenericChatRequest } from "../src/surfaces/generic-chat/protocol.ts";
import { createDeliveryRelay } from "../src/delivery/relay.ts";
import type { DeliveryStore } from "../src/delivery/delivery-store.ts";
import { buildApp } from "./support/build-app.ts";
import { runNowSettled, settle } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";
import { loadConfig } from "../src/config.ts";
import { scopeId } from "../src/types.ts";
import { createGenericChatNotices, genericChatRunNotice } from "../src/surfaces/generic-chat/notices.ts";
import { runResultDelivery, wireRunResultDeliveries } from "../src/delivery/run-result-delivery.ts";
import type { Run } from "../src/runs/run-store.ts";
import { withTenant } from "../src/tenants/context.ts";
import { ownerUrl, TEST_TENANT } from "./support/test-tenant.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { call as callTool, textOut } from "./support/agent-tools-fixtures.ts";
import { mockHeldTurns } from "./support/mock-agent.ts";
import { configurePublicFetch } from "../src/util/network.ts";
import { startMcpTestServer } from "./support/mcp-test-server.ts";

import { createServer as createApiServer } from "../src/api/server.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

const SECRET = "generic-chat-test-secret-0123456789abcdef";
const ISSUER = "https://idp.example";
const accountTenant = async () => TEST_TENANT;
const NO_BLOBS = { readBlob: async () => Buffer.alloc(0), readFileArtifact: async () => Buffer.alloc(0) };
const PROVENANCE = { trigger: "cron", surface: "partner-chat", fireKey: "f", sourceScopeId: "s", sourceThreadRef: "t" };

interface Received {
  path: string;
  body: Record<string, unknown>;
  signed: boolean;
}

async function fakeGenericChat(status = 200) {
  const received: Received[] = [];
  const messages = new Map<
    string,
    Record<"chat_id" | "thread_id" | "body", unknown> & { actions?: unknown; to?: unknown }
  >();
  let next = 41;
  const keyed = new Map<string, string>();
  const server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      received.push({
        path: req.url ?? "",
        body,
        signed:
          req.headers["x-agent-app-account"] === "7001" &&
          req.headers.authorization === undefined &&
          req.headers["x-agent-app-signature"] ===
            signGenericChatRequest(
              SECRET,
              String(req.headers["x-agent-app-request-timestamp"]),
              "7001",
              req.url ?? "",
              raw,
            ) &&
          Math.abs(Date.now() / 1000 - Number(req.headers["x-agent-app-request-timestamp"])) <= 300,
      });
      const key = String(body.client_message_id);
      const target = messages.get(String(body.message_id));
      const change = status === 200 && (req.url ?? "").startsWith("/agent_app/messages/");
      const id = change ? String(body.message_id) : (keyed.get(key) ?? String(++next));
      if (change && target && req.url === "/agent_app/messages/update")
        Object.assign(target, { body: body.body }, body.actions ? { actions: body.actions } : {});
      else if (change && target) messages.delete(id);
      else if (status === 200 && req.url === "/agent_app/messages" && !(body.recipient_user_id && body.thread_id))
        messages.set(keyed.set(key, id).get(key)!, {
          chat_id: body.chat_id,
          thread_id: body.thread_id,
          body: body.body,
          ...(body.actions ? { actions: body.actions } : {}),
          ...(body.recipient_user_id ? { to: body.recipient_user_id } : {}),
        });
      const privateReply = req.url === "/agent_app/messages" && body.recipient_user_id && body.thread_id;
      let code = change && !target ? 404 : status;
      if (privateReply) code = 422;
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(code === 200 ? { message_id: id } : { error: change ? "message not found" : "nope" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const shown = () => [...messages.entries()].map(([id, m]) => ({ id, ...m }));
  return { url, received, shown, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function event(
  overrides: {
    body?: string;
    mentions?: boolean;
    eventId?: string;
    messageId?: string;
    thread?: string;
    bot?: boolean;
    appPost?: boolean;
    protocol?: 2;
    participation?: "always";
  } = {},
) {
  return {
    ...(overrides.protocol ? { protocol: overrides.protocol } : {}),
    event_id: overrides.eventId ?? "ev-1",
    type: "message.created",
    account: "7001",
    chat: {
      id: "88",
      kind: "group",
      name: "Launch crew",
      ...(overrides.participation ? { participation: overrides.participation } : {}),
      members: [
        { id: "5", email: "ada@example.com", name: "Ada Lovelace" },
        { id: "6", email: "grace@example.com", name: "Grace Hopper" },
        { id: "9", name: "QM", bot: true },
      ],
    },
    ...(overrides.thread ? { thread_id: overrides.thread } : {}),
    message: {
      id: overrides.messageId ?? "1001",
      user: overrides.bot
        ? { id: "9", name: "QM", bot: true }
        : { id: "5", email: "ada@example.com", name: "Ada Lovelace" },
      body: overrides.body ?? "hello there",
      mentions_agent: overrides.mentions ?? false,
      ...(overrides.appPost ? { app_post: true } : {}),
      created_at: "2026-11-02T20:00:00Z",
    },
  };
}

function signed(payload: unknown, at = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(payload);
  const ts = String(at);
  return [ts, signGenericChat(SECRET, ts, raw), raw] as const;
}

async function genericChatApp({ webContinuation = false, allowGuestActions = false } = {}) {
  const genericChat = await fakeGenericChat();
  const config = testConfig({
    dataDir: mkdtempSync(join(tmpdir(), "generic-chat-surface-")),
    ...(allowGuestActions ? { signingSecret: SECRET, apiBaseUrl: genericChat.url } : {}),
    genericChat: { url: genericChat.url, secret: SECRET, issuer: ISSUER, webContinuation },
    emailAuthDomain: "example.com",
  });
  const owner = createPgPool(ownerUrl(config.databaseUrl!).toString());
  await owner.q("INSERT INTO tenant_external_orgs(issuer, org_id, tenant) VALUES ($1, '7001', $2)", [
    ISSUER,
    TEST_TENANT,
  ]);
  if (allowGuestActions)
    await owner.q("UPDATE tenants SET settings = $1 WHERE id = $2", [{ allowGuestActions }, TEST_TENANT]);
  await owner.close();
  const built = buildApp(config);
  built.runtime.start();
  const deliver = (payload: unknown, at?: number) => built.genericChatEvents!(...signed(payload, at));
  const close = async () => {
    await built.runtime.stop();
    await genericChat.close();
  };
  return { built, genericChat: { ...genericChat, close }, deliver };
}

const CONTAINER = "partner-chat:7001:group:88";

test("generic-chat events are rejected unless signed with the shared secret inside five minutes", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const [ts, , raw] = signed(event());
    assert.equal((await built.genericChatEvents!(ts, "v1=00", raw)).status, 401);
    assert.equal((await built.genericChatEvents!(ts, signGenericChat("other-secret", ts, raw), raw)).status, 401);
    assert.equal((await deliver(event(), Math.floor(Date.now() / 1000) - 301)).status, 401);
    assert.equal((await deliver({ event_id: "x" })).status, 400);
    assert.deepEqual(await deliver(event()), { status: 200, body: { ok: true } });
    const rows = await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" });
    assert.deepEqual(
      rows.map((m) => [m.ts, m.authorId, m.authorName, m.text, Boolean(m.self)]),
      [["1793649600.00000000000000001001", "ada@example.com", "Ada Lovelace", "hello there", false]],
    );
    assert.deepEqual(await built.surfaceCache.members(CONTAINER, { surface: "partner-chat" }), [
      "ada@example.com",
      "grace@example.com",
    ]);
  } finally {
    await genericChat.close();
  }
});

function onBothProtocols(name: string, run: (version: { protocol?: 2 }) => Promise<void>) {
  test(name, () => run({}));
  test(`${name}, on protocol 2 as well`, () => run({ protocol: 2 }));
}

onBothProtocols("a direct chat runs with the model picked for that message", async (version) => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const ask = event({ body: "!hold picked", ...version });
    ask.chat.kind = "dm";
    ask.chat.members = [ask.message.user];
    await built.userModelCredentials.setApiKey("ada@example.com", "anthropic", "personal-anthropic");
    await built.config.setPersonalModelAuth("ada@example.com", true, "anthropic");
    await deliver({ ...ask, message: { ...ask.message, model: "claude-sonnet-5" } });
    await settle(async () => !!mockHeldTurns.get("picked"));
    assert.equal(mockHeldTurns.get("picked")?.runtime?.modelId, "claude-sonnet-5");
  } finally {
    mockHeldTurns.release("picked");
    await settle(async () => genericChat.shown().some((m) => m.body === "released picked"));
    await genericChat.close();
  }
});

const MENTIONED =
  "an @-mention, or any message in an always-participating chat, starts a turn whose reply lands in the chat once, even when the event is redelivered";
onBothProtocols(MENTIONED, async (version) => {
  for (const addressing of [{ mentions: true }, { participation: "always" as const }])
    await addressed(addressing, version);
});

async function addressed(addressing: { mentions?: boolean; participation?: "always" }, version: { protocol?: 2 }) {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const mention = event({ body: "!post on it", eventId: "ev-m", messageId: "1002", ...addressing, ...version });
    assert.equal((await deliver(mention)).status, 200);
    assert.equal((await deliver(mention)).status, 200);
    await settle(async () => genericChat.shown().some((m) => m.body === "on it"));
    await new Promise((r) => setTimeout(r, 1_000));
    assert.deepEqual(
      genericChat.shown().map((m) => [m.chat_id, m.thread_id, m.body]),
      [["88", "1002", "on it"]],
    );
    assert.ok(genericChat.received.every((r) => r.signed));
    const session = await built.sessions.getByThread(`${CONTAINER}:1002`);
    assert.equal(session?.surface, "partner-chat");
  } finally {
    await genericChat.close();
  }
}

test("unmentioned chatter goes to the ambient judge, whose worker posts into the chat", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await built.app.setChannelPolicy(CONTAINER, "!engage !post ambient reply", "U-admin");
    assert.equal(
      (await deliver(event({ body: "did the launch slip?", eventId: "ev-amb", messageId: "1003" }))).status,
      200,
    );
    await settle(async () => genericChat.received.some((r) => r.body.body === "ambient reply"));
    const posted = genericChat.received.find((r) => r.body.body === "ambient reply");
    assert.equal(posted?.body.chat_id, "88");
    assert.deepEqual(
      await Promise.all(
        ["ada@example.com", "grace@example.com", "eve@example.com"].map((p) =>
          built.directory.groupMember(CONTAINER, p),
        ),
      ),
      [true, true, false],
    );
    assert.ok(await built.sessions.getByThread(`partner-chat:${CONTAINER}:ambient:1793649600.00000000000000001003`));
  } finally {
    await genericChat.close();
  }
});

test("a protocol 2 group chat with a guest answers its team in a separate external session and turns the guest away", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const guest = { id: "77", email: "eve@elsewhere.test", name: "Eve Guest" };
    const withGuest = (overrides: Parameters<typeof event>[0]) => {
      const e = event({ protocol: 2, ...overrides });
      e.chat.members = [...e.chat.members, guest];
      return e;
    };
    const legacy = event({ body: "!post hi", mentions: true, eventId: "ev-g0", messageId: "1300" });
    legacy.chat.members = [...legacy.chat.members, guest];
    assert.equal((await deliver(legacy)).body.ignored, "unvouched_participants");

    assert.deepEqual(
      await deliver(withGuest({ body: "team question", mentions: true, eventId: "ev-g1", messageId: "1301" })),
      { status: 200, body: { ok: true } },
    );
    const answered = () => genericChat.shown().find((m) => String(m.body).includes("team question"));
    await settle(async () => answered() !== undefined);
    assert.equal(answered()?.thread_id, "1301");
    const session = await built.sessions.getByThread(`guests:${CONTAINER}:1301`);
    assert.equal(session?.surface, "partner-chat");
    assert.equal(await built.sessions.getByThread(`${CONTAINER}:1301`), null);

    const asked = withGuest({ body: "!post leak it", mentions: true, eventId: "ev-g2", messageId: "1302" });
    asked.message.user = guest;
    assert.deepEqual(await deliver(asked), { status: 200, body: { ok: true, ignored: "guest_author" } });
    await settle(async () => genericChat.shown().some((m) => m.thread_id === "1302"));
    assert.deepEqual(
      genericChat
        .shown()
        .filter((m) => m.thread_id === "1302")
        .map((m) => m.body),
      ["I only take requests from the team I work for, so I can't help with this one here."],
    );
    const mirrored = await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" });
    assert.ok(mirrored.some((m) => m.text === "!post leak it" && m.authorName === "Eve Guest"));

    const reaction = {
      ...withGuest({ eventId: "ev-g3", messageId: "1301" }),
      type: "reaction.added",
      reaction: { name: "eyes", user: { id: "5", email: "ada@example.com", name: "Ada Lovelace" } },
    };
    assert.equal((await deliver(reaction)).body.ignored, "guest_chat");
    const click = {
      ...withGuest({ bot: true, appPost: true, eventId: "ev-g4", messageId: "1301" }),
      type: "action.invoked",
      action: { id: "hilo_deny:x", user: guest },
    };
    assert.equal((await deliver(click)).body.ignored, "guest");
  } finally {
    await genericChat.close();
  }
});

test("an internal chat uses only the host-scoped connector and sends its source", (t) => scopedConnector(t, false));
test("a guest chat uses only the host-scoped connector and sends its source", (t) => scopedConnector(t, true));
async function scopedConnector(t: TestContext, guest: boolean) {
  const { built, genericChat, deliver } = await genericChatApp({ allowGuestActions: guest });
  const remote = await startMcpTestServer(t, { stateless: true, json: true });
  configurePublicFetch(new Set([new URL(remote.url).origin]), () => false);
  try {
    const server = { url: remote.url, auth: "organization", attestAudience: "any", updatedBy: "admin" } as const;
    const flags = { catalog: true, attestActor: true, readOnly: true, enabled: true, updatedAt: Date.now() };
    for (const id of ["records", "other"]) await built.mcpServers.put({ ...server, ...flags, id, name: id });
    const ask = event({ protocol: 2, body: "!hold scoped", mentions: true, messageId: "1401" });
    if (guest) ask.chat.members.push({ id: "77", email: "eve@elsewhere.test", name: "Eve Guest" });
    await deliver({ ...ask, message: { ...ask.message, scoped_connector: "records" } });
    await settle(async () => mockHeldTurns.get("scoped") !== undefined);
    const { tools } = mockHeldTurns.get("scoped")!;
    if (guest) {
      const execute = createAgentTools({ current: tools }).find((tool) => tool.name === "execute")!;
      const command = { command: "printf ready", purpose: "Check output" };
      assert.equal(Check(execute.parameters, { ...command, scope: "scratch" }), false);
      assert.equal(textOut(await callTool(execute, { ...command, scope: "scoped" })), "ready\n[exit 0]");
      await assert.rejects(tools.execute(command.command, { scratch: true }), /guests/);
      const ephemeral = createAgentTools({ current: tools }, { ephemeral: true });
      assert.ok(!ephemeral.some((tool) => tool.name === "execute"));
    }
    assert.deepEqual(await tools.mcpTools(), []);
    for (const id of ["records", "other"]) await built.mcpServers.merge(id, { attestAudience: "guests" });
    async function verifyConnector(context: typeof tools) {
      assert.deepEqual(
        (await context.mcpTools())?.map((tool) => tool.name),
        ["records"],
      );
      await assert.rejects(context.callMcpTool("other", { operation: "invoke", tool: "query" }));
      const start = remote.requests.length;
      assert.equal(await context.callMcpTool("records", { operation: "invoke", tool: "query" }), "ran query");
      const call = remote.requests.slice(start).find((r) => r.rpc === "tools/call");
      assert.deepEqual([call?.actor, call?.source], ["ada@example.com", "7001/88/1401"]);
    }
    await verifyConnector(tools);
    if (guest) {
      const result = await tools.cronCreate({ action: "!hold scheduled", schedule: { everyMs: 300000 } });
      assert.ok(result.ok);
      assert.ok((await tools.cronNote(result.cron.id, "Reviewed row 42")).ok);
      const fired = runNowSettled(built.scheduler, result.cron.id);
      try {
        await settle(async () => !!mockHeldTurns.get("scheduled"));
        const turn = mockHeldTurns.get("scheduled")!;
        assert.match(turn.input, /Reviewed row 42/);
        await verifyConnector(turn.tools);
      } finally {
        mockHeldTurns.release("scheduled");
        await fired;
      }
    }
  } finally {
    configurePublicFetch(new Set());
    mockHeldTurns.release("scoped");
    await genericChat.close();
  }
}

test("a guest joining a previously internal group invalidates directory_groups and roomAudience until guests leave", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const scope = scopeId("group", CONTAINER);
    const ada = "ada@example.com";
    const members = [ada, "grace@example.com"].map((id) => ({ id, type: "internal" as const }));
    await storeMembers(
      built.directory,
      members.map((m) => testMember(m.id, m.id)),
    );
    const cap = { actorId: ada, scopeId: scope, audienceScopeId: scope, internalAudience: true, members, exp: 9e15 };
    const guest = { id: "77", email: "eve@elsewhere.test", name: "Eve Guest" };
    const check = async (want: boolean) =>
      assert.deepEqual(
        [
          await built.directory.groupMember(CONTAINER, ada),
          await built.directory.groupMembership(CONTAINER, ada),
          (await built.app.roomAudience(cap)).internalRoom,
          await built.app.authorizesCapabilityScope({ actorId: ada, scopeId: scope }),
          (await withTenant(TEST_TENANT, (tenant) => built.directory.memberRecallRooms?.(tenant, ada)))?.has(scope) ??
            false,
        ],
        Array(5).fill(want),
      );
    const t = Math.floor(Date.now() / 1000) - 10;
    await deliver(event({ eventId: "ev-i0", messageId: "1400" }), t);
    await check(true);
    for (const protocol of [undefined, 2] as const) {
      const n = protocol ? 3 : 1;
      const joined = event({ ...(protocol ? { protocol } : {}), eventId: `ev-g${n}`, messageId: `140${n}` });
      joined.chat.members.push(guest);
      assert.equal((await deliver(joined, t + n)).body.ignored, protocol ? undefined : "unvouched_participants");
      await check(false);
      assert.equal((await deliver(event({ eventId: `ev-o${n}`, messageId: "1410" }), t)).body.ignored, "stale_roster");
      await check(false);
      await deliver(event({ eventId: `ev-r${n}`, messageId: `142${n}` }), t + n + 1);
      await check(true);
    }
    for (const [type, offset] of [
      ["message.updated", 5],
      ["message.deleted", 7],
    ] as const) {
      const left = event({ protocol: 2, eventId: `ev-left-${offset}`, messageId: "1424" });
      left.chat.members = left.chat.members.filter((member) => member.id !== left.message.user.id);
      assert.equal((await deliver({ ...left, type }, t + offset)).body.ignored, "unvouched_participants");
      await check(false);
      assert.deepEqual(await built.surfaceCache.members(CONTAINER, { surface: "partner-chat" }, "internal"), [
        "grace@example.com",
      ]);
      await deliver(event({ eventId: `ev-return-${offset}`, messageId: `142${offset}` }), t + offset + 1);
      await check(true);
    }
    const conflict = event({ eventId: "ev-conf", messageId: "1430" });
    conflict.message.user = { id: "5", email: "eve@elsewhere.test", name: "Eve" };
    assert.equal((await deliver(conflict, t + 9)).body.ignored, "unvouched_participants");
    await check(false);
  } finally {
    await genericChat.close();
  }
});

const FOLLOWED =
  "a thread the agent already posted in is followed without a mention, and an aside between people gets no reply";
onBothProtocols(FOLLOWED, async (version) => {
  const { built, genericChat, deliver: deliverEvent } = await genericChatApp();
  const deliver = (payload: ReturnType<typeof event>) => deliverEvent({ ...payload, ...version });
  try {
    const bodies = () => genericChat.shown().map((m) => [m.thread_id, m.body]);
    await deliver(event({ body: "!post first answer", mentions: true, eventId: "ev-m", messageId: "1008" }));
    const own = async () =>
      (await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat", self: true }))
        .map((m) => [m.sub, m.text])
        .sort();
    await settle(async () => (await own()).some(([, text]) => text === "first answer"));
    await deliver(event({ body: "!post following up", eventId: "ev-thread", messageId: "1011", thread: "1008" }));
    await settle(async () => bodies().some(([, b]) => b === "following up"));
    assert.deepEqual(bodies(), [
      ["1008", "first answer"],
      ["1008", "following up"],
    ]);
    await settle(async () => (await own()).some(([, text]) => text === "following up"));
    assert.deepEqual(await own(), [
      ["1008", "first answer"],
      ["1008", "following up"],
    ]);
    const root = genericChat.shown()[0]!.id;
    await deliver(event({ body: "!post under your post", eventId: "ev-root", messageId: "1012", thread: root }));
    await settle(async () => bodies().some(([, b]) => b === "under your post"));
    assert.deepEqual(bodies().at(-1), [root, "under your post"]);
    await deliver(event({ body: "!post nobody asked", eventId: "ev-other", messageId: "1013", thread: "1001" }));
    await deliver(
      event({ body: "sounds good, see you at lunch", eventId: "ev-aside", messageId: "1015", thread: "1008" }),
    );
    await new Promise((r) => setTimeout(r, 3_000));
    assert.equal(genericChat.shown().length, 3);
    const mirrored = await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" });
    assert.equal(mirrored.find((m) => m.text === "!post first answer")?.handled, true);
    const aside = mirrored.find((m) => m.text === "sounds good, see you at lunch");
    assert.deepEqual([aside?.handled ?? false, aside?.ambientClaimed ?? false], [false, true]);
  } finally {
    await genericChat.close();
  }
});

test("a partner group keeps the latest signed roster even when only the bot remains", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const at = Math.floor(Date.now() / 1000);
    const original = event({ protocol: 2, bot: true });
    original.chat.members.push({ id: "77", name: "Guest", email: "eve@elsewhere.test" });
    const members = () => built.surfaceCache.members(CONTAINER, { surface: "partner-chat" });
    await deliver(original, at);
    assert.deepEqual(await members(), ["ada@example.com", "grace@example.com", "eve@elsewhere.test"]);
    const left = event({ protocol: 2, bot: true, eventId: "ev-left", messageId: "1101" });
    left.chat.members = left.chat.members.filter((person) => person.bot);
    await deliver(left, at + 2);
    assert.deepEqual(await members(), []);
    await deliver({ ...original, event_id: "ev-old" }, at + 1);
    assert.deepEqual(await members(), []);
    await deliver({ ...original, event_id: "ev-new" }, at + 3);
    assert.deepEqual(await members(), ["ada@example.com", "grace@example.com", "eve@elsewhere.test"]);
  } finally {
    await genericChat.close();
  }
});

for (const [allowGuestActions, scoped] of [
  [false, false],
  [true, false],
  [true, true],
] as const) {
  test(`guest chat actions with opt-in ${allowGuestActions} and host selection ${scoped}`, async () => {
    const { built, genericChat, deliver } = await genericChatApp({ allowGuestActions });
    try {
      const ask = event({ protocol: 2, body: "!hold actions", mentions: true, messageId: "1402" });
      ask.chat.members.push({ id: "77", email: "eve@elsewhere.test", name: "Eve Guest" });
      if (scoped && allowGuestActions)
        await built.principalLinks.link({
          principalId: "ada@example.com",
          canonicalId: "web-person",
          evidence: "test: verified sign-in",
          linkedBy: "web-person",
        });
      await deliver(scoped ? { ...ask, message: { ...ask.message, scoped_connector: "records" } } : ask);
      await settle(async () => !!mockHeldTurns.get("actions"));
      const { tools } = mockHeldTurns.get("actions")!;
      const schedule = { everyMs: 300000 };
      const text = "time to review";
      if (!allowGuestActions) {
        assert.throws(() => tools.read("report.txt"), /guests/);
        assert.throws(() => tools.listSkills(), /guests/);
        assert.throws(() => tools.backgroundList(), /guests/);
        assert.throws(() => tools.publish({ entrypoint: "node server.js" }), /guests/);
        assert.throws(() => tools.cronCreate({ schedule, text }), /guests/);
        assert.throws(() => tools.cronList(), /guests/);
        assert.throws(() => tools.setAppPublic("review", true), /guests/);
        return;
      }
      await assert.rejects(tools.execute("pwd", { scratch: true }), /guests/);
      const result = await tools.cronCreate({ schedule, text });
      assert.ok(result.ok, JSON.stringify(result));
      await runNowSettled(built.scheduler, result.cron.id);
      await settle(async () => genericChat.shown().some((m) => m.body === text && m.thread_id === "1402"));
      const id = result.cron.id;
      const { owner, ownerScopeId } = result.cron;
      for (const [actor, scope] of [
        ["grace@example.com", ownerScopeId],
        [owner, scopeId("personal", owner)],
      ] as const) {
        const other = await built.crons.create({
          owner: actor,
          createdBy: actor,
          ownerScopeId: scope,
          schedule,
          message: "private",
        });
        assert.equal((await tools.cronGet(other.id)).ok, false);
        assert.equal((await tools.cronDelete(other.id)).ok, false);
      }
      const list = await tools.cronList();
      assert.ok("crons" in list);
      assert.deepEqual(
        list.crons.map((c) => c.id),
        [id],
      );
      assert.equal((await tools.cronCreate({ schedule, text, recipient: "eve" })).ok, false);
      const task = await tools.cronCreate({ schedule, action: "review the launch" });
      assert.ok(task.ok, JSON.stringify(task));
      await runNowSettled(built.scheduler, task.cron.id);
      await settle(async () =>
        genericChat.shown().some((m) => String(m.body).includes("review the launch") && m.thread_id === "1402"),
      );
      const [fire] = (await built.crons.listFires(task.cron.id)).runs;
      assert.ok(fire!.threadRef.startsWith(`cron:${task.cron.id}:fire:`));
      const [run] = await built.runs.list({ threadRef: fire!.threadRef });
      const origin = run?.request.surfaceOrigin;
      assert.ok(origin?.audience === "external" && origin.guests);
      assert.deepEqual(
        origin.connectorSource,
        scoped ? { connector: "records", account: "7001", chatId: "88", messageId: "1402" } : undefined,
      );
      const update = event({ protocol: 2, eventId: "ev-left", messageId: "1403", bot: true });
      update.chat.members = ask.chat.members.filter((member) => member.id !== "5");
      assert.equal((await built.crons.get(task.cron.id))?.enabled, true);
      const observedAt = Math.floor(Date.now() / 1000) + 1;
      const replay = { ...update, event_id: "ev-replay", chat: ask.chat };
      if (scoped) await deliver(replay, observedAt);
      await deliver(
        { ...update, type: "reaction.added", reaction: { name: "eyes", user: update.chat.members[0] } },
        observedAt,
      );
      const members = () => built.surfaceCache.members(CONTAINER, { surface: "partner-chat" });
      assert.ok(!(await members()).includes("ada@example.com"));
      if (!scoped) await deliver(replay, observedAt);
      await deliver({ ...replay, event_id: "ev-old" }, observedAt - 1);
      assert.ok(!(await members()).includes("ada@example.com"));
      assert.deepEqual(
        await built.surfaceCache.members("guests:" + CONTAINER, { surface: "partner-chat", account: "7001" }),
        [],
      );
      await runNowSettled(built.scheduler, task.cron.id);
      assert.equal((await built.crons.listFires(task.cron.id, { limit: 1 })).runs[0]?.status, "refused");
      await assert.rejects(tools.setAppPublic("other", true), /your own app created in this chat/);
      assert.equal((await tools.shareArtifact({ type: "cron", id, scope: "org" })).ok, false);
    } finally {
      mockHeldTurns.release("actions");
      await settle(async () => genericChat.shown().some((m) => m.body === "released actions"));
      await genericChat.close();
    }
  });
}

test("guest chats use local tools, preserve task scripts and only offer app sharing", async () => {
  const { built, genericChat, deliver } = await genericChatApp({ allowGuestActions: true });
  const owner = "ada@example.com";
  try {
    await storeMembers(built.directory, [testMember(owner)]);
    const ask = event({ protocol: 2, body: "!hold manage", mentions: true });
    ask.chat.members.push({ id: "77", name: "Guest", email: "eve@elsewhere.test" });
    await deliver(ask);
    await settle(async () => !!mockHeldTurns.get("manage"));
    const { tools } = mockHeldTurns.get("manage")!;
    const here = scopeId("group", "guests:" + CONTAINER);
    await selectDefaultSandbox(built, owner, here);
    await tools.write("report.txt", "ready");
    assert.equal((await tools.read("report.txt")).content, "ready");
    const job = await tools.backgroundStart("printf ready", { purpose: "Check job output" });
    const output = await tools.backgroundPoll(job.processId, { waitSeconds: 5 });
    assert.match(job.output + output.chunks, /ready/);
    for (const [scope, name] of [
      [here, "chat-report"],
      [scopeId("org", "default-org"), "org-report"],
    ] as const) {
      const skill = await built.skills.create({
        scopeId: scope,
        createdBy: owner,
        manifest: { name, description: name, body: "Summarize the report.", requiredCapabilities: [] },
      });
      await built.skills.review(skill.id, owner, []);
      await built.skills.publish(skill.id);
    }
    assert.deepEqual(
      (await tools.listSkills()).skills.map((skill) => skill.name),
      ["chat-report"],
    );
    assert.match((await tools.skill("chat-report")).content ?? "", /Summarize the report/);
    assert.equal((await tools.skill("org-report")).content, null);
    const created = await tools.cronCreate({
      action: "check rows",
      schedule: { everyMs: 3600000 },
      script: { command: "true" },
    });
    assert.ok(created.ok, JSON.stringify(created));
    const { id } = created.cron;
    const script = { command: "echo 1" };
    assert.ok((await tools.cronPatch(id, { script })).ok);
    assert.ok((await tools.cronPatch(id, { action: "check other rows" })).ok);
    assert.deepEqual((await built.crons.get(id))?.script, script);
    const definitions = createAgentTools({ current: tools }, { controlTools: true });
    for (const name of ["apps", "cron"]) {
      const tool = definitions.find((t) => t.name === name)!;
      assert.equal(Check(tool.parameters, { action: "share", id, toScope: "org" }), name === "apps");
    }
  } finally {
    mockHeldTurns.release("manage");
    await settle(async () => genericChat.shown().some((m) => m.body === "released manage"));
    await genericChat.close();
  }
});

test("a post into another message's thread keeps the chat id", async () => {
  const { genericChat, deliver } = await genericChatApp();
  try {
    await deliver(
      event({
        body: "!postthread 1793649600.00000000000000001001 over there",
        mentions: true,
        eventId: "ev-pt",
        messageId: "1014",
      }),
    );
    await settle(async () => genericChat.shown().some((m) => m.body === "over there"));
    assert.ok(genericChat.shown().some((m) => m.chat_id === "88" && m.thread_id === "1001" && m.body === "over there"));
  } finally {
    await genericChat.close();
  }
});

test("a turn in a generic-chat thread may schedule into the thread or the whole chat, and a whole-chat cron posts at top level", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await deliver(event({ body: "!post sure", mentions: true, eventId: "ev-c", messageId: "1030" }));
    await settle(async () => genericChat.received.some((r) => r.body.body === "sure"));
    const [run] = await built.runs.list({ threadRef: `${CONTAINER}:1030` });
    assert.deepEqual(run?.request.deliveryCandidates, [
      { target: `${CONTAINER}:1030`, label: "this thread" },
      { target: CONTAINER, label: "Launch crew (the whole chat)" },
    ]);
    const cron = await built.crons.create({
      schedule: { everyMs: 60_000 },
      message: "standup time",
      owner: "ada@example.com",
      createdBy: "ada@example.com",
      ownerScopeId: scopeId("group", CONTAINER),
      destination: { type: "partner-chat", target: CONTAINER, audienceScopeId: scopeId("group", CONTAINER) },
    });
    await runNowSettled(built.scheduler, cron.id);
    await settle(async () => genericChat.received.some((r) => r.body.body === "standup time"));
    const fired = genericChat.received.find((r) => r.body.body === "standup time")?.body;
    assert.equal(fired?.chat_id, "88");
    assert.equal(fired?.thread_id, undefined);
  } finally {
    await genericChat.close();
  }
});

test("generic-chat conversation reads are answered from the mirror", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await deliver(event({ body: "first", eventId: "e1", messageId: "1020" }));
    await deliver(event({ body: "second", eventId: "e2", messageId: "1021" }));
    assert.deepEqual(
      (await readContext(built, { conversationTarget: CONTAINER, count: 10 })).messages.map((m) => [m.author, m.text]),
      [
        ["Ada Lovelace", "first"],
        ["Ada Lovelace", "second"],
      ],
    );
    assert.deepEqual(await readContext(built, { conversationTarget: CONTAINER, count: 10, searchAll: "first" }), {
      messages: [],
      liveSearch: "unconfigured",
    });
  } finally {
    await genericChat.close();
  }
});

async function readContext(built: Awaited<ReturnType<typeof genericChatApp>>["built"], query: SurfaceContextQuery) {
  const request = await built.app.createContextRequest("partner-chat", query);
  let result: SurfaceContextResult | undefined;
  await settle(async () => {
    const r = await built.app.getContextRequest(request.id);
    result = r?.result;
    return r?.status === "done";
  });
  return { ...result!, messages: result!.messages as Array<{ ts: string; text: string; author: string }> };
}

function outboundFor(url: string, deliveries = createMemoryDeliveryStore(), mirrored: IngestEvent[] = []) {
  const send = genericChatSender({
    accountTenant,
    client: createGenericChatClient({ url, secret: SECRET }),
    blobs: NO_BLOBS,
    app: {
      getApproval: async () => null,
      readSurfaceMessages: async () => [],
      ingestSurfaceEvents: async (events) => (mirrored.push(...events), { upserted: events.length }),
    },
  });
  return { deliveries, mirrored, settled: (until: () => Promise<boolean>) => relayUntil(deliveries, send, until) };
}

async function relayUntil(
  deliveries: DeliveryStore,
  send: ReturnType<typeof genericChatSender>,
  until: () => Promise<boolean>,
): Promise<void> {
  const relay = createDeliveryRelay(deliveries, { type: "partner-chat", send, claimMs: GENERIC_CHAT_CLAIM_MS });
  withTenant(TEST_TENANT, () => relay.start());
  try {
    await settle(until);
  } finally {
    await relay.stop();
  }
}

test("generic-chat deliveries are signed posts mirrored as the agent's own", async () => {
  const genericChat = await fakeGenericChat();
  const { deliveries, mirrored, settled } = outboundFor(`${genericChat.url}/`);
  try {
    const surface = createGenericChatSurface({
      kind: "partner-chat",
      deliveries,
      surfaceCache: { readMessages: async () => [] },
    });
    assert.ok(surface.promptHints.linkSyntax.includes(NON_WEB_PATHS));
    await surface.post(
      { surface: "partner-chat", account: "7001", kind: "group", container: "88", thread: "1009" },
      { text: "scheduled hello", provenance: PROVENANCE },
      "cron:fire-1",
    );
    await deliveries.enqueue({
      destination: { type: "partner-chat", target: CONTAINER },
      text: "Here is the full answer",
      attachments: [{ name: "chart.png", mimeType: "image/png", blob: { kind: "inline", data: "" } }] as never,
      idempotencyKey: "run:00000000-0000-4000-8000-000000000001",
    });
    await settled(async () => (await deliveries.pending("partner-chat")).length === 0);
    assert.deepEqual(
      genericChat.received.map((r) => [r.path, r.body, r.signed]),
      [
        [
          "/agent_app/messages",
          { client_message_id: "cron:fire-1", chat_id: "88", thread_id: "1009", body: "scheduled hello" },
          true,
        ],
        [
          "/agent_app/messages",
          {
            client_message_id: "run:00000000-0000-4000-8000-000000000001",
            chat_id: "88",
            body: "Here is the full answer",
          },
          true,
        ],
      ],
    );
    assert.deepEqual(
      mirrored.map((m) => [m.ts.split(".")[1]!.replace(/^0+/, ""), m.sub, m.text, m.self]),
      [
        ["42", "1009", "scheduled hello", true],
        ["43", null, "Here is the full answer", true],
      ],
    );
    assert.equal((await deliveries.pending("partner-chat")).length, 0);
  } finally {
    await genericChat.close();
  }
});

test("generic-chat rejections fail the delivery with the chat's reason while auth and server errors leave it for retry", async () => {
  for (const [status, failedReason] of [
    [404, "generic-chat 404: nope"],
    [401, null],
    [503, null],
  ] as const) {
    const genericChat = await fakeGenericChat(status);
    const { deliveries, settled } = outboundFor(genericChat.url);
    try {
      const d = await deliveries.enqueue({
        destination: { type: "partner-chat", target: CONTAINER },
        text: "hi",
        idempotencyKey: `k-${status}`,
      });
      await settled(async () => genericChat.received.length > 0);
      const after = await deliveries.get(d.id);
      assert.equal(after?.failedReason ?? null, failedReason, String(status));
      assert.equal(after?.deliveredAt, null);
    } finally {
      await genericChat.close();
    }
  }
});

test("generic-chat principals are internal only when vouched for, otherwise external guests", async () => {
  assert.deepEqual(genericChatPrincipal("partner-chat", { id: "5", email: " Ada@Example.com ", name: "Ada" }, true), {
    externalId: "ada@example.com",
    displayName: "Ada",
  });
  assert.deepEqual(genericChatPrincipal("partner-chat", { id: "5", email: "ada@startup.dev", name: "Ada" }, false), {
    externalId: "ada@startup.dev",
    isExternalGuest: true,
    displayName: "Ada",
  });
  assert.deepEqual(genericChatPrincipal("partner-chat", { id: "6", name: "Guest" }, true), {
    externalId: "partner-chat:6",
    isExternalGuest: true,
    displayName: "Guest",
  });
  const reply = "1793649600.00000000000000001003";
  const surface = createGenericChatSurface({
    kind: "partner-chat",
    deliveries: createMemoryDeliveryStore(),
    surfaceCache: {
      readMessages: async (container, opts) =>
        container === "partner-chat:7001:group:42" && opts?.timestamps?.[0] === reply
          ? [{ container, ts: reply, sub: "1000", text: "", createdAt: 0 }]
          : [],
    },
  });
  const principal = genericChatPrincipal("partner-chat", { id: "5", name: "Ada Lovelace" }, false);
  assert.equal(surface.mention({ surface: "partner-chat", account: "7001", id: "5", principal }), "@Ada Lovelace");
  assert.equal(
    await surface.threadTarget?.("partner-chat:7001:group:42", "1793649600.00000000000000001001"),
    "partner-chat:7001:group:42:1001",
  );
  assert.equal(
    await surface.threadTarget?.("partner-chat:7001:group:42:1000", reply),
    "partner-chat:7001:group:42:1000",
  );
  await assert.rejects(
    async () => surface.threadTarget?.("partner-chat:7001:group:42", "not-a-message"),
    /can't reply under/,
  );
});

test("a chat with any member neither the deployment nor the host vouches for, or that is deactivated by hand, is neither mirrored nor answered, while a Slack sync deactivation does not override the host", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const withGuest = event({ body: "!post hi", mentions: true, eventId: "ev-guest", messageId: "1040" });
    withGuest.chat.members.push({ id: "7", email: "founder@startup.dev", name: "Founder" });
    assert.equal((await deliver(withGuest)).status, 200);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.deepEqual(await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" }), []);
    assert.equal(genericChat.received.length, 0);
    assert.deepEqual(await built.runs.list({ threadRef: CONTAINER }), []);
    const unlisted = event({ body: "!post hi", mentions: true, eventId: "ev-unlisted", messageId: "1041" });
    unlisted.message.user = { id: "8", email: "ada@example.com", name: "Not A Member" };
    assert.equal((await deliver(unlisted)).status, 200);
    assert.deepEqual(await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" }), []);
    const vouched = event({ body: "!post hi", mentions: true, eventId: "ev-vouched", messageId: "1042" });
    const founder = { id: "7", email: "founder@startup.dev", name: "Founder", member: true };
    vouched.message.user = founder;
    vouched.chat.members.push(vouched.message.user);
    assert.equal((await deliver(vouched)).body.ignored, undefined);
    await withTenant(TEST_TENANT, () => built.identity.deactivate("founder@startup.dev", "directory-sync"));
    const synced = event({ body: "!post back", mentions: true, eventId: "ev-vouched-sync", messageId: "1044" });
    synced.message.user = founder;
    synced.chat.members.push(founder);
    assert.equal((await deliver(synced)).body.ignored, undefined);
    await settle(async () => genericChat.shown().some((m) => m.thread_id === "1044" && m.body === "back"));
    const unvouched = await withTenant(TEST_TENANT, () => built.identity.classify("founder@startup.dev"));
    assert.equal(unvouched.type, "internal");
    await withTenant(TEST_TENANT, () => built.identity.deactivate("founder@startup.dev"));
    const again = { ...vouched, event_id: "ev-vouched-2", message: { ...vouched.message, id: "1043" } };
    assert.equal((await deliver(again)).body.ignored, "unvouched_participants");
  } finally {
    await genericChat.close();
  }
});

test("generic-chat config requires the url, secret and issuer together", () => {
  const base = { GENERIC_CHAT_URL: "https://chat.example", GENERIC_CHAT_SECRET: "s", GENERIC_CHAT_ISSUER: ISSUER };
  assert.throws(
    () => loadConfig({ GENERIC_CHAT_URL: "https://chat.example", GENERIC_CHAT_SECRET: "s" }),
    /set together/,
  );
  assert.deepEqual(loadConfig({ ...base, GENERIC_CHAT_LABEL: "Acme Chat" }).genericChat, {
    url: "https://chat.example",
    secret: "s",
    issuer: ISSUER,
    label: "Acme Chat",
  });
  assert.equal(loadConfig({ ...base, GENERIC_CHAT_MARK: "M2 2h20v20H2z" }).genericChat?.mark, "M2 2h20v20H2z");
  assert.throws(() => loadConfig({ ...base, GENERIC_CHAT_MARK: '<svg onload="x()"/>' }), /SVG path data/);
});

test("a direct run that ends refused or waiting on an approval, or a message answered without a run, gets one notice in its reply thread", async () => {
  const deliveries = createMemoryDeliveryStore();
  const notices = createGenericChatNotices({ deliveries });
  const destination = { type: "partner-chat", target: `${CONTAINER}:1002` };
  const id = (n: number) => `00000000-0000-4000-8000-00000000001${n}`;
  const run = (n: number, opts: { kind?: string; result?: Record<string, unknown> }) =>
    ({
      id: id(n),
      sessionId: "s",
      status: "done",
      request: {
        surface: "partner-chat",
        deliveryTarget: destination.target,
        origin: { kind: opts.kind ?? "human" },
        addressed: true,
        surfaceTools: true,
        actor: { externalId: "ada@example.com" },
        conversation: { kind: "group", threadRef: destination.target, channelRef: CONTAINER, audience: [] },
        text: "hi",
      },
      ...(opts.result ? { result: opts.result } : {}),
    }) as unknown as Run;
  const ran = [
    run(1, {}),
    run(2, { kind: "ambient", result: { status: "refused", reason: "spent" } }),
    run(4, { result: { status: "ok", reply: "done" } }),
    run(5, { result: { status: "refused", reason: "project membership changed; retry from the current project" } }),
    run(6, { result: { status: "pending_approval" } }),
    run(7, { result: { status: "pending_approval", reason: "Waiting on approval to run it." } }),
  ];
  for (const r of ran) {
    const d = runResultDelivery(r, undefined, genericChatRunNotice);
    if (d) await deliveries.enqueue(d);
  }
  notices.unanswered(
    {
      status: "pending_approval",
      reason: "This conversation is waiting for someone else to resolve a pending approval.",
    },
    destination,
    "notice:m7",
  );
  notices.unanswered({ status: "refused", reason: "empty message" }, destination, "notice:m8");
  notices.unanswered({ status: "silent" }, destination, "notice:m9");
  await settle(async () => (await deliveries.pending("partner-chat")).length === 5);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(
    (await deliveries.pending("partner-chat")).map((d) => [d.idempotencyKey, d.destination.target, d.text]).sort(),
    [
      [
        `run:${id(5)}`,
        destination.target,
        "⚠️ I couldn't finish that turn: project membership changed; retry from the current project",
      ],
      [`run:${id(6)}`, destination.target, "This conversation is waiting on a pending approval."],
      [`run:${id(7)}`, destination.target, "Waiting on approval to run it."],
      ["notice:m7", destination.target, "This conversation is waiting for someone else to resolve a pending approval."],
      ["notice:m8", destination.target, "⚠️ I couldn't finish that turn: empty message"],
    ].sort(),
  );
});

async function agentSaid(built: Awaited<ReturnType<typeof genericChatApp>>["built"], thread: string, pattern: RegExp) {
  let said: string | undefined;
  await settle(async () => {
    const session = await built.sessions.getByThread(thread);
    const items = session ? await built.sessions.getItems(session.id) : [];
    said = items
      .map((i) => (i.kind === "AgentMessage" ? (i as { text?: string }).text : undefined))
      .find((t) => t && pattern.test(t));
    return said !== undefined;
  });
  return said!;
}

test("search inside a generic chat finds the chat's mirrored messages", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await deliver(event({ body: "the launch moved to friday", eventId: "ev-s1", messageId: "1070" }));
    await deliver(event({ body: "!search launch", mentions: true, eventId: "ev-s2", messageId: "1071" }));
    const said = await agentSaid(built, `${CONTAINER}:1071`, /^search\(/);
    assert.match(said, /^search\(cache\) 2 hit\(s\) first=Ada Lovelace:.* coverage=2026-11-02T20:00:00\.000Z$/);
  } finally {
    await genericChat.close();
  }
});

test("reading a thread starts with the message the thread hangs off, once, on the page that reaches it", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await deliver(event({ body: "root question", eventId: "r1", messageId: "1080" }));
    await deliver(event({ body: "elsewhere", eventId: "r2", messageId: "1081" }));
    await deliver(event({ body: "first reply", eventId: "r3", messageId: "1082", thread: "1080" }));
    await deliver(event({ body: "second reply", eventId: "r4", messageId: "1083", thread: "1080" }));
    await deliver(event({ body: "third reply", eventId: "r5", messageId: "1084", thread: "1080" }));
    const read = (count: number, before?: string) =>
      readContext(built, { conversationTarget: `${CONTAINER}:1080`, count, ...(before ? { before } : {}) });
    assert.deepEqual(
      (await read(10)).messages.map((m) => m.text),
      ["root question", "first reply", "second reply", "third reply"],
    );
    const first = await read(2);
    assert.deepEqual(
      first.messages.map((m) => m.text),
      ["second reply", "third reply"],
    );
    assert.equal(first.hasMore, true);
    const second = await read(2, first.nextBefore);
    assert.deepEqual(
      second.messages.map((m) => m.text),
      ["root question", "first reply"],
    );
    assert.equal(second.hasMore, false);
    assert.deepEqual((await read(2, second.messages[0]!.ts)).messages, []);
  } finally {
    await genericChat.close();
  }
});

test("a generic-chat history read returns a long message whole", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const long = `${"a long design note ".repeat(60)}end`;
    await deliver(event({ body: long, eventId: "l1", messageId: "1096" }));
    assert.deepEqual(
      (await readContext(built, { conversationTarget: CONTAINER, count: 5 })).messages.map((m) => m.text),
      [long],
    );
  } finally {
    await genericChat.close();
  }
});

test("an event for a message the agent posted is dropped even before the post is recorded, while its edits and deletes apply to the stored post", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await deliver(event({ body: "!post on the record", mentions: true, eventId: "ev-own", messageId: "1095" }));
    await settle(async () => genericChat.shown().some((m) => m.body === "on the record"));
    const posted = genericChat.shown().find((m) => m.body === "on the record")!;
    const rows = () =>
      built.surfaceCache
        .readMessages(CONTAINER, { surface: "partner-chat" })
        .then((all) => all.filter((m) => m.text === "on the record").map((m) => [Boolean(m.self), Boolean(m.bot)]));
    await settle(async () => (await rows()).length === 1);
    const early = event({ body: "not yet recorded", eventId: "ev-early", messageId: "1199", bot: true, appPost: true });
    assert.deepEqual(await deliver(early), { status: 200, body: { ok: true, ignored: "own_message" } });
    const earlyEdit = event({
      body: "edited early",
      eventId: "ev-early-edit",
      messageId: "1199",
      bot: true,
      appPost: true,
    });
    earlyEdit.type = "message.updated";
    assert.deepEqual(await deliver(earlyEdit), { status: 200, body: { ok: true, ignored: "own_message" } });
    assert.equal(
      (await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" })).some(
        (m) => m.text === "not yet recorded" || m.text === "edited early",
      ),
      false,
    );
    const echo = event({
      body: "on the record",
      eventId: "ev-echo",
      messageId: posted.id,
      thread: "1095",
      bot: true,
      appPost: true,
    });
    assert.deepEqual(await deliver(echo), { status: 200, body: { ok: true, ignored: "own_message" } });
    assert.deepEqual(await rows(), [[true, true]]);
    const own = () =>
      built.surfaceCache
        .readMessages(CONTAINER, { surface: "partner-chat", self: true, includeDeleted: true })
        .then((all) =>
          all
            .filter((m) => m.ts.endsWith(`.${posted.id.padStart(20, "0")}`))
            .map((m) => [m.text, Boolean(m.bot), Boolean(m.editedAt), Boolean(m.deleted)]),
        );
    const updated = event({
      body: "on the record, revised",
      eventId: "ev-echo-edit",
      messageId: posted.id,
      thread: "1095",
      bot: true,
      appPost: true,
    });
    updated.type = "message.updated";
    assert.deepEqual(await deliver(updated), { status: 200, body: { ok: true } });
    assert.deepEqual(await own(), [["on the record, revised", true, true, false]]);
    const deleted = event({
      body: "",
      eventId: "ev-echo-delete",
      messageId: posted.id,
      thread: "1095",
      bot: true,
      appPost: true,
    });
    deleted.type = "message.deleted";
    assert.deepEqual(await deliver(deleted), { status: 200, body: { ok: true } });
    assert.deepEqual(
      (await own()).map((m) => m[3]),
      [true],
    );
    const late = event({
      body: "late revision",
      eventId: "ev-echo-late",
      messageId: posted.id,
      thread: "1095",
      bot: true,
      appPost: true,
    });
    late.type = "message.updated";
    assert.deepEqual(await deliver(late), { status: 200, body: { ok: true } });
    assert.deepEqual(
      (await own()).map((m) => m[3]),
      [true],
    );
    assert.deepEqual(
      (await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" }))
        .filter((m) => m.ts.endsWith(`.${posted.id.padStart(20, "0")}`))
        .map((m) => m.text),
      [],
    );
  } finally {
    await genericChat.close();
  }
});

test("another bot's message is mirrored as a bot's, not the agent's, and does not engage its thread", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    assert.deepEqual(await deliver(event({ body: "bot says hi", eventId: "b1", messageId: "1090", bot: true })), {
      status: 200,
      body: { ok: true },
    });
    const rows = await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat" });
    assert.deepEqual(
      rows.map((m) => [m.text, Boolean(m.self), Boolean(m.bot)]),
      [["bot says hi", false, true]],
    );
    await deliver(event({ body: "!post answering the bot", eventId: "b2", messageId: "1091", thread: "1090" }));
    await new Promise((r) => setTimeout(r, 3_000));
    assert.equal(genericChat.received.length, 0);
    const unlisted = event({ body: "who am i", eventId: "b3", messageId: "1092", bot: true });
    unlisted.message.user = { id: "10", name: "Stranger", bot: true };
    assert.equal((await deliver(unlisted)).body.ignored, "unvouched_participants");
  } finally {
    await genericChat.close();
  }
});

test("a direct chat is only trusted when its author is its one listed person", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const shared = event({ body: "!post private hello", eventId: "d1", messageId: "1100" });
    shared.chat.kind = "dm";
    assert.equal((await deliver(shared)).body.ignored, "not_one_to_one");
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(genericChat.received.length, 0);
    assert.deepEqual(await built.surfaceCache.readMessages("partner-chat:7001:dm:88", { surface: "partner-chat" }), []);
    const direct = event({ body: "!surfacename", eventId: "d2", messageId: "1101" });
    direct.chat.kind = "dm";
    direct.chat.members = direct.chat.members.filter((m) => m.id !== "6");
    assert.deepEqual(await deliver(direct), { status: 200, body: { ok: true } });
    await settle(async () => genericChat.shown().some((m) => m.body === "surface:partner-chat"));
  } finally {
    await genericChat.close();
  }
});

test("a protocol 2 turn is answered by the turn driver: once in a direct chat, and to the asker alone when a group turn fails", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    const direct = event({ body: "!preamble On it.", eventId: "v2-d", messageId: "1201", protocol: 2 });
    direct.chat.kind = "dm";
    direct.chat.members = direct.chat.members.filter((m) => m.id !== "6");
    assert.equal((await deliver(direct)).status, 200);
    assert.equal((await deliver(direct)).status, 200);
    await deliver(event({ body: "!refuse", mentions: true, eventId: "v2-g", messageId: "1202", protocol: 2 }));
    const react = { body: "!react 1793649600.00000000000000001203 tada", mentions: true };
    await deliver(event({ ...react, eventId: "v1-r", messageId: "1203" }));
    await deliver(event({ ...react, eventId: "v2-r", messageId: "1204", protocol: 2 }));
    const messages = () => genericChat.received.filter((r) => r.path === "/agent_app/messages");
    const reacted = () => genericChat.received.filter((r) => r.body.name === "tada").map((r) => r.body.message_id);
    await settle(async () => messages().length >= 3 && reacted().length >= 1);
    await new Promise((r) => setTimeout(r, 1_500));
    const sent = messages();
    const posts = sent.map(({ body }) => [
      body.thread_id,
      body.recipient_user_id,
      String(body.client_message_id).split(":")[0],
      String(body.body).split(" — ")[0],
    ]);
    assert.deepEqual(reacted(), ["1203"]);
    assert.deepEqual(posts.map(String).sort(), [
      ",,run,All clear",
      ",,status,On it.",
      ",5,post,I hit an error and couldn't finish",
      "1203,,post,[not reacted] Reactions aren't supported in this conversation.",
    ]);
    await settle(async () => (await built.deliveries.pending("partner-chat")).length === 0);
    const mirrored = await built.surfaceCache.readMessages(CONTAINER, { surface: "partner-chat", self: true });
    assert.deepEqual(
      mirrored.map((m) => m.sub),
      ["1203"],
    );
  } finally {
    await genericChat.close();
  }
});

test("a thread under one of the agent's older posts is still recognised as engaged", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await built.surfaceCache.ingest(
      Array.from({ length: 600 }, (_, i) => ({
        surface: "partner-chat",
        container: CONTAINER,
        ts: `1793649600.${String(2000 + i).padStart(20, "0")}`,
        authorId: "self",
        text: `earlier post ${i}`,
        self: true,
        bot: true,
        handled: true,
      })),
    );
    await deliver(event({ body: "!post back to this", eventId: "o1", messageId: "2700", thread: "2000" }));
    await settle(async () => genericChat.shown().some((m) => m.body === "back to this"));
    assert.ok(await built.sessions.getByThread(`${CONTAINER}:2000`));
  } finally {
    await genericChat.close();
  }
});

test("generic-chat event and post signatures follow the agent-app scheme", () => {
  const hmac = (data: string) => createHmac("sha256", SECRET).update(data).digest("hex");
  assert.equal(signGenericChat(SECRET, "1793649600", "{}"), `v0=${hmac("v0:1793649600:{}")}`);
  assert.equal(
    signGenericChatRequest(SECRET, "1793649600", "7001", "/agent_app/messages", "{}"),
    `v0=${hmac("v0:1793649600:7001:/agent_app/messages:{}")}`,
  );
});

test("a run-end notice lost before its enqueue is recovered by the run-result sweep, once", async () => {
  const deliveries = createMemoryDeliveryStore();
  const ended = {
    id: "00000000-0000-4000-8000-000000000031",
    tenantId: TEST_TENANT,
    sessionId: "s",
    status: "done",
    finishedAt: Date.now() - 120_000,
    request: {
      surface: "partner-chat",
      deliveryTarget: `${CONTAINER}:1002`,
      origin: { kind: "human" },
      addressed: true,
      surfaceTools: true,
      actor: { externalId: "ada@example.com" },
      conversation: { kind: "group", threadRef: `${CONTAINER}:1002`, channelRef: CONTAINER, audience: [] },
      text: "hi",
    },
    result: { status: "pending_approval", reason: "Waiting on approval to run it." },
  } as unknown as Run;
  const recovery = wireRunResultDeliveries(
    {
      onTerminal: () => () => {},
      terminalFinished: async (cursor: { id: string }) => (cursor.id === "" ? [ended] : []),
      inFlightForThread: async () => [],
    } as unknown as Parameters<typeof wireRunResultDeliveries>[0],
    deliveries,
    undefined,
    undefined,
    genericChatRunNotice,
  );
  assert.equal(await recovery.sweep(), 1);
  assert.equal(await recovery.sweep(), 0);
  assert.deepEqual(
    (await deliveries.pending("partner-chat")).map((d) => [d.idempotencyKey, d.destination.target, d.text]),
    [[`run:${ended.id}`, `${CONTAINER}:1002`, "Waiting on approval to run it."]],
  );
});

test("a retryable failure holds back later posts to the same chat target only", async () => {
  const deliveries = createMemoryDeliveryStore();
  const sent: string[] = [];
  const send = genericChatSender({
    accountTenant,
    blobs: NO_BLOBS,
    app: {
      getApproval: async () => null,
      readSurfaceMessages: async () => [],
      ingestSurfaceEvents: async () => ({ upserted: 0 }),
    },
    client: createGenericChatClient({
      url: "https://chat.example",
      secret: SECRET,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { chat_id: string; body: string };
        sent.push(body.body);
        return body.chat_id === "88"
          ? new Response(JSON.stringify({ error: "busy" }), { status: 503 })
          : new Response(JSON.stringify({ message_id: String(50 + sent.length) }), { status: 200 });
      },
    }),
  });
  for (const [chat, text] of [
    ["88", "first in 88"],
    ["88", "second in 88"],
    ["99", "only in 99"],
  ] as const)
    await deliveries.enqueue({
      destination: { type: "partner-chat", target: `partner-chat:7001:group:${chat}` },
      text,
      idempotencyKey: text,
    });
  await relayUntil(deliveries, send, async () => sent.length >= 2);
  assert.deepEqual(sent.toSorted(), ["first in 88", "only in 99"]);
  assert.deepEqual(
    (await deliveries.pending("partner-chat")).map((d) => d.text),
    ["first in 88", "second in 88"],
  );
});

interface ShownAction {
  id: string;
  label: string;
  style: string;
  user_ids?: string[];
}

for (const origin of [undefined, "https://one.dev.example.test"])
  test(`only the requester settles an approval card (${origin ?? "originless"})`, async () => {
    const { built, genericChat, deliver: send } = await genericChatApp();
    const deliver = (body: Record<string, unknown>) => send({ ...body, origin });
    const account = origin ? genericChatAccount("7001", origin) : "7001";
    const actionNamespace = origin ? `${account}:` : "";
    try {
      const ask = { body: "!paused-approval git push", mentions: true, eventId: "ev-ask", messageId: "1002" };
      await deliver(event({ ...ask, protocol: 2 }));
      const card = () =>
        genericChat.shown().find((m) => String(m.body).includes("git push") && Array.isArray(m.actions));
      await settle(async () => card() !== undefined);
      const posted = card()!;
      const actions = posted.actions as ShownAction[];
      assert.match(String(posted.body), /Approval needed[\s\S]*git push[\s\S]*Flagged as/);
      assert.equal(posted.thread_id, "1002");
      assert.deepEqual(
        actions.map((a) => [a.label, a.style, a.user_ids]),
        [
          ["Allow once", "primary", ["5"]],
          ["Allow session", "default", ["5"]],
          ["Allow always", "default", ["5"]],
          ["Deny", "danger", ["5"]],
        ],
      );
      const click = (eventId: string, user: Record<string, string>) =>
        deliver({
          ...event({ bot: true, appPost: true, messageId: posted.id, thread: "1002", eventId }),
          protocol: 2,
          type: "action.invoked",
          action: { id: actions.at(-1)!.id, user },
        });
      assert.equal(
        (await click("ev-click-1", { id: "77", email: "eve@example.com" })).body.ignored,
        "unvouched_participants",
      );
      await click("ev-click-2", { id: "6", email: "grace@example.com", name: "Grace Hopper" });
      assert.ok(genericChat.shown().some((m) => m.to === "6" && /Only the person who requested/.test(String(m.body))));
      assert.equal(genericChat.received.at(-1)?.body.client_message_id, `action:${actionNamespace}ev-click-2`);
      assert.equal((card()!.actions as ShownAction[]).length, 4);
      await click("ev-click-3", { id: "5", email: "ada@example.com", name: "Ada Lovelace" });
      const [denial] = await built.runs.list({ threadRef: `partner-chat:${account}:group:88:1002` });
      assert.ok(denial?.dedupKey?.startsWith(`partner-chat:action:${actionNamespace}ev-click-3:approval:`));
      const settled = genericChat.shown().find((m) => m.id === posted.id)!;
      assert.deepEqual([settled.body, settled.actions], ["Denied by Ada Lovelace · `git push`", []]);
      await settle(async () => {
        const session = await built.sessions.getByThread(`partner-chat:${account}:group:88:1002`);
        const items = session ? await built.sessions.getItems(session.id) : [];
        return items.some((i) => /declined this pending operation/.test((i as { text?: string }).text ?? ""));
      });
      await new Promise((r) => setTimeout(r, 1_000));
      assert.ok(!genericChat.shown().some((m) => /couldn't finish|waiting on a pending approval/.test(String(m.body))));
    } finally {
      await genericChat.close();
    }
  });

test("a credential request is a card its owner decides from the chat, and a decision made elsewhere clears the posted card", async () => {
  const genericChat = await fakeGenericChat();
  const ask = {
    id: "ask1",
    status: "pending",
    requestedMode: "once",
    requesterScopeId: "group:g1",
    ownerSurfaceUser: { surface: "partner-chat", account: "7001", id: "5" },
  };
  const view = () => ({ ask, service: "github", conversation: "Launch crew" }) as unknown as KeychainApprovalView;
  const decided: unknown[] = [];
  const keychainApprovals = {
    card: async () => view(),
    decide: async (...args: unknown[]) => {
      decided.push(args);
      ask.status = "approved";
      return view();
    },
  };
  const client = createGenericChatClient({ url: genericChat.url, secret: SECRET });
  const app = {
    getApproval: async () => null,
    readSurfaceMessages: async () => [],
    ingestSurfaceEvents: async () => ({ upserted: 1 }),
  };
  const deliveries = createMemoryDeliveryStore();
  const send = genericChatSender({ client, blobs: NO_BLOBS, app, accountTenant, keychainApprovals });
  const destination = { type: "partner-chat", target: `${CONTAINER}:1002`, keychainAskId: "ask1" };
  try {
    await deliveries.enqueue({ destination, text: "notice", idempotencyKey: "ask:ask1:notice" });
    await relayUntil(deliveries, send, async () => genericChat.shown().length === 1);
    const [card] = genericChat.shown();
    assert.equal(
      card!.body,
      "🔒 **Approval needed.**\n\nUse your **github** credential in Launch crew (one-time access).",
    );
    const actions = card!.actions as ShownAction[];
    assert.deepEqual(
      actions.map((a) => [a.label, a.user_ids]),
      [
        ["Allow once", ["5"]],
        ["Allow", ["5"]],
        ["Deny", ["5"]],
      ],
    );
    const actor = { externalId: "ada@example.com" };
    await createGenericChatApprovals({ client, app: app as never, keychainApprovals }).invoke({
      eventId: "ev-1",
      account: "7001",
      kind: "group",
      chat: "88",
      messageId: card!.id,
      actionId: actions[0]!.id,
      userId: "5",
      actor,
    });
    assert.deepEqual(decided, [["ask1", actor, "once"]]);
    const resolved = "**Approved — one-time access.**\n\nUse your **github** credential in Launch crew.";
    assert.deepEqual([genericChat.shown()[0]!.body, genericChat.shown()[0]!.actions], [resolved, []]);
    await deliveries.enqueue({ destination, text: "resolved", idempotencyKey: "ask:ask1:resolved" });
    await relayUntil(deliveries, send, async () => genericChat.received.length === 4);
    assert.deepEqual(
      genericChat.received.slice(2).map((r) => [r.path, r.body.client_message_id, r.body.body, r.body.actions]),
      [
        ["/agent_app/messages", "ask:ask1:notice", resolved, undefined],
        ["/agent_app/messages/update", undefined, resolved, []],
      ],
    );
  } finally {
    await genericChat.close();
  }
});

test("a card names no allowed clicker when the owner's chat identity is unknown or from another account", async () => {
  const card = async (ownerSurfaceUser?: object) => {
    const ask = { id: "a", status: "pending", requesterScopeId: "group:g1", ownerSurfaceUser };
    const keychainApprovals = { card: async () => ({ ask, service: "github", conversation: "c" }) as never };
    const destination = { type: "partner-chat", target: `${CONTAINER}:1002`, keychainAskId: "a" };
    return genericChatCard(
      "partner-chat",
      { app: { getApproval: async () => null }, keychainApprovals },
      { destination, idempotencyKey: "k" },
    );
  };
  for (const owner of [undefined, { surface: "partner-chat", account: "7002", id: "5" }])
    assert.ok((await card(owner))!.actions.every((a) => !a.userIds));
});

test("flagged inputs and incidental matches keep summaries; masked sign-offs show them once", async () => {
  const summary = "Review this request";
  const destination = { type: "partner-chat", target: "room", commandApprovalId: "r1" };
  for (const [kind, command, count] of [
    ["input", summary, 1],
    ["approval", summary, 1],
    ["approval", `echo ${summary}`, 2],
  ] as const) {
    const record = { kind, command, summary, incompleteInput: "secret_pattern", createdAt: 1 };
    const card = await genericChatCard(
      destination.type,
      { app: { getApproval: async () => record as never } },
      { destination, idempotencyKey: "command-approval:r1:1" },
    );
    assert.equal(card?.body.split(summary).length, count + 1);
    assert.deepEqual(
      card?.actions.map((a) => a.id),
      ["hilo_deny:r1"],
    );
  }
});

test("a sign-off shows its action once and leaves just the summary after a decision", async (t) => {
  const chat = await fakeGenericChat();
  t.after(() => chat.close());
  const client = createGenericChatClient({ url: chat.url, secret: SECRET });
  const actor = { externalId: "ada@example.com" };
  const target = `${CONTAINER}:1002`;
  const summary = "Register webhook";
  const command = `${summary}\n{"action":"triage"}`;
  const record = {
    summary,
    command,
    completeText: "signoff",
    createdAt: 1,
    request: { actor, deliveryTarget: target },
  };
  const app = {
    getApproval: async () => record as never,
    turn: async () => ({ status: "queued" as const }),
    readSurfaceMessages: async () => [],
    ingestSurfaceEvents: async () => ({ upserted: 1 }),
  };
  const card = await genericChatCard(
    client.surface,
    { app },
    {
      destination: { type: client.surface, target, commandApprovalId: "r1" },
      idempotencyKey: "command-approval:r1:1",
    },
  );
  assert.ok(card && card.body.includes(command));
  assert.equal(card.body.split(summary).length, 2);
  const posted = await client.post("7001", { client_message_id: card.key, chat_id: "88", body: card.body });
  await createGenericChatApprovals({ client, app }).invoke({
    eventId: "e1",
    account: "7001",
    kind: "group",
    chat: "88",
    messageId: String(posted.message_id),
    actionId: card.actions[0]!.id,
    userId: "5",
    actor,
  });
  assert.equal(chat.shown()[0]?.body, "✅ Allowed once · `Register webhook`");
});

test("a tool call's card lists every argument from the stored call when the command text is cut", async () => {
  const input = { body: "long ".repeat(200).trim(), to: "team@example.com", note: "```literal```" };
  const record = {
    command: JSON.stringify(input).slice(0, 500),
    summary: "Send email",
    reason: "asks each time",
    createdAt: 1,
    call: { tool: "send_email", input, complete: true },
  };
  const card = await genericChatCard(
    "partner-chat",
    { app: { getApproval: async () => record as never } },
    {
      destination: { type: "partner-chat", target: `${CONTAINER}:1002`, commandApprovalId: "r1" },
      idempotencyKey: "command-approval:r1:1",
    },
  );
  assert.equal(
    card!.body,
    [
      "🔒 **Approval needed:** `send_email`",
      "Send email",
      `body: \`${input.body}\`\nto: \`team@example.com\`\nnote:\n` + "````\n```literal```\n````",
      "**Flagged as:** asks each time",
    ].join("\n\n"),
  );
});

test("a status post becomes the final reply in place, and the agent can revise or delete what it posted", async () => {
  const { built, genericChat } = await genericChatApp();
  const deliveries = createMemoryDeliveryStore();
  const ops: GenericChatMessages = {
    client: createGenericChatClient({ url: genericChat.url, secret: SECRET }),
    app: built.app,
  };
  const send = genericChatSender({ ...ops, app: built.app, accountTenant, blobs: NO_BLOBS });
  const thread = { surface: "partner-chat", account: "7001", kind: "group" as const, chat: "88", thread: "1009" };
  const status = () =>
    withTenant(TEST_TENANT, () => postGenericChatMessage(ops, thread, { text: "On it", idempotencyKey: "status:r1" }));
  const deliver = async (destination: Record<string, unknown>, text: string, idempotencyKey: string) => {
    const d = await deliveries.enqueue({
      destination: { type: "partner-chat", target: `${CONTAINER}:1009`, ...destination },
      text,
      idempotencyKey,
    });
    await relayUntil(deliveries, send, async () => (await deliveries.pending("partner-chat")).length === 0);
    return (await deliveries.get(d.id))?.failedReason ?? null;
  };
  const cached = () =>
    built.surfaceCache
      .readMessages(CONTAINER, { surface: "partner-chat", self: true, includeDeleted: true })
      .then((all) => all.map((m) => [m.ts, m.sub, m.text, Boolean(m.editedAt), Boolean(m.deleted)]));
  try {
    const ref = (await status())!;
    assert.equal(await status(), ref);
    assert.deepEqual(await cached(), [[ref, "1009", "On it", false, false]]);

    assert.equal(await deliver({ editRef: ref }, "Here is the answer", "run:r1"), null);
    assert.deepEqual(genericChat.shown(), [{ id: "42", chat_id: "88", thread_id: "1009", body: "Here is the answer" }]);
    assert.deepEqual(await cached(), [[ref, "1009", "Here is the answer", true, false]]);

    assert.equal(await deliver({ edit: { messageTs: ref } }, "Here is the answer, revised", "revise"), null);
    assert.equal(await deliver({ edit: { messageTs: ref } }, " ", "blank"), null);
    assert.deepEqual(
      genericChat.shown().map((m) => m.body),
      ["Here is the answer, revised"],
    );
    assert.equal(
      await deliver({ edit: { messageTs: "1793649600.00000000000000000999" } }, "nothing there", "stray"),
      "generic-chat 404: message not found",
    );

    assert.equal(await deliver({ editRef: "1793649600.00000000000000000999" }, "Posted afresh", "run:r2"), null);
    assert.deepEqual(
      genericChat.shown().map((m) => [m.id, m.body]),
      [
        ["42", "Here is the answer, revised"],
        ["43", "Posted afresh"],
      ],
    );

    assert.equal(await deliver({ delete: { messageTs: ref } }, "", "remove"), null);
    assert.equal(await deliver({ editRef: (await cached())[1]![0] as string }, "", "run:r3"), null);
    assert.deepEqual(genericChat.shown(), []);
    assert.deepEqual(
      (await cached()).map((m) => m[4]),
      [true, true],
    );

    await setGenericChatTyping(ops.client, thread, true);
    await setGenericChatTyping(ops.client, { account: "7001", chat: "88" }, false);
    assert.deepEqual(
      genericChat.received.slice(-2).map((r) => [r.path, r.body, r.signed]),
      [
        ["/agent_app/typing", { chat_id: "88", thread_id: "1009", typing: true }, true],
        ["/agent_app/typing", { chat_id: "88", typing: false }, true],
      ],
    );
  } finally {
    await genericChat.close();
  }
});

test("a react delivery adds the agent's reaction under the chat's own emoji name, and an unknown emoji is refused", async () => {
  const genericChat = await fakeGenericChat();
  const { deliveries, mirrored, settled } = outboundFor(genericChat.url);
  try {
    const react = (emoji: string) =>
      deliveries.enqueue({
        destination: {
          type: "partner-chat",
          target: `${CONTAINER}:1009`,
          react: { messageTs: "1793649600.00000000000000001021", emoji },
        },
        text: "",
        idempotencyKey: `react-${emoji}`,
      });
    await react("thumbsup");
    await react("👍🏽");
    const unknown = await react("not_a_real_emoji");
    await settled(async () => (await deliveries.pending("partner-chat")).length === 0);
    await setGenericChatReaction(
      createGenericChatClient({ url: genericChat.url, secret: SECRET }),
      { account: "7001", chat: "88" },
      "1021",
      ":white_check_mark:",
      false,
    );
    assert.deepEqual(
      genericChat.received.map((r) => [r.path, r.body, r.signed]),
      [
        ["/agent_app/reactions/add", { chat_id: "88", message_id: "1021", name: "+1" }, true],
        ["/agent_app/reactions/add", { chat_id: "88", message_id: "1021", name: "+1", skin_tone: 4 }, true],
        ["/agent_app/reactions/remove", { chat_id: "88", message_id: "1021", name: "white_check_mark" }, true],
      ],
    );
    assert.equal(
      (await deliveries.get(unknown.id))?.failedReason,
      'generic-chat: no emoji is named "not_a_real_emoji"',
    );
    assert.deepEqual(mirrored, []);
  } finally {
    await genericChat.close();
  }
});

test("a person's reaction to the agent's message starts one turn, while the agent's own and reactions it has no stake in start none", async () => {
  const { built, genericChat, deliver } = await genericChatApp();
  try {
    await deliver(event({ body: "!hold live", mentions: true, eventId: "ev-ask", messageId: "1002" }));
    await settle(async () => mockHeldTurns.get("live") !== undefined);
    const reaction = (eventId: string, reactor: "5" | "6" | "9", on: "agent" | "other") => {
      const base = event({ eventId, body: on === "agent" ? "should the bot deploy" : "is the bot around" });
      return {
        ...base,
        protocol: 2,
        type: "reaction.added",
        ...(on === "agent" ? { thread_id: "1002" } : {}),
        reaction: { name: "white_check_mark", user: base.chat.members.find((m) => m.id === reactor) },
        message:
          on === "agent"
            ? { ...base.message, id: "1003", user: { id: "9", name: "QM", bot: true }, app_post: true }
            : { ...base.message, id: "1050" },
      };
    };
    const { protocol: _unversioned, ...unversioned } = reaction("ev-r0", "5", "agent");
    assert.equal((await deliver(unversioned)).status, 400);
    assert.deepEqual((await deliver(reaction("ev-r1", "9", "agent"))).body, { ok: true, ignored: "bot_reaction" });
    assert.deepEqual((await deliver(reaction("ev-r2", "6", "other"))).body, { ok: true, ignored: "no_stake" });
    const approve = reaction("ev-r3", "5", "agent");
    assert.deepEqual((await deliver(approve)).body, { ok: true });
    assert.deepEqual((await deliver(approve)).body, { ok: true });
    const reactionTurns = async () =>
      (await built.runs.list({ threadRef: `${CONTAINER}:1002` }))
        .map((run) => run.request.text)
        .filter((text) => text.startsWith("[Chat reaction]"));
    assert.deepEqual(await reactionTurns(), [
      '[Chat reaction] Ada Lovelace reacted with :white_check_mark: on your message: "should the bot deploy".',
    ]);
  } finally {
    mockHeldTurns.release("live");
    await genericChat.close();
  }
});

for (const enabled of [false, true]) {
  test(`the normal composer continues a private linked chat only when enabled (${enabled})`, async () => {
    const { built, genericChat, deliver } = await genericChatApp({ webContinuation: enabled });
    const server = createApiServer(built.app, { ...built, ...browserSessionDeps, signingSecret: SECRET });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const payload = event({ body: "!preamble Original", messageId: "1001", protocol: 2 });
      payload.chat.kind = "dm";
      payload.chat.members = payload.chat.members.filter((member) => member.id !== "6");
      assert.equal((await deliver(payload)).status, 200);
      await settle(async () => genericChat.shown().some((message) => String(message.body).startsWith("All clear")));
      const threadRef = "partner-chat:7001:dm:88";
      const source = await built.sessions.getByThread(threadRef);
      assert.ok(source);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cookie = browserSessionCookie("ada@example.com");
      const row = await fetch(`${base}/api/sessions/row?id=${source.id}`, { headers: { cookie } });
      assert.equal(row.status, 200);
      assert.equal(((await row.json()) as { session: { canContinue: boolean } }).session.canContinue, enabled);
      const detail = await fetch(`${base}/api/sessions/${source.id}`, { headers: { cookie } });
      assert.equal(detail.status, 200);
      assert.equal(((await detail.json()) as { session: { canContinue: boolean } }).session.canContinue, enabled);
      const list = await fetch(`${base}/api/sessions`, { headers: { cookie } });
      assert.equal(list.status, 200);
      const { sessions } = (await list.json()) as { sessions: { id: string; canContinue: boolean }[] };
      assert.equal(sessions.find((session) => session.id === source.id)?.canContinue, enabled);
      const pin = await fetch(`${base}/api/scope-pins/${source.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json", origin: browserSessionDeps.portalUrl, cookie },
        body: JSON.stringify({ scopeId: source.scopeId }),
      });
      assert.equal(pin.status, 200);
      const pins = await fetch(`${base}/api/scope-pins?scope=${encodeURIComponent(source.scopeId)}`, {
        headers: { cookie },
      });
      assert.equal(pins.status, 200);
      assert.equal(((await pins.json()) as { sessions: { canContinue: boolean }[] }).sessions[0]?.canContinue, enabled);
      const post = (path: string, body: object) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: browserSessionDeps.portalUrl, cookie },
          body: JSON.stringify(body),
        });
      const response = await post("/api/turn", {
        threadRef,
        text: "!hold linked-steer",
        idempotencyKey: "linked-web-continuation",
      });
      const result = (await response.json()) as { runId: string };
      assert.equal(response.status, enabled ? 202 : 403, JSON.stringify(result));
      if (!enabled) return;
      await settle(async () => mockHeldTurns.get("linked-steer") !== undefined);

      const followUp = { threadRef, text: "!preamble Continue here", idempotencyKey: "linked-next-message" };
      const queueOnly = {
        error: "linked_chat_queue_only",
        message: "Messages in this linked conversation can only be queued.",
      };
      const steer = await post("/api/turn", { ...followUp, midTurn: "steer" });
      assert.equal(steer.status, 400);
      assert.deepEqual(await steer.json(), queueOnly);

      const queued = await post("/api/turn", { ...followUp, midTurn: "queue" });
      assert.equal(queued.status, 202);
      const { runId: queuedRunId } = (await queued.json()) as { runId: string };
      const promote = await post(`/api/runs/${result.runId}/signal`, {
        kind: "steer",
        text: followUp.text,
        queuedRunId,
      });
      assert.equal(promote.status, 400);
      const rejected = (await promote.json()) as { error: string; message: string };
      assert.deepEqual({ error: rejected.error, message: rejected.message }, queueOnly);
      assert.equal((await built.runs.get(queuedRunId))?.status, "pending");

      mockHeldTurns.release("linked-steer");
      await settle(async () => (await built.runs.get(queuedRunId))?.status === "done");
      const run = await built.runs.get(queuedRunId);
      assert.equal(run?.sessionId, threadRef);
      assert.equal(run?.request.linkedWebContinuation, true);
      assert.equal((await built.sessions.getByThread(threadRef))?.id, source.id);

      await built.config.setCommandPolicy(source.scopeId, {
        mode: "allowlist",
        rules: [{ pattern: "printf", decision: "require_approval", reason: "test approval" }],
      });
      const pending = await post("/api/turn", {
        threadRef,
        text: "!run printf approved-reply",
        idempotencyKey: "linked-approval",
      });
      assert.equal(pending.status, 202);
      const { runId: sourceRunId } = (await pending.json()) as { runId: string };
      await settle(async () => (await built.runs.get(sourceRunId))?.status === "done");
      const original = await built.runs.get(sourceRunId);
      assert.equal(original?.result?.status, "pending_approval");
      const requestId = original?.result?.pendingApprovals?.[0]?.requestId;
      assert.ok(requestId);
      const resumed = await post(`/api/approvals/${requestId}`, { approved: true, idempotencyKey: "approve-linked" });
      assert.equal(resumed.status, 202);
      const { runId: resumedRunId } = (await resumed.json()) as { runId: string };
      await settle(async () => (await built.runs.get(resumedRunId))?.status === "done");
      const approved = await built.runs.get(resumedRunId);
      assert.deepEqual(approved?.request.linkedWebContinuation, { sourceRunId });
      assert.equal(approved?.result?.reply, "approved-reply");
    } finally {
      mockHeldTurns.release("linked-steer");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await genericChat.close();
    }
  });
}
