import { testTenant } from "./support/test-tenant.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import bolt from "@slack/bolt";
import { createMirror } from "../src/slack/mirror.ts";
import { registerSlackEvents } from "../src/slack/events.ts";
import { createDirectory, type BotIdentity } from "../src/slack/directory.ts";
import { createTurnHandler, type TurnHandler } from "../src/slack/turn-handler.ts";
import { toEvent } from "../src/api/routes/surface-cache.ts";
import { createSlackHistoryReader } from "../src/slack/history.ts";
import { createDeduper, createThreadTracker } from "../src/slack/lib.ts";
import { createDeferredEnvelopeAck } from "../src/slack/deferred-ack.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { settle } from "./support/settle.ts";

const ids: BotIdentity = {
  botUserId: "UBOT",
  ownBotId: "BBOT",
  ownTeamId: "T1",
  botHandle: "qm",
  ownWorkspaceUrl: "",
  identityMode: "slack-id",
};

function fixture(
  options: {
    ingest?: (events: any[]) => Promise<void>;
    external?: boolean;
    directory?: any;
    stake?: TurnHandler["threadFollower"];
    siblings?: BotIdentity[];
    account?: string;
  } = {},
) {
  const events: any[] = [];
  const rooms: string[] = [];
  const dispatches: any[] = [];
  const refreshes: any[] = [];
  const inbox: any[] = [];
  const directory = options.directory ?? {
    forceDirectorySync: async (...args: any[]) => {
      refreshes.push(args);
    },
    getChannelInfo: async () => ({ id: "C1" }),
    isAllInternalRoom: async (_client: unknown, id: string) => id === "C1" || id === "D1",
    classifyUserCached: async (_client: unknown, id: string) => ({
      ok: true,
      actor: { externalId: id, displayName: "Teammate" },
    }),
  };
  const account = options.account ?? "default";
  const persona = options.account ? { personaId: "a" } : {};
  const twoBots = options.siblings ? { siblings: () => options.siblings! } : {};
  const mirror = createMirror({
    account,
    core: {
      ingestSurfaceEvents:
        options.ingest ??
        (async (batch: any[]) => {
          events.push(...batch);
        }),
      holdRoom: async (container: string, source: { assistant: string }, left?: string) => {
        rooms.push([container, source.assistant, left ?? ""].join());
      },
    } as any,
    ids,
    directory,
    externalParticipantsEnabled: async () => options.external ?? false,
    ...twoBots,
  });
  const app = new bolt.App({
    receiver: { init() {}, async start() {}, async stop() {} } as any,
    authorize: async () => ({
      botToken: "xoxb-test",
      botId: ids.ownBotId,
      botUserId: ids.botUserId,
      teamId: ids.ownTeamId,
    }),
    ignoreSelf: false,
  });
  app.error(async () => {});
  registerSlackEvents(app, {
    ...twoBots,
    ...persona,
    inboxMessage: (...args: any[]) => {
      inbox.push(args);
    },
    ids,
    mirror,
    directory,
    deduper: createDeduper(),
    externalParticipantsEnabled: async () => options.external ?? false,
    handler: {
      dispatch: async (...args: any[]) => {
        dispatches.push(args);
      },
      threadFollower: options.stake ?? (async () => undefined),
      handleReactionEvent: async (...args: any[]) => {
        dispatches.push(args);
      },
    } as any,
  });
  async function fire(event: Record<string, unknown>, gate?: ReturnType<typeof createDeferredEnvelopeAck>) {
    await app.processEvent({
      body: { type: "event_callback", team_id: "T1", event_id: "Ev1", event },
      ack: gate?.ack ?? (async () => {}),
      customProperties: { ackGate: gate?.gate },
    });
    gate?.gate.persisted();
  }
  return { mirror, events, rooms, dispatches, refreshes, inbox, fire };
}

test("an app records a room when it joins and when it sees a member leave", async () => {
  const f = fixture({ account: "persona:a" });
  for (const user of ["UBOT", "U1"])
    await f.fire({ type: "member_joined_channel", channel: "C1", user, event_ts: `9.${user}` });
  await f.fire({ type: "member_left_channel", channel: "C1", user: "U2", event_ts: "9.9" });
  assert.deepEqual(f.rooms, ["C1,UBOT,", "C1,UBOT,U2"]);
  assert.deepEqual(f.events, [], "joining and leaving add no message to the room's history");
});

test("visible Slack system messages and their edits mirror without agent dispatch", async () => {
  const f = fixture();
  for (const subtype of [
    "channel_join",
    "channel_leave",
    "channel_topic",
    "channel_purpose",
    "channel_name",
    "channel_convert_to_private",
    "channel_convert_to_public",
    "group_join",
    "group_leave",
  ]) {
    const base = {
      type: "message",
      subtype,
      channel: "C1",
      channel_type: subtype.startsWith("group_") ? "mpim" : "channel",
      user: "U1",
      ts: "3.000001",
      text: "system context",
    };
    await f.fire(base);
    await f.fire({
      type: "message",
      subtype: "message_changed",
      channel: "C1",
      channel_type: base.channel_type,
      ts: "4.000001",
      message: { ...base, text: "updated context", edited: { ts: "4.000001" } },
    });
  }
  assert.equal(f.events.length, 18);
  assert.equal(f.refreshes.length, 4);
  assert.equal(f.dispatches.length, 0);
  assert.ok(f.events.every((e) => e.handled === true));
  assert.ok(f.events.filter((_, i) => i % 2 === 1).every((e) => e.text === "updated context" && e.editedAt === 4000));
});

test("hidden messages never enter context or dispatch", async () => {
  const f = fixture();
  const message = {
    type: "message",
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    ts: "3.000001",
    text: "hidden control",
    hidden: true,
  };
  await f.fire(message);
  await f.fire({ ...message, subtype: "channel_topic" });
  await f.fire({ ...message, hidden: false, subtype: "message_replied" });
  await f.fire({ type: "message", subtype: "message_changed", channel: "C1", channel_type: "channel", message });
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.dispatches, []);
  assert.deepEqual(f.inbox, []);
});

test("inbox events take DM-ness from Slack's channel_type, not the channel id", async () => {
  const f = fixture();
  for (const [channel, channel_type] of [
    ["D1", "channel"],
    ["G1", "mpim"],
    ["C1", "im"],
  ])
    await f.fire({ type: "message", channel, channel_type, user: "U1", ts: "5.000001", text: "hi" });
  assert.deepEqual(
    f.inbox.map(([, msg]) => [msg.channel, msg.isDirectMessage]),
    [
      ["D1", false],
      ["G1", true],
      ["C1", true],
    ],
  );
});

test("a system-message edit arriving first is already handled", async () => {
  const f = fixture();
  await f.fire({
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "4.000001",
    message: { subtype: "channel_topic", ts: "3.000001", user: "U1", text: "new topic", edited: { ts: "4.000001" } },
  });
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].handled, true);
  assert.deepEqual(f.dispatches, []);
});

test("real Bolt ingests own channel/DM messages and edits without responses or self reactions", async () => {
  const f = fixture();
  for (const channel of ["C1", "D1"]) {
    const base = {
      type: "message",
      channel,
      channel_type: channel === "D1" ? "im" : "channel",
      ts: "2.000001",
      thread_ts: "1.000001",
      user: "UBOT",
      bot_id: "BBOT",
      subtype: "bot_message",
      text: "reply",
      files: [{ id: "F1", name: "report" }],
    };
    await f.fire(base);
    await f.fire({
      type: "message",
      channel,
      channel_type: base.channel_type,
      subtype: "message_changed",
      message: { ...base, text: "edited", files: [], edited: { ts: "3.000001" } },
      previous_message: base,
    });
  }
  await f.fire({ type: "app_mention", user: "UBOT", bot_id: "BBOT", channel: "C1", ts: "4", text: "<@UBOT>" });
  await f.fire({
    type: "reaction_added",
    user: "UBOT",
    reaction: "eyes",
    item: { type: "message", channel: "C1", ts: "4" },
  });
  assert.equal(f.events.length, 4);
  assert.equal(f.dispatches.length, 0);
  assert.ok(f.events.every((e) => e.self && e.handled && e.sub === "1.000001"));
  assert.equal(f.events[1].editedAt, 3000);
  assert.deepEqual(f.events[1].files, []);
  assert.equal(f.events[0].files[0].fileId, "F1");
});

test("canonical root snapshots clear parent", async () => {
  const f = fixture();
  await f.fire({
    type: "message",
    channel: "C1",
    channel_type: "channel",
    user: "UBOT",
    ts: "2",
    thread_ts: "2",
    text: "canonical",
  });
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].sub, null);
  assert.equal(f.events[0].text, "canonical");
});

test("actual Bolt swallowed listener errors still withhold ack and preserve staged replay", async () => {
  let fail = true;
  let acknowledged = 0;
  let withheld = 0;
  let cleared = 0;
  const f = fixture({
    ingest: async () => {
      if (fail) throw new Error("database unavailable");
    },
  });
  const event = { type: "message", channel: "C1", channel_type: "channel", user: "UBOT", ts: "2", text: "reply" };
  const gate = createDeferredEnvelopeAck(
    async () => {
      acknowledged++;
    },
    {
      gated: true,
      onWithhold: () => {
        withheld++;
      },
      staging: {
        stage: async () => true,
        accepted: () => {
          cleared++;
        },
      },
    },
  );
  await f.fire(event, gate);
  assert.equal(acknowledged, 0);
  assert.equal(withheld, 1);
  assert.equal(cleared, 0);
  fail = false;
  const retry = createDeferredEnvelopeAck(
    async () => {
      acknowledged++;
    },
    { gated: true },
  );
  await f.fire(event, retry);
  assert.equal(acknowledged, 1);
});

test("unavailable room authorization retries; genuine room denial never ingests", async () => {
  for (const unavailable of [true, false]) {
    let withheld = 0;
    const f = fixture({
      directory: {
        getChannelInfo: async () => (unavailable ? undefined : {}),
        isAllInternalRoom: async () => {
          if (unavailable) throw new Error("Slack mirror room lookup unavailable");
          return false;
        },
      },
    });
    const gate = createDeferredEnvelopeAck(async () => {}, {
      gated: true,
      onWithhold: () => {
        withheld++;
      },
    });
    await f.fire(
      { type: "message", channel: "C1", channel_type: "channel", user: "UBOT", ts: "2", text: "reply" },
      gate,
    );
    assert.equal(f.events.length, 0);
    assert.equal(withheld, Number(unavailable));
  }
});

test("strict directory roster distinguishes unavailable members from denied rooms", async () => {
  const directory = createDirectory({ tenant: testTenant, core: {} as any, ids });
  const client = {
    conversations: { members: {} },
    paginate: async function* () {
      yield await Promise.reject(new Error("rate limited"));
    },
  };
  await assert.rejects(
    directory.allInternalRosters(client, [{ id: "C1" }], {
      plural: "rooms",
      authz: "mirror",
      item: "room",
      requireComplete: true,
    }),
    /rate limited/,
  );
});

test("late ingestion failure keeps an already staged envelope for replay", async () => {
  let acknowledged = 0;
  let staged = 0;
  let cleared = 0;
  const f = fixture({
    ingest: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("database unavailable");
    },
  });
  const gate = createDeferredEnvelopeAck(
    async () => {
      acknowledged++;
    },
    {
      gated: true,
      capMs: 1,
      staging: {
        stage: async () => {
          staged++;
          return true;
        },
        accepted: () => {
          cleared++;
        },
      },
    },
  );
  await f.fire({ type: "message", channel: "C1", channel_type: "channel", user: "UBOT", ts: "2", text: "reply" }, gate);
  assert.equal(staged, 1);
  assert.equal(acknowledged, 1);
  assert.equal(cleared, 0);
});

test("self message deletions reach the mirror without dispatch", async () => {
  const f = fixture();
  await f.fire({
    type: "message",
    subtype: "message_deleted",
    channel: "D1",
    channel_type: "im",
    deleted_ts: "2",
    previous_message: { user: "UBOT", bot_id: "BBOT", thread_ts: "1" },
  });
  assert.deepEqual(f.events, [
    {
      container: "D1",
      ts: "2",
      deleted: true,
      sub: "1",
      self: true,
      source: { account: "default", workspace: "T1", assistant: "UBOT" },
    },
  ]);
  assert.equal(f.dispatches.length, 0);
});

test("strict roster rejects incomplete user classification rather than treating it as denied", async () => {
  const directory = createDirectory({ tenant: testTenant, core: {} as any, ids });
  const client = {
    conversations: { members: {} },
    users: {
      info: async () => {
        throw new Error("unavailable");
      },
    },
    paginate: async function* () {
      yield { members: ["U1"] };
    },
  };
  await assert.rejects(
    directory.allInternalRosters(client, [{ id: "C1" }], {
      plural: "rooms",
      authz: "mirror",
      item: "room",
      requireComplete: true,
    }),
    /classification unavailable/,
  );
});

test("file-only changes keep Slack edit version and missing edit versions use envelope time", async () => {
  const f = fixture();
  const message = { user: "UBOT", bot_id: "BBOT", ts: "2", text: "unchanged", edited: { ts: "3.500" }, files: [] };
  await f.fire({
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "4",
    message,
    previous_message: { text: "unchanged" },
  });
  assert.equal(f.events[0].editedAt, 3500);
  assert.deepEqual(f.events[0].files, []);
  await f.fire({
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "5.500",
    message: { ...message, edited: undefined, text: "changed" },
    previous_message: { text: "unchanged" },
  });
  assert.equal(f.events[1].editedAt, 5500);
});

test("thread broadcast snapshots retain broadcast membership through metadata updates", async () => {
  const f = fixture();
  await f.fire({
    type: "message",
    subtype: "thread_broadcast",
    channel: "C1",
    channel_type: "channel",
    user: "UBOT",
    ts: "2",
    thread_ts: "1",
    text: "reply",
  });
  assert.equal(f.events[0].broadcast, true);
  await f.fire({
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "3",
    message: { user: "UBOT", ts: "2", thread_ts: "1", text: "edited" },
    previous_message: { text: "reply" },
  });
  assert.equal(f.events[1].broadcast, undefined);
});

test("real message handler checks prior stake in the mirror before ingesting the current reply", async () => {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  await cache.ingest([
    { container: "C1", ts: "1.000001", text: "root", authorId: "U1" },
    { container: "C1", ts: "2.000001", sub: "1.000001", text: "prior reply", authorId: "UBOT", self: true },
  ]);
  const currentTs = "3.000001";
  const currentStoredAtRead: boolean[] = [];
  const client = {
    conversations: {
      replies: async () => {
        throw new Error("unexpected Slack read");
      },
    },
  };
  const reader = createSlackHistoryReader({
    ids,
    directory: {} as any,
    externalParticipantsEnabled: async () => true,
    core: {
      readSurfaceMessages: async (channel: string, opts: any) => {
        currentStoredAtRead.push((await cache.readMessages("C1", { at: currentTs })).length > 0);
        return cache.readMessages(channel, opts);
      },
    } as any,
    historyClient: client as never,
  });
  const threads = createThreadTracker();
  const handler = createTurnHandler({ directory: {}, mirror: {}, flow: {}, ids, threads, readHistory: reader } as any);
  const f = fixture({
    stake: handler.threadFollower,
    ingest: async (events) => {
      await cache.ingest(events);
    },
  });
  await f.fire({
    type: "message",
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    ts: currentTs,
    thread_ts: "1.000001",
    text: "follow-up",
  });
  await settle(async () => f.dispatches.length > 0);
  assert.equal(f.dispatches.length, 1);
  assert.equal(currentStoredAtRead[0], false);
  assert.equal(await handler.threadFollower(client, "C1", "1.000001", "4.000001"), "self");
});

test("stake fallback bounds Slack replies while omitted cutoff and negative tracking remain unchanged", async () => {
  const calls: any[] = [];
  const client = {
    conversations: {
      replies: async (args: any) => {
        calls.push(args);
        return { messages: [] };
      },
    },
  };
  const handler = createTurnHandler({
    directory: {},
    mirror: {},
    flow: {},
    ids,
    threads: createThreadTracker(),
  } as any);
  assert.equal(await handler.threadFollower(client, "C1", "1", "3"), undefined);
  assert.deepEqual(calls[0], { channel: "C1", ts: "1", limit: 200, latest: "3", inclusive: false });
  assert.equal(await handler.threadFollower(client, "C1", "1", "4"), undefined);
  assert.equal(calls.length, 1);
  assert.equal(await handler.threadFollower(client, "C1", "5"), undefined);
  assert.deepEqual(calls[1], { channel: "C1", ts: "5", limit: 200 });
});

test("reaction turns preserve the reacted message in the mirror", async () => {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  const f = fixture({
    ingest: async (events) => {
      await cache.ingest(events);
    },
  });
  const client = { reactions: { get: async () => ({ message: { text: "Original bot answer", user: "UBOT" } }) } };
  await f.mirror.mirrorMessageEvent(
    { channel: "D1", channel_type: "im", ts: "100.001", text: "Original bot answer", user: "UBOT" },
    client,
    { kind: "dm" },
  );
  const before = await cache.readMessages("D1", { limit: 10 });
  const turns: any[] = [];
  const handler = createTurnHandler({
    core: {},
    flow: {
      callCore: async (turn: any) => {
        turns.push(turn);
        return { status: "silent" };
      },
    },
    directory: { classifyUserCached: async () => ({ actor: { externalId: "U1", displayName: "Teammate" } }) },
    mirror: f.mirror,
    ids,
    threads: createThreadTracker(),
    deduper: createDeduper(),
  } as any);
  for (const added of [true, false]) {
    await handler.handleReactionEvent(
      { user: "U1", reaction: "thumbsup", item_user: "UBOT", item: { type: "message", channel: "D1", ts: "100.001" } },
      `reaction-${added}`,
      client,
      added,
    );
  }
  assert.equal(turns.length, 2);
  assert.match(turns[0].text, /\[Slack reaction\].*reacted/);
  assert.match(turns[1].text, /\[Slack reaction\].*removed/);
  assert.deepEqual(await cache.readMessages("D1", { limit: 10 }), before);
});

test("synthetic reaction turns preserve the canonical message snapshot", async () => {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  const directory = {
    getChannelInfo: async () => ({ id: "D1" }),
    isAllInternalRoom: async (_client: unknown, id: string) => id === "D1",
    classifyUserCached: async (_client: unknown, id: string) => ({
      ok: true,
      actor: { externalId: id, displayName: id },
    }),
  };
  const mirror = createMirror({
    account: "default",
    core: { ingestSurfaceEvents: cache.ingest } as any,
    ids,
    directory: directory as any,
    externalParticipantsEnabled: async () => false,
  });
  await mirror.mirrorMessageEvent(
    {
      channel: "D1",
      channel_type: "im",
      ts: "2",
      thread_ts: "1",
      user: "UAUTHOR",
      text: "original message",
      files: [{ id: "F1", name: "report.txt" }],
    },
    {},
    { kind: "dm" },
  );
  const before = await cache.readMessages("D1", { at: "2" });
  assert.equal(before[0]?.files?.length, 1);
  const stop = new Error("serialization boundary reached");
  const handler = createTurnHandler({
    core: {},
    flow: {},
    directory,
    mirror,
    ids,
    threads: createThreadTracker(),
    serializer: {
      serializeSlackConversation: async () => {
        throw stop;
      },
    },
    externalParticipantsEnabled: async () => false,
  } as any);
  await assert.rejects(
    handler.handleIncoming(
      {
        kind: "dm",
        channel: "D1",
        userId: "UREACTOR",
        ts: "2",
        threadTs: "1",
        rawText: "Reactor reacted with thumbs up",
        files: [],
        unprompted: true,
        synthetic: true,
      },
      {},
    ),
    (error: unknown) => error === stop,
  );
  assert.deepEqual(await cache.readMessages("D1", { at: "2" }), before);
});

test("broadcast metadata survives reduced remirroring and partial edits across HTTP ingestion", async () => {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  const f = fixture({
    ingest: async (events) => {
      await cache.ingest(events.map((e) => toEvent(e)!));
    },
  });
  await f.fire({
    type: "message",
    subtype: "thread_broadcast",
    channel: "C1",
    channel_type: "channel",
    user: "UBOT",
    ts: "2",
    thread_ts: "1",
    text: "reply",
  });
  await f.mirror.mirrorMessageEvent(
    { channel: "C1", channel_type: "channel", user: "UBOT", ts: "2", thread_ts: "1", text: "reply" },
    {},
    { partial: true, handled: true },
  );
  await f.fire({
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "3",
    message: { user: "UBOT", ts: "2", text: "edited" },
    previous_message: { text: "reply" },
  });
  const rows = await cache.readMessages("C1", { channelHistory: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.sub, "1");
  assert.equal(rows[0]?.subtype, "thread_broadcast");
  assert.equal(rows[0]?.broadcast, true);
  assert.equal(rows[0]?.text, "edited");
});

test("dispatch retains known ordinary and file-share subtypes for direct messages", async () => {
  for (const subtype of [undefined, "file_share"]) {
    const f = fixture();
    await f.fire({ type: "message", channel: "D1", channel_type: "im", user: "U1", ts: "10", text: "hello", subtype });
    assert.equal(f.dispatches[0]?.[1].subtype, subtype ?? "");
  }
});

test("untyped attachment-only updates and deletions resolve room kind without dispatch", async () => {
  for (const info of [{ is_im: true }, { is_mpim: true }, { is_private: true }, {}]) {
    const cache = createPostgresSurfaceCache(testDatabaseUrl());
    const f = fixture({
      directory: {
        getChannelInfo: async () => info,
        isAllInternalRoom: async (_client: unknown, id: string) => id === "C1",
        classifyUserCached: async () => ({ ok: true, actor: { externalId: "UBOT", displayName: "QM" } }),
        forceDirectorySync: async () => {},
      },
      ingest: async (events) => {
        await cache.ingest(events.map((e) => toEvent(e)!));
      },
    });
    await cache.ingest([{ container: "C1", ts: "1", text: "link", self: true, editedAt: 1000 }]);
    await f.fire({
      type: "message",
      subtype: "message_changed",
      hidden: true,
      channel: "C1",
      ts: "3",
      message: {
        user: "UBOT",
        ts: "1",
        text: "link",
        edited: { ts: "1" },
        attachments: [
          {
            is_msg_unfurl: true,
            text: "forwarded body",
            files: [{ id: "F1", name: "image.png", mimetype: "image/png" }],
          },
        ],
      },
      previous_message: { user: "UBOT", text: "link" },
    });
    const rows = await cache.readMessages("C1");
    assert.match(rows[0]!.text, /forwarded body/);
    assert.equal(rows[0]!.editedAt, 1000);
    assert.deepEqual(
      rows[0]!.files?.map(({ fileId, name, mimetype }) => ({ fileId, name, mimetype })),
      [{ fileId: "F1", name: "image.png", mimetype: "image/png" }],
    );
    assert.equal(f.dispatches.length, 0);
    await f.fire({
      type: "message",
      subtype: "message_deleted",
      hidden: true,
      channel: "C1",
      ts: "4",
      deleted_ts: "1",
      previous_message: { user: "UBOT" },
    });
    assert.equal((await cache.readMessages("C1")).length, 0);
  }
});

test("untyped edit channel lookup failure withholds acknowledgement for retry", async () => {
  const f = fixture({ directory: { getChannelInfo: async () => undefined } });
  let acks = 0;
  const gate = createDeferredEnvelopeAck(
    async () => {
      acks++;
    },
    { gated: true },
  );
  await f.fire(
    {
      type: "message",
      subtype: "message_changed",
      channel: "C1",
      ts: "2",
      message: { ts: "1", text: "edit", user: "UBOT" },
    },
    gate,
  );
  assert.equal(acks, 0);
  assert.equal(f.events.length, 0);
});

test("mention, DM and thread dispatch preserve bot identity and presentation name", async () => {
  for (const path of ["mention", "dm", "thread"]) {
    const f = fixture({ external: true, stake: async () => "self" });
    await f.fire({
      type: path === "mention" ? "app_mention" : "message",
      channel: path === "dm" ? "D1" : "C1",
      channel_type: path === "dm" ? "im" : "channel",
      ts: "2",
      ...(path === "thread" ? { thread_ts: "1" } : {}),
      user: "U1",
      bot_id: "BOTHER",
      bot_profile: { name: "Report bot" },
      text: path === "mention" ? "<@UBOT> report" : "report",
    });
    assert.equal(f.dispatches.length, 1, path);
    assert.equal(f.dispatches[0][1].botId, "BOTHER", path);
    assert.equal(f.dispatches[0][1].authorName, "Report bot", path);
    assert.equal(f.dispatches[0][1].botAuthored, true, path);
  }
});

test("two of the deployment's bots in one channel each leave the other's conversations alone", async () => {
  const ada = { ...ids, botUserId: "UADA", ownBotId: "BADA" };
  const reply = { type: "message", channel: "C1", channel_type: "channel", user: "U1", thread_ts: "1.0" };
  const stake = async () => "self" as const;
  const shared = fixture({ siblings: [ada], stake });
  await shared.fire({ ...reply, ts: "2.0", text: "<@UADA> and this?" });
  await shared.fire({ ...reply, ts: "3.0", user: "UADA", bot_id: "BADA", text: "on it" });
  await shared.fire({ ...reply, ts: "4.0", text: "thanks" });
  assert.deepEqual(
    shared.events.map((e) => [e.ts, !!e.mentionsSelf, !!e.self, !!e.handled, !!e.ambientClaimed]),
    [
      ["2.0", true, false, false, false],
      ["3.0", false, true, true, false],
      ["4.0", false, false, false, true],
    ],
  );
  assert.equal(shared.dispatches.length, 1, "only the plain follow-up is the shared bot's to answer");

  const app = fixture({ account: "persona:a", siblings: [ids], stake });
  await app.fire({ ...reply, ts: "5.0", text: "thanks" });
  assert.deepEqual(
    [!!app.events[0].handled, !!app.events[0].ambientClaimed, app.events[0].source.account, app.dispatches.length],
    [false, true, "persona:a", 1],
  );
});

test("of two apps in a thread, the one engaged last follows it up and the other leaves it claimed", async () => {
  const [ada, qm, toAda] = [{ user: "UADA" }, { text: "&lt;@UBOT&gt; hi" }, { text: "&lt;@UADA&gt; hi" }];
  const history: Record<string, object[]> = { 1: [ada, qm], 2: [qm, ada], 3: [{}], 4: [{ ...ada, ...qm }], 5: [ada] };
  Object.assign(history, {
    6: [ada, { user: "UBOT" }, toAda],
    7: [{ text: qm.text + toAda.text }],
    8: [qm],
    9: [toAda],
  });
  const reads: string[] = [];
  const asked: unknown[] = [];
  const rows = (t: string) => history[t]!.map((m, i) => ({ ...m, ts: `${t}.${i}` }));
  const readHistory = async (_c: unknown, _ch: string, t: string) => ({ raw: rows(t), read: reads.push(t) });
  const readSurfaceMessages = async (_ch: string, o: { sub?: string; at?: string; engaged?: boolean }) =>
    rows((o.sub ?? o.at)!).filter((m, i) => o.engaged && Object.keys(m).length > 1 && (o.sub ? i > 0 : i === 0));
  const inRoom = (is_member: boolean) => async () => ({ channel: { is_member }, asked: asked.push(is_member) });
  const base = { core: { readSurfaceMessages }, directory: {}, mirror: {}, readHistory };
  const adaIds = { ...ids, botUserId: "UADA", ownBotId: "BADA" };
  const app = (own: BotIdentity, sibling: object) =>
    createTurnHandler({ ...base, threads: createThreadTracker(), ids: own, siblings: () => [sibling] } as any);
  const persona = app(adaIds, { ...ids, client: { conversations: { info: inRoom(false) } } });
  const shared = app(ids, { ...adaIds, client: { conversations: { info: inRoom(true) } } });
  const ask = (h: TurnHandler, t: string) => h.threadFollower({}, "C1", t);
  const held = (h: TurnHandler) => Promise.all([..."12456789"].map((t) => ask(h, t)));
  assert.deepEqual(await held(persona), [undefined, "self", "self", "self", "self", "self", undefined, "self"]);
  assert.deepEqual(await held(shared), ["self", "sibling", "sibling", "sibling", "sibling", "self", "self", "sibling"]);
  const repeat = [await ask(shared, "5"), await ask(shared, "3"), await ask(shared, "3"), await ask(persona, "8")];
  assert.deepEqual([...repeat, await ask(shared, "9")], ["sibling", undefined, undefined, undefined, "sibling"]);
  assert.deepEqual([reads.length, asked.length], [20, 5]);
  history[3]!.push(ada);
  const f = fixture({ siblings: [adaIds], stake: shared.threadFollower });
  await f.fire({ type: "message", channel: "C1", channel_type: "channel", user: "U1", thread_ts: "3", ts: "3.5" });
  assert.deepEqual([!!f.events[0].ambientClaimed, f.dispatches.length], [true, 0]);
});
