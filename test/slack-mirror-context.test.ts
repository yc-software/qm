import { TEST_TENANT } from "./support/test-tenant-id.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSlackHistoryReader } from "../src/slack/history.ts";
import { createConversationSerializer } from "../src/slack/conversation-view.ts";
import { renderConversationView } from "../src/slack/conversation.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { BotIdentity, Directory } from "../src/slack/directory.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testSurfaces } from "./support/single-process.ts";

const ids = { botUserId: "UBOT", ownBotId: "BBOT" } as BotIdentity;
const allow = { externalParticipantsEnabled: async () => true };
const directory = {
  classifyUserCached: async (id: unknown, user: string) => ({ actor: { displayName: user } }),
} as unknown as Directory;

function fixture() {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  const core = {
    readSurfaceMessages: cache.readMessages,
    surfaceHistoryFill: (_tenant: string, c: string, t?: string) => cache.historyFill(ambientTenant(), c, t),
    rememberSurfaceHistory: async (events, fill) => {
      await cache.ingest(events, fill ? { fill } : {});
    },
  } as SlackCoreClient;
  const readHistory = createSlackHistoryReader({
    tenant: TEST_TENANT,
    core,
    ids,
    directory,
    ...allow,
    managed: true,
    setupUrl: "https://qm.test/admin/?setup=slack",
  });
  const client = {
    conversations: {
      history: async () => {
        throw new Error("unexpected history read");
      },
      replies: async () => {
        throw new Error("unexpected replies read");
      },
    },
  };
  return { cache, core, readHistory, client };
}

test("warm thread context follows reordered edits and deletes with no history requests", async () => {
  const { cache, readHistory, client } = fixture();
  await cache.ingest([
    { container: "C1", ts: "2.000000", sub: "1.000000", text: "reply", authorId: "U2" },
    { container: "C1", ts: "1.000000", text: "parent", authorId: "U1" },
    { container: "OTHER", ts: "3.000000", text: "secret" },
  ]);
  await cache.ingest([{ container: "C1", ts: "2.000000", text: "edited", editedAt: 10 }]);
  await cache.ingest([{ container: "C1", ts: "2.000000", text: "stale", handled: true }]);
  const first = await readHistory(client, "C1", "1.000000");
  assert.deepEqual(first.raw.map((m) => m.text).sort(), ["edited", "parent"]);
  assert.match(first.note!, /not a complete/);
  await cache.ingest([{ container: "C1", ts: "2.000000", deleted: true }]);
  assert.deepEqual(
    (await readHistory(client, "C1", "1.000000")).raw.map((m) => m.text),
    ["parent"],
  );
});

test("automatic context renders overheard messages and preserves literal entities and files", async () => {
  const { cache, readHistory, client } = fixture();
  await cache.ingest([
    {
      container: "C1",
      ts: "1000.000001",
      text: "literal &lt;",
      authorId: "U1",
      files: [{ fileId: "F1", name: "notes.txt" }],
    },
    { container: "C1", ts: "1000.000002", text: "answer", self: true },
  ]);
  const serializer = createConversationSerializer({
    ids,
    directory,
    externalParticipantsEnabled: async () => false,
    readHistory,
  });
  const result = await serializer.serializeSlackConversation(
    client,
    { kind: "channel", channel: "C1", ts: "1000.000003", rawText: "trigger", userId: "U1", files: [] },
    { audience: [] },
  );
  assert.equal(result.view.messages.find((m) => m.ts === "1000.000001")?.text, "literal &lt;");
  assert.deepEqual(result.view.messages.find((m) => m.ts === "1000.000001")?.files, ["notes.txt"]);
  const rendered = renderConversationView(result.view);
  assert.ok(rendered.overheard.some((m) => m.text.includes("literal &lt;")));
  assert.match(rendered.header, /stored Slack events/);
});

test("a top-level tag after a multi-day gap still sees earlier channel messages", async () => {
  const { cache, readHistory, client } = fixture();
  const trigger = 1_700_200_000;
  await cache.ingest([
    {
      container: "C1",
      ts: `${trigger - 3 * 86_400}.000001`,
      text: "the Claude key errors when I chat",
      authorId: "U1",
    },
  ]);
  const serializer = createConversationSerializer({
    ids,
    directory,
    externalParticipantsEnabled: async () => false,
    readHistory,
  });
  const result = await serializer.serializeSlackConversation(
    client,
    { kind: "channel", channel: "C1", ts: `${trigger}.000002`, rawText: "help me debug this", userId: "U2", files: [] },
    { audience: [] },
  );
  const overheard = renderConversationView(result.view).overheard;
  const earlier = overheard.find((m) => m.ts === `${trigger - 3 * 86_400}.000001`);
  assert.equal(earlier?.text, "the Claude key errors when I chat");
});

test("a long thread fills one page per read and resumes from its stored boundary after a failure", async () => {
  const { cache, readHistory, client } = fixture();
  await cache.ingest([{ container: "C1", ts: "3.000000", sub: "1.000000", text: "latest reply" }]);
  const from: unknown[] = [];
  client.conversations.replies = (async (args: { oldest?: string }) => {
    from.push(args.oldest);
    if (args.oldest === "1.000000")
      return {
        messages: [
          { ts: "1.000000", text: "parent" },
          { ts: "1.500000", text: "first", thread_ts: "1.000000" },
        ],
        has_more: true,
      } as never;
    if (from.length === 2) throw new Error("timeout");
    return { messages: [{ ts: "2.000000", text: "middle", thread_ts: "1.000000" }] } as never;
  }) as never;
  const partial = await readHistory(client, "C1", "1.000000");
  assert.deepEqual(
    [partial.raw.map((m) => m.text).sort(), partial.hasMore],
    [["first", "latest reply", "parent"], true],
  );
  assert.match((await readHistory(client, "C1", "1.000000")).note!, /could not be read: timeout/);
  const filled = await readHistory(client, "C1", "1.000000");
  assert.deepEqual(filled.raw.map((m) => m.text).sort(), ["first", "latest reply", "middle", "parent"]);
  const stored = await readHistory(client, "C1", "1.000000");
  assert.deepEqual(stored.raw.map((m) => m.text).sort(), ["first", "latest reply", "middle", "parent"]);
  assert.deepEqual(from, ["1.000000", "1.500000", "1.500000"]);
});

test("partial mirror retains Slack throttling guidance", async () => {
  const { cache, readHistory, client } = fixture();
  await cache.ingest([{ container: "C1", ts: "2.000000", sub: "1.000000", text: "reply" }]);
  client.conversations.replies = async () => {
    throw { code: "slack_webapi_rate_limited_error", retryAfter: 60 };
  };
  const result = await readHistory(client, "C1", "1.000000");
  assert.equal(result.raw.length, 1);
  assert.match(result.note!, /60/);
  assert.match(result.note!, /https:\/\/qm.test\/admin/);
});

test("external audience is rejected before reading mirror or Slack", async () => {
  const serializer = createConversationSerializer({
    ids,
    directory,
    externalParticipantsEnabled: async () => false,
    readHistory: async () => {
      throw new Error("unauthorized read");
    },
  });
  const result = await serializer.serializeSlackConversation(
    {},
    { kind: "channel", channel: "C1", ts: "1", files: [] },
    { audience: [{ externalId: "U1", isExternalGuest: true }] },
  );
  assert.deepEqual(result.view.messages, []);
});

test("failed reads preserve the triggering event in automatic context", async () => {
  const serializer = createConversationSerializer({
    ids,
    directory,
    externalParticipantsEnabled: async () => false,
    readHistory: async () => {
      throw new Error("storage unavailable");
    },
  });
  const result = await serializer.serializeSlackConversation(
    {},
    { kind: "channel", channel: "C1", ts: "1", rawText: "trigger", files: [] },
    { audience: [] },
  );
  assert.equal(result.view.messages[0]?.text, "trigger");
  assert.match(result.view.contextNote!, /could not be read/);
});

test("NUL sanitization retains literal backslash-u text and marks stale messages handled", async () => {
  const { cache } = fixture();
  await cache.ingest([{ container: "C1", ts: "1", text: "a\0b \\u0000", editedAt: 10 }]);
  await cache.ingest([{ container: "C1", ts: "1", text: "old", handled: true }]);
  const [message] = await cache.readMessages("C1");
  assert.equal(message?.text, "ab \\u0000");
  assert.equal(message?.handled, true);
});

test("read_thread, whats_new and mirror search retain coverage notes and container isolation", async () => {
  const { createSurfaceToolDeps } = await import("../src/surfaces/surface-tools.ts");
  const { cache } = fixture();
  await cache.ingest([
    { container: "C1", ts: "1.000000", text: "match here" },
    { container: "SECRET", ts: "2.000000", text: "match secret" },
  ]);
  await cache.ingest([], { fill: { container: "C1", boundaryTs: "1700000000.000000", complete: false } });
  const tools = createSurfaceToolDeps({
    tenant: ambientTenant(),
    deps: {
      surfaces: testSurfaces(),
      deliveries: {},
      surfaceCache: cache,
      surfaceContext: {
        pull: async (_: string, query: { before?: string }) => ({
          messages: [{ ts: "2.000000", threadTs: "1.000000", text: "reply" }],
          note: "partial context",
          hasMore: true,
          nextBefore: `${query.before ?? ""}2.000000`,
        }),
      },
    },
    input: { surface: "slack", surfaceTools: true },
    actor: { id: "U1" },
    conversation: { kind: "channel" },
    defaultDestination: { type: "slack", target: "C1:1.000000" },
  } as unknown as import("../src/surfaces/surface-tools.ts").SurfaceToolsContext)!;
  assert.equal((await tools.readThread()).message, "partial context");
  assert.equal((await tools.readThread({ before: "0.5" })).nextBefore, "0.52.000000");
  assert.equal((await tools.whatsNew()).message, "partial context");
  const search = await tools.search("match", { source: "mirror" });
  assert.equal(search.source, "cache");
  assert.equal(search.coverageSince, "2023-11-14T22:13:20.000Z");
  assert.deepEqual(
    search.hits?.map((m) => m.snippet),
    ["match here"],
  );
});

test("backfilled edit timestamps reject older delayed edit events", async () => {
  const { cache, readHistory, client } = fixture();
  client.conversations.replies = async () =>
    ({ messages: [{ ts: "1.000000", text: "latest edit", edited: { ts: "20.000000" } }] }) as never;
  await readHistory(client, "C1", "1.000000");
  await cache.ingest([{ container: "C1", ts: "1.000000", text: "delayed old edit", editedAt: 10_000 }]);
  const [message] = await cache.readMessages("C1");
  assert.equal(message?.text, "latest edit");
  assert.equal(message?.editedAt, 20_000);
  assert.equal((await readHistory(client, "C1", "1.000000")).raw[0]?.text, "latest edit");
});

test("surface context combines channel coverage and thread rate-limit notes", async () => {
  const { createSurfaceContextFulfiller } = await import("../src/slack/surface-context.ts");
  let outcome: any;
  const opts = {
    core: {
      fulfillContextRequest: async (_id: string, result: any) => {
        outcome = result;
      },
    } as SlackCoreClient,
    directory,
    ...allow,
    serializer: {
      shapeRecentMessages: async () => [],
    } as unknown as import("../src/slack/conversation-view.ts").ConversationSerializer,
    botToken: "test",
    clientOptions: {},
    readHistory: async (_client: any, _channel: string, thread?: string) => ({
      raw: [],
      hasMore: false,
      note: thread
        ? "Retry in 60 seconds; setup: https://qm.test/admin/?setup=slack"
        : "Stored events may be incomplete.",
    }),
  };
  await createSurfaceContextFulfiller(opts).fulfillSurfaceContext({}, {
    id: "request",
    query: { conversationTarget: "C1:1.0" },
  } as import("../src/api/slack-core-client.ts").SurfaceContextRequest);
  assert.match(outcome.result.note, /Stored events/);
  assert.match(outcome.result.note, /60 seconds/);
  assert.match(outcome.result.note, /setup=slack/);
  const ext = createSurfaceContextFulfiller({ ...opts, externalAccess: true });
  await ext.fulfillSurfaceContext({}, { id: "e", query: { channelId: "C1" } } as any);
  assert.match(outcome.error, /external Slack/);
});

test("surface context keeps a successful channel page when an empty thread is throttled", async () => {
  const { createSurfaceContextFulfiller } = await import("../src/slack/surface-context.ts");
  let outcome: any;
  const fulfiller = createSurfaceContextFulfiller({
    core: {
      fulfillContextRequest: async (_id, result) => {
        outcome = result;
      },
    } as SlackCoreClient,
    directory,
    ...allow,
    serializer: {
      shapeRecentMessages: async (_client: unknown, raw: import("../src/slack/payloads.ts").SlackHistoryMessage[]) =>
        raw.map((m) => ({ ts: m.ts!, text: m.text!, name: "Alice" })),
    } as unknown as import("../src/slack/conversation-view.ts").ConversationSerializer,
    botToken: "test",
    clientOptions: {},
    historyRateLimitOptions: { managed: true, setupUrl: "https://qm.test/admin/?setup=slack" },
    readHistory: async (_client, _channel, thread) => {
      if (thread) throw { code: "slack_webapi_rate_limited_error", retryAfter: 60 };
      return {
        raw: [{ ts: "1.0", text: "stored channel message" }],
        hasMore: false,
        note: "Stored events may be incomplete.",
      };
    },
  });
  await fulfiller.fulfillSurfaceContext({}, {
    id: "request",
    query: { conversationTarget: "C1:2.0" },
  } as import("../src/api/slack-core-client.ts").SurfaceContextRequest);
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.result.messages[0].text, "stored channel message");
  assert.match(outcome.result.note, /Stored events/);
  assert.match(outcome.result.note, /60/);
  assert.match(outcome.result.note, /setup=slack/);
});

test("deleted messages do not consume context page slots or reappear through fallback", async () => {
  const { cache, readHistory, client } = fixture();
  const ts = (n: number) => String(n).padStart(6, "0");
  await cache.ingest(Array.from({ length: 205 }, (_, i) => ({ container: "C1", ts: ts(i), text: "message" })));
  await cache.ingest([{ container: "C1", ts: ts(204), deleted: true }]);
  const page = await readHistory(client, "C1");
  assert.equal(page.raw.length, 200);
  assert.equal(page.raw[0]?.ts, ts(4));
  assert.equal(page.raw.at(-1)?.ts, ts(203));
  await cache.ingest([{ container: "C2", ts: "2.0", sub: "1.0", deleted: true }]);
  client.conversations.replies = async () =>
    ({
      messages: [
        { ts: "1.0", text: "parent" },
        { ts: "2.0", thread_ts: "1.0", text: "deleted reply" },
      ],
    }) as never;
  assert.deepEqual(
    (await readHistory(client, "C2", "1.0")).raw.map((m) => m.ts),
    ["1.0"],
  );
});

test("shared-app mirror reads retain stored history beyond the shared page size", async () => {
  const { cache, readHistory, client } = fixture();
  const messages = Array.from({ length: 30 }, (_, i) => ({
    ts: `${1000 + i}.000000`,
    text: `message ${i}`,
    user: "U1",
  }));
  await cache.ingest(messages.map((m) => ({ container: "C1", ts: m.ts, text: m.text, authorId: m.user })));
  assert.equal((await readHistory(client, "C1")).raw.length, 30);
});

test("thread history keeps file references and authors but only current files are turn attachments", async () => {
  const serializer = createConversationSerializer({
    ids,
    directory,
    externalParticipantsEnabled: async () => false,
    readHistory: async () => ({
      hasMore: false,
      raw: [
        { ts: "1000.000001", user: "U1", text: "Review the notes", files: [{ id: "FOLD", name: "old-notes.txt" }] },
        {
          ts: "1000.000002",
          thread_ts: "1000.000001",
          user: "UBOT",
          bot_id: "BBOT",
          text: "Shall I summarize those notes?",
        },
      ],
    }),
  });
  const { view } = await serializer.serializeSlackConversation(
    {},
    {
      kind: "channel",
      channel: "C1",
      threadTs: "1000.000001",
      ts: "1000.000003",
      rawText: "yes",
      userId: "U2",
      files: [{ id: "FCURRENT", name: "current.txt" }],
    },
    { audience: [] },
  );
  const rendered = renderConversationView(view);
  assert.equal(rendered.overheard[0]?.name, "U1");
  assert.deepEqual(rendered.overheard[0]?.files, ["old-notes.txt"]);
  assert.equal(rendered.overheard[1]?.role, "self");
  assert.match(rendered.overheard[1]!.text, /Shall I summarize/);
});

test("automatic context keeps the thread parent and recent exchange but excludes old channel chatter", async () => {
  const raw = [
    { ts: "1.000000", user: "U1", text: "ancient unrelated message" },
    { ts: "100000.000000", user: "U1", text: "thread parent" },
    ...Array.from({ length: 50 }, (_, i) => ({
      ts: `${100001 + i}.000000`,
      user: "U2",
      thread_ts: "100000.000000",
      text: `reply ${i}`,
    })),
  ];
  const serializer = createConversationSerializer({
    ids,
    directory,
    externalParticipantsEnabled: async () => false,
    readHistory: async () => ({ raw, hasMore: false }),
  });
  const { view } = await serializer.serializeSlackConversation(
    {},
    {
      kind: "channel",
      channel: "C1",
      ts: "100060.000000",
      rawText: "go",
      userId: "U1",
      files: [],
    },
    { audience: [] },
  );
  assert.equal(view.messages.length, serializer.recentMessageWindow + 1);
  assert.equal(view.messages[0]?.text, "thread parent");
  assert.equal(view.messages.at(-2)?.text, "reply 49");
  assert.equal(
    view.messages.some((m) => m.text === "ancient unrelated message" || m.text === "reply 0"),
    false,
  );
});

for (const source of ["mirror", "explicit-live"] as const) {
  test(`own status cards are excluded from ${source} history and backfill`, async () => {
    const f = fixture();
    const messages = [
      { user: "U1", ts: "1", text: "question" },
      { user: "UBOT", ts: "2", text: "Working", blocks: [{ type: "task_card", task_id: "qm_status:test" }] },
      { user: "UBOT", ts: "3", text: "ordinary answer" },
      { user: "UOTHER", ts: "4", text: "other bot task", blocks: [{ type: "task_card", task_id: "qm_status:other" }] },
      {
        user: "UBOT",
        ts: "5",
        text: "On it.",
        blocks: [{ type: "section" }, { type: "task_card", task_id: "qm_status:t" }],
      },
    ];
    const read = createSlackHistoryReader({ tenant: TEST_TENANT, core: f.core, ids, directory, ...allow });
    const client = { conversations: { history: async () => ({ messages }), replies: async () => ({ messages }) } };
    const result = await read(client, "C1", "1", undefined, false, source === "explicit-live");
    assert.deepEqual(
      result.raw.map((m) => m.ts),
      ["1", "3", "4", "5"],
    );
    assert.ok(!(await f.cache.readMessages("C1", { limit: 100 })).some((m) => m.ts === "2"));
    const expanded = await read(client, "C1", undefined, undefined, true, source === "explicit-live");
    assert.ok(!expanded.raw.some((m) => m.ts === "2"));
  });
}

test("explicit live context verifies reactions and never substitutes mirrored data on failure", async () => {
  const { createSurfaceContextFulfiller } = await import("../src/slack/surface-context.ts");
  const { core, client } = fixture();
  const calls: unknown[] = [];
  const historyClient = {
    conversations: {
      history: async (args: unknown) => {
        calls.push(args);
        return {
          messages: [
            { ts: "2.5", user: "UBOT", text: "Working", blocks: [{ type: "task_card", task_id: "qm_status:test" }] },
            {
              ts: "2.0",
              text: "complete",
              user: "U1",
              reactions: [{ name: "white_check_mark", count: 2, users: ["U2"] }],
            },
            { ts: "1.0", text: "waiting", user: "U1" },
          ],
          has_more: true,
        };
      },
      replies: async () => ({ messages: [{ ts: "1.0", text: "waiting", user: "U1" }] }),
    },
  };
  const readHistory = createSlackHistoryReader({ tenant: TEST_TENANT, core, ids, directory, ...allow, historyClient });
  let outcome: any;
  const fulfiller = createSurfaceContextFulfiller({
    core: {
      fulfillContextRequest: async (_id, result) => {
        outcome = result;
      },
    } as SlackCoreClient,
    directory,
    ...allow,
    serializer: createConversationSerializer({
      ids,
      directory,
      readHistory,
      externalParticipantsEnabled: async () => false,
    }),
    botToken: "test",
    clientOptions: {},
    historyClient,
    readHistory,
  });
  const request = {
    id: "live",
    query: { conversationTarget: "C1", count: 2, before: "3.0", live: true },
  } as import("../src/api/slack-core-client.ts").SurfaceContextRequest;
  await fulfiller.fulfillSurfaceContext(client, request);
  assert.equal(outcome.error, undefined);
  assert.deepEqual(
    outcome.result.messages.map((m: any) => m.reactions),
    [[], [{ name: "white_check_mark", count: 2 }]],
  );
  assert.deepEqual(calls, [{ channel: "C1", limit: 200, latest: "3.0", inclusive: false }]);
  assert.equal(outcome.result.hasMore, true);
  assert.equal(outcome.result.nextBefore, "1.0");
  request.query.conversationTarget = "C1:1.0";
  await fulfiller.fulfillSurfaceContext(client, request);
  assert.match(outcome.error, /truncated channel history/);
  assert.equal(outcome.result, undefined);
  historyClient.conversations.replies = async () => {
    throw new Error("missing_scope");
  };
  await fulfiller.fulfillSurfaceContext(client, request);
  assert.match(outcome.error, /missing_scope/);
  assert.equal(outcome.result, undefined);
  historyClient.conversations.replies = async () => ({ messages: [{ ts: "1.0", text: "waiting", user: "U1" }] });
  request.query.conversationTarget = "C1";
  historyClient.conversations.history = async () => {
    throw new Error("live source unavailable");
  };
  await fulfiller.fulfillSurfaceContext(client, request);
  assert.match(outcome.error, /live source unavailable/);
  assert.equal(outcome.result, undefined);
  request.query.conversationTarget = "C1:1.0";
  await fulfiller.fulfillSurfaceContext(client, request);
  assert.match(outcome.error, /live source unavailable/);
  assert.equal(outcome.result, undefined);
  request.query.conversationTarget = "C1";
  historyClient.conversations.history = async () => ({
    messages: [{ ts: "2.0", subtype: "channel_join", text: "joined", user: "U1" }],
    has_more: true,
  });
  await fulfiller.fulfillSurfaceContext(client, request);
  assert.match(outcome.error, /only filtered messages/);
  assert.equal(outcome.result, undefined);
});

test("explicit live reads reject truncated threads instead of returning an unusable backward cursor", async () => {
  const f = fixture();
  const read = createSlackHistoryReader({ tenant: TEST_TENANT, core: f.core, ids, directory, ...allow, managed: true });
  const client = {
    conversations: {
      replies: async ({ limit }: { limit: number }) => ({
        messages: Array.from({ length: limit }, (_, i) => ({ ts: `${i + 1}.0`, text: `reply ${i}` })),
        has_more: true,
      }),
    },
  };
  await assert.rejects(read(client, "C1", "1.0", undefined, false, true), /thread exceeds the history limit/);
});

test("a reply another of the deployment's bots wrote is not read back as this bot's own", async () => {
  const f = fixture();
  await f.cache.ingest([
    { container: "C7", ts: "1", text: "root <@UADA>", authorId: "U1", mentionsSelf: true },
    { container: "C7", ts: "2", sub: "1", text: "on it", botId: "BADA", bot: true, self: true },
  ]);
  const { raw } = await createSlackHistoryReader({ tenant: TEST_TENANT, core: f.core, ids, directory, ...allow })(
    {},
    "C7",
    "1",
    "3",
  );
  assert.deepEqual(
    raw.map((m) => [m.user, m.bot_id]),
    [
      ["U1", undefined],
      [undefined, "BADA"],
    ],
  );
});
