import { test } from "node:test";
import assert from "node:assert/strict";

import { EventEmitter } from "node:events";
import { ChannelType, Events, MessageFlags, type Client } from "discord.js";

import {
  discordEventId,
  discordReactionName,
  discordSnowflakeDate,
  normalizeDiscordActionEvent,
  normalizeDiscordDeletionEvent,
  normalizeDiscordMessageEvent,
  normalizeDiscordReactionEvent,
  type DiscordGenericEvent,
  type DiscordNormalizationDeps,
} from "../src/surfaces/discord/events.ts";
import { createDiscordGateway, discordDeletionPacket, discordGatewayClient } from "../src/surfaces/discord/gateway.ts";

function deps(overrides: Partial<DiscordNormalizationDeps> = {}): DiscordNormalizationDeps {
  return {
    account: "guild1",
    boundGuildId: "7001",
    bot: { id: "999", name: "QM", bot: true, member: true },
    resolveIdentity: async ({ userId, dm }) => {
      if (userId === "111")
        return { linked: true, currentMember: true, user: { id: userId, email: "ada@example.com", name: "Ada" } };
      if (userId === "222" && !dm) return undefined;
      if (userId === "333")
        return { linked: true, currentMember: false, user: { id: userId, email: "eve@example.com", name: "Eve" } };
      return undefined;
    },
    ...overrides,
  };
}

const createdAt = new Date("2026-12-10T12:00:00.000Z");

function groupMessage(overrides = {}) {
  return {
    id: "1200000000000000001",
    channel: { id: "1200000000000000100", guildId: "7001", name: "general" },
    author: { id: "111", name: "Ada" },
    body: "hi <@999>",
    createdAt,
    mentionsBot: true,
    appPost: false,
    files: [
      {
        id: "1200000000000000200",
        name: "a.txt",
        content_type: "text/plain",
        size_bytes: 3,
        url: "https://cdn.discordapp.com/attachments/1/2/a.txt",
      },
    ],
    ...overrides,
  };
}

test("normalizes Discord message create update and delete into protocol 2 GenericChat messages", async () => {
  for (const type of ["message.created", "message.updated", "message.deleted"] as const) {
    const event = await normalizeDiscordMessageEvent({ type, eventId: `ev-${type}`, message: groupMessage() }, deps());
    assert.equal(event?.protocol, 2);
    assert.equal(event?.type, type);
    assert.equal(event?.account, "guild1");
    assert.equal(event?.chat.kind, "group");
    assert.equal(event?.chat.id, "1200000000000000100");
    assert.equal(event?.chat.name, "general");
    assert.deepEqual(event?.chat.members, [
      { id: "111", email: "ada@example.com", name: "Ada", member: true },
      { id: "999", name: "QM", bot: true, member: true },
    ]);
    assert.equal(event?.message.id, "1200000000000000001");
    assert.equal(event?.message.user.email, "ada@example.com");
    assert.equal(event?.message.mentions_agent, true);
    assert.equal(event?.message.created_at, "2026-12-10T12:00:00.000Z");
    assert.deepEqual(event?.message.files, [
      {
        id: "1200000000000000200",
        name: "a.txt",
        content_type: "text/plain",
        size_bytes: 3,
        url: "https://cdn.discordapp.com/attachments/1/2/a.txt",
      },
    ]);
  }
});

test("normalizes native Discord threads as parent channel chat plus thread id", async () => {
  const event = await normalizeDiscordMessageEvent(
    {
      type: "message.created",
      eventId: "ev-thread",
      message: groupMessage({
        channel: { id: "1200000000000000100", guildId: "7001", name: "general", threadId: "1200000000000000300" },
      }),
    },
    deps(),
  );
  assert.equal(event?.chat.id, "1200000000000000100");
  assert.equal(event?.thread_id, "1200000000000000300");
});

test("normalizes Discord DMs only for linked current guild members", async () => {
  const linked = await normalizeDiscordMessageEvent(
    {
      type: "message.created",
      eventId: "ev-dm",
      message: groupMessage({ channel: { id: "1200000000000000400", dm: true } }),
    },
    deps(),
  );
  assert.equal(linked?.chat.kind, "dm");
  assert.deepEqual(linked?.chat.members, [
    { id: "111", email: "ada@example.com", name: "Ada", member: true },
    { id: "999", name: "QM", bot: true, member: true },
  ]);

  const stale = await normalizeDiscordMessageEvent(
    {
      type: "message.created",
      eventId: "ev-stale-dm",
      message: groupMessage({ channel: { id: "1200000000000000400", dm: true }, author: { id: "333", name: "Eve" } }),
    },
    deps(),
  );
  assert.equal(stale, undefined);
});

test("normalizes Discord reactions and button interactions", async () => {
  const reaction = await normalizeDiscordReactionEvent(
    {
      type: "reaction.added",
      eventId: "ev-reaction",
      message: groupMessage({ author: { id: "999", name: "QM", bot: true }, appPost: true }),
      user: { id: "111", name: "Ada" },
      name: "eyes",
    },
    deps(),
  );
  assert.equal(reaction?.type, "reaction.added");
  assert.deepEqual(reaction?.reaction, {
    name: "eyes",
    user: { id: "111", email: "ada@example.com", name: "Ada", member: true },
  });
  assert.equal(reaction?.message.app_post, true);
  assert.equal(reaction?.message.user.bot, true);

  const action = await normalizeDiscordActionEvent(
    {
      eventId: "ev-action",
      message: groupMessage({ author: { id: "999", name: "QM", bot: true }, appPost: true }),
      user: { id: "111", name: "Ada" },
      actionId: "approve:123",
    },
    deps(),
  );
  assert.equal(action?.type, "action.invoked");
  assert.deepEqual(action?.action, {
    id: "approve:123",
    user: { id: "111", email: "ada@example.com", name: "Ada", member: true },
  });
});

test("drops other guilds and leaves unmapped server authors without email", async () => {
  const wrongGuild = await normalizeDiscordMessageEvent(
    {
      type: "message.created",
      eventId: "ev-wrong",
      message: groupMessage({ channel: { id: "1200000000000000100", guildId: "other", name: "general" } }),
    },
    deps(),
  );
  assert.equal(wrongGuild, undefined);

  const unmapped = await normalizeDiscordMessageEvent(
    {
      type: "message.created",
      eventId: "ev-unmapped",
      message: groupMessage({ author: { id: "222", name: "Guest" } }),
    },
    deps(),
  );
  assert.deepEqual(unmapped?.message.user, { id: "222", name: "Guest" });
  assert.deepEqual(unmapped?.chat.members, [
    { id: "222", name: "Guest" },
    { id: "999", name: "QM", bot: true, member: true },
  ]);
});

test("formats Discord helper event ids, custom reaction names, and client defaults", () => {
  assert.equal(discordEventId("message", "created", "1"), "discord:message:created:1");
  assert.equal(discordReactionName(null, "emoji-id"), "emoji-id");
  assert.equal(discordReactionName(null, null), "emoji");
  const client = discordGatewayClient();
  assert.ok(client.options.intents.has("GuildMessages"));
  assert.ok(client.options.intents.has("DirectMessages"));
  client.destroy();
});

test("reads Discord delete and bulk-delete dispatches as ids only, ignoring other packets", () => {
  assert.deepEqual(
    discordDeletionPacket({ t: "MESSAGE_DELETE", d: { id: "11", channel_id: "100", guild_id: "7001" } }),
    {
      channelId: "100",
      guildId: "7001",
      ids: ["11"],
    },
  );
  assert.deepEqual(discordDeletionPacket({ t: "MESSAGE_DELETE", d: { id: "11", channel_id: "400" } }), {
    channelId: "400",
    ids: ["11"],
  });
  assert.deepEqual(
    discordDeletionPacket({
      t: "MESSAGE_DELETE_BULK",
      d: { ids: ["11", "12", "11", "x", 13], channel_id: "100", guild_id: "7001" },
    }),
    { channelId: "100", guildId: "7001", ids: ["11", "12"] },
  );
  for (const packet of [
    null,
    { t: "MESSAGE_CREATE", d: { id: "11", channel_id: "100" } },
    { t: "MESSAGE_DELETE", d: { id: "11" } },
    { t: "MESSAGE_DELETE", d: { id: "nope", channel_id: "100" } },
    { t: "MESSAGE_DELETE_BULK", d: { ids: [], channel_id: "100" } },
    { t: "MESSAGE_DELETE", d: { id: "11", channel_id: "100", guild_id: 7001 } },
  ])
    assert.equal(discordDeletionPacket(packet), undefined);
});

test("normalizes an id-only deletion without inventing an author, and only for a linked current member's DM", async () => {
  const id = "1200000000000000001";
  const group = await normalizeDiscordDeletionEvent(
    { eventId: "ev-del", messageId: id, channel: { id: "100", guildId: "7001", threadId: "300" } },
    deps(),
  );
  assert.equal(group?.type, "message.deleted");
  assert.equal(group?.chat.kind, "group");
  assert.equal(group?.chat.id, "100");
  assert.equal(group?.thread_id, "300");
  assert.deepEqual(group?.chat.members, [{ id: "999", name: "QM", bot: true, member: true }]);
  assert.equal(group?.message.body, "");
  assert.equal(group?.message.app_post, false);
  assert.equal(group?.message.created_at, discordSnowflakeDate(id).toISOString());
  assert.equal(discordSnowflakeDate("175928847299117063").toISOString(), "2016-04-30T11:18:25.796Z");

  const dm = await normalizeDiscordDeletionEvent(
    { eventId: "ev-del-dm", messageId: id, channel: { id: "400", dm: true }, recipient: { id: "111" } },
    deps(),
  );
  assert.equal(dm?.chat.kind, "dm");
  assert.deepEqual(dm?.chat.members, [
    { id: "111", email: "ada@example.com", name: "Ada", member: true },
    { id: "999", name: "QM", bot: true, member: true },
  ]);
  for (const recipient of [undefined, { id: "222" }, { id: "333" }, { id: "999" }])
    assert.equal(
      await normalizeDiscordDeletionEvent(
        { eventId: "ev-del-dm", messageId: id, channel: { id: "400", dm: true }, ...(recipient ? { recipient } : {}) },
        deps(),
      ),
      undefined,
    );
  assert.equal(
    await normalizeDiscordDeletionEvent(
      { eventId: "ev-del-other", messageId: id, channel: { id: "100", guildId: "8001" } },
      deps(),
    ),
    undefined,
  );
});

interface FakeChannel {
  id: string;
  type: ChannelType;
  guildId?: string;
  parentId?: string;
  recipientId?: string;
  isDMBased(): boolean;
  isThread(): boolean;
}

const fakeChannels: Record<string, FakeChannel> = {
  "100": { id: "100", type: ChannelType.GuildText, guildId: "7001", isDMBased: () => false, isThread: () => false },
  "300": {
    id: "300",
    type: ChannelType.PublicThread,
    guildId: "7001",
    parentId: "100",
    isDMBased: () => false,
    isThread: () => true,
  },
  "500": { id: "500", type: ChannelType.GuildText, guildId: "8001", isDMBased: () => false, isThread: () => false },
  "400": { id: "400", type: ChannelType.DM, recipientId: "111", isDMBased: () => true, isThread: () => false },
  "401": { id: "401", type: ChannelType.DM, recipientId: "333", isDMBased: () => true, isThread: () => false },
};

function fakeGateway(beforeAccept?: (event: DiscordGenericEvent) => Promise<void>) {
  const client = Object.assign(new EventEmitter(), {
    fetched: [] as string[],
    channels: {
      fetch: async (id: string) => {
        client.fetched.push(id);
        const channel = fakeChannels[id];
        if (!channel) throw new Error("Unknown Channel");
        return channel;
      },
    },
    guilds: {
      fetch: async () => ({
        members: {
          fetch: async ({ user }: { user: string }) => {
            if (user !== "111") throw new Error("Unknown Member");
            return {};
          },
        },
      }),
    },
  });
  const accepted: DiscordGenericEvent[] = [];
  const errors: unknown[] = [];
  let fail = false;
  const gateway = createDiscordGateway({
    client: client as unknown as Client<true>,
    account: "7001",
    boundGuildId: "7001",
    bot: { id: "999", name: "QM", bot: true },
    accept: async (event) => {
      if (fail) throw new Error("rejected");
      await beforeAccept?.(event);
      accepted.push(event);
    },
    resolveIdentity: async ({ userId, dm }) => {
      if (userId === "111") return { linked: true, currentMember: !dm, email: "ada@example.com", name: "Ada" };
      if (userId === "333") return { linked: true, currentMember: false, email: "eve@example.com", name: "Eve" };
      if (!dm) return { linked: false, currentMember: true };
      return undefined;
    },
    onError: (error) => errors.push(error),
  });
  gateway.start();
  return {
    client,
    gateway,
    accepted,
    errors,
    failNext: () => (fail = true),
    raw: (t: string, d: Record<string, unknown>) => client.emit(Events.Raw, { op: 0, t, d, s: 1 }, 0),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

test("the gateway turns uncached and bulk deletions into id-only events placed by bound channel or thread", async () => {
  const g = fakeGateway();
  try {
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "100", guild_id: "7001" });
    g.raw("MESSAGE_DELETE", { id: "1200000000000000002", channel_id: "300", guild_id: "7001" });
    await flush();
    assert.deepEqual(
      g.accepted.map((e) => [e.type, e.event_id, e.chat.kind, e.chat.id, e.thread_id ?? null, e.message.id]),
      [
        ["message.deleted", "discord:message:deleted:1200000000000000001", "group", "100", null, "1200000000000000001"],
        [
          "message.deleted",
          "discord:message:deleted:1200000000000000002",
          "group",
          "100",
          "300",
          "1200000000000000002",
        ],
      ],
    );

    g.accepted.length = 0;
    g.client.fetched.length = 0;
    g.raw("MESSAGE_DELETE_BULK", {
      ids: ["1200000000000000003", "1200000000000000004", "1200000000000000005"],
      channel_id: "300",
      guild_id: "7001",
    });
    await flush();
    assert.deepEqual(g.client.fetched, ["300"]);
    assert.deepEqual(
      g.accepted.map((e) => [e.chat.id, e.thread_id, e.message.id]),
      [
        ["100", "300", "1200000000000000003"],
        ["100", "300", "1200000000000000004"],
        ["100", "300", "1200000000000000005"],
      ],
    );
    assert.deepEqual(g.errors, []);
  } finally {
    g.gateway.stop();
  }
});

test("the gateway drops deletions outside the bound guild and DMs that don't belong to a linked current member", async () => {
  const g = fakeGateway();
  try {
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "500", guild_id: "8001" });
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "500", guild_id: "7001" });
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "100" });
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "400", guild_id: "7001" });
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "401" });
    g.raw("MESSAGE_DELETE", { id: "1200000000000000001", channel_id: "999999" });
    g.raw("MESSAGE_DELETE_BULK", { ids: ["1200000000000000001"], channel_id: "500", guild_id: "8001" });
    await flush();
    assert.equal(g.accepted.length, 0);
    assert.equal(g.client.fetched.filter((id) => id === "500").length, 1, "another guild's packet is never resolved");

    g.raw("MESSAGE_DELETE", { id: "1200000000000000006", channel_id: "400" });
    await flush();
    assert.deepEqual(
      g.accepted.map((e) => [e.chat.kind, e.chat.id, e.chat.members.map((m) => m.id)]),
      [["dm", "400", ["111", "999"]]],
    );
  } finally {
    g.gateway.stop();
  }
  assert.equal(g.client.listenerCount(Events.Raw), 0);
});

test("a delete waits for an in-flight create of the same message without blocking other deletes", async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const g = fakeGateway(async (event) => {
    if (event.type !== "message.created") return;
    entered.resolve();
    await gate.promise;
  });
  const id = "1200000000000000001";
  const otherId = "1200000000000000002";
  try {
    g.client.emit(Events.MessageCreate, {
      id,
      guildId: "7001",
      channel: fakeChannels["100"],
      author: { id: "111", username: "Ada" },
      content: "hello",
      createdAt,
      mentions: { users: new Map() },
      attachments: new Map(),
    });
    await entered.promise;
    g.raw("MESSAGE_DELETE_BULK", { ids: [id, otherId], channel_id: "100", guild_id: "7001" });
    await flush();
    assert.deepEqual(
      g.accepted.map((event) => [event.type, event.message.id]),
      [["message.deleted", otherId]],
    );
    gate.resolve();
    await flush();
    assert.deepEqual(
      g.accepted.map((event) => [event.type, event.message.id]),
      [
        ["message.deleted", otherId],
        ["message.created", id],
        ["message.deleted", id],
      ],
    );
    assert.deepEqual(g.client.fetched, ["100"]);
  } finally {
    gate.resolve();
    g.gateway.stop();
  }
});

function fakeButton(user: { id: string; username: string }) {
  const calls: Array<[string, unknown?]> = [];
  const button = {
    id: "1300000000000000001",
    customId: "approve:1",
    deferred: false,
    replied: false,
    user: { ...user, globalName: null, bot: false },
    isButton: () => true,
    message: {
      id: "1200000000000000009",
      guildId: "7001",
      channel: fakeChannels["100"],
      author: { id: "999", username: "QM", globalName: null, bot: true },
      content: "Approve?",
      createdAt,
      mentions: { users: new Map() },
      attachments: new Map(),
    },
    reply: async (options: unknown) => {
      calls.push(["reply", options]);
      button.replied = true;
    },
    deferUpdate: async () => {
      calls.push(["deferUpdate"]);
      button.deferred = true;
    },
    followUp: async (options: unknown) => void calls.push(["followUp", options]),
  };
  return { button, calls };
}

test("approval clicks are acked before work, and unlinked or failed clicks get a private Ephemeral notice", async () => {
  const g = fakeGateway();
  try {
    const guest = fakeButton({ id: "222", username: "guest" });
    g.client.emit(Events.InteractionCreate, guest.button);
    await flush();
    assert.deepEqual(guest.calls, [
      ["reply", { content: "I can't approve this from here.", flags: MessageFlags.Ephemeral }],
    ]);
    assert.equal(g.accepted.length, 0);

    const ada = fakeButton({ id: "111", username: "ada" });
    g.client.emit(Events.InteractionCreate, ada.button);
    await flush();
    assert.deepEqual(ada.calls, [["deferUpdate"]]);
    assert.deepEqual(
      g.accepted.map((e) => [e.type, e.type === "action.invoked" ? e.action.user.email : undefined]),
      [["action.invoked", "ada@example.com"]],
    );

    g.failNext();
    const retry = fakeButton({ id: "111", username: "ada" });
    g.client.emit(Events.InteractionCreate, retry.button);
    await flush();
    assert.deepEqual(retry.calls, [
      ["deferUpdate"],
      ["followUp", { content: "I couldn't record that click. Try again in a moment.", flags: MessageFlags.Ephemeral }],
    ]);
    assert.equal(g.errors.length, 1);
  } finally {
    g.gateway.stop();
  }
});
