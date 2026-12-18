import assert from "node:assert/strict";
import test from "node:test";
import { Collection, DiscordAPIError } from "discord.js";
import { refusedStatus } from "../src/delivery/relay.ts";
import { createDiscordClient, planDiscordMessage, type DiscordLimits } from "../src/surfaces/discord/client.ts";
import { GenericChatHttpError } from "../src/surfaces/generic-chat/client.ts";

function apiError(status: number, code: number) {
  return new DiscordAPIError({ code, message: `error ${code}` }, code, status, "POST", "https://discord.test", {
    body: undefined,
    files: undefined,
  });
}

function refused(status: number) {
  return (e: unknown) => e instanceof GenericChatHttpError && e.status === status && refusedStatus(status);
}

class FakeMessage {
  edited: unknown;
  readonly attachments = new Collection<string, { id: string; description?: string }>();
  deleted = false;
  pinned = false;
  reacted: string[] = [];
  removed: string[] = [];
  thread: FakeThreadChannel | null = null;
  threadToStart?: FakeThreadChannel;
  startFailure?: unknown;
  startedWith: unknown;
  readonly client = { user: { id: "999" } };
  readonly mentions = { users: new Map([["999", {}]]) };
  channel: unknown = null;

  readonly id: string;
  readonly content: string;

  constructor(id: string, content: string) {
    this.id = id;
    this.content = content;
  }

  async edit(options: unknown) {
    this.edited = options;
    return this;
  }

  async delete() {
    this.deleted = true;
    return this;
  }

  async pin() {
    this.pinned = true;
    return this;
  }

  async react(emoji: string) {
    this.reacted.push(emoji);
    return this;
  }

  readonly reactions = {
    resolve: (emoji: string) => ({ users: { remove: async () => this.removed.push(emoji) } }),
  };

  async startThread(options: unknown) {
    this.startedWith = options;
    if (this.startFailure) throw this.startFailure;
    if (!this.threadToStart) throw new Error("missing fake thread");
    this.thread = this.threadToStart;
    return this.threadToStart;
  }
}

class FakeChannel {
  readonly sent: unknown[] = [];
  readonly messagesById = new Map<string, FakeMessage>();
  typing = 0;
  next = 1;
  sendFailure?: unknown;

  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  isTextBased() {
    return true;
  }

  isThread() {
    return false;
  }

  isDMBased() {
    return false;
  }

  readonly messages = {
    fetch: async (id: string) => this.messagesById.get(id) ?? null,
  };

  async send(options: unknown) {
    if (this.sendFailure) throw this.sendFailure;
    this.sent.push(options);
    const message = new FakeMessage(`sent-${this.next++}`, String((options as { content?: string }).content ?? ""));
    this.messagesById.set(message.id, message);
    return message;
  }

  async sendTyping() {
    this.typing += 1;
  }
}

class FakeThreadChannel extends FakeChannel {
  readonly parentId: string;

  constructor(id: string, parentId: string) {
    super(id);
    this.parentId = parentId;
  }

  override isThread() {
    return true;
  }
}

class FakeDmChannel extends FakeChannel {
  readonly recipientId: string;
  readonly recipientIds: string[];

  constructor(id: string, recipientId: string) {
    super(id);
    this.recipientId = recipientId;
    this.recipientIds = [recipientId, "1000000000000000999"];
  }

  override isDMBased() {
    return true;
  }
}

class FakeGuild {
  readonly channelsById = new Map<string, FakeChannel>();
  readonly membersById = new Map<string, FakeMember>();
  channelFailure?: unknown;

  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  readonly channels = {
    fetch: async (id: string) => {
      if (this.channelFailure) throw this.channelFailure;
      return this.channelsById.get(id) ?? null;
    },
  };

  readonly members = {
    fetch: async ({ user, force }: { user: string; force: boolean }) => {
      assert.equal(force, true);
      const member = this.membersById.get(user);
      if (!member) throw apiError(404, 10007);
      return member;
    },
  };
}

class FakeMember {
  readonly dm: FakeDmChannel;

  constructor(dm: FakeDmChannel) {
    this.dm = dm;
  }

  async createDM() {
    return this.dm;
  }
}

function discordClient(
  guild: FakeGuild,
  channels = new Map<string, FakeChannel>(),
  canDm?: Parameters<typeof createDiscordClient>[1],
) {
  const client = {
    guilds: { fetch: async (id: string) => (id === guild.id ? guild : null) },
    channels: { fetch: async (id: string) => channels.get(id) ?? null },
  };
  return createDiscordClient((account) => (account === guild.id ? (client as never) : undefined), canDm);
}

test("posts Discord channel messages with native files, buttons, nonce, and mention controls", async () => {
  const guild = new FakeGuild("guild1");
  const channel = new FakeChannel("channel1");
  guild.channelsById.set(channel.id, channel);
  const client = discordClient(guild);

  const reply = await client.post(guild.id, {
    client_message_id: "deliver1",
    chat_id: channel.id,
    body: "hello",
    files: [{ name: "hello.txt", mimetype: "text/plain", file: Buffer.from("hello") }],
    actions: [{ id: "approve:1", label: "Approve", style: "primary" }],
  });

  assert.equal(reply.message_id, "sent-1");
  const sent = channel.sent[0] as {
    content: string;
    files: unknown[];
    components: Array<{ toJSON: () => { components: Array<{ custom_id?: string }> } }>;
    nonce: string;
    enforceNonce: boolean;
    allowedMentions: { parse: unknown[]; repliedUser: boolean };
  };
  assert.equal(sent.content, "hello");
  assert.equal(sent.files.length, 1);
  assert.equal(sent.components[0]!.toJSON().components[0]!.custom_id, "approve:1");
  assert.equal(sent.nonce.length, 25);
  assert.equal(sent.enforceNonce, true);
  assert.deepEqual(sent.allowedMentions, { parse: [], repliedUser: false });
  const many = Array.from({ length: 11 }, (_, i) => ({
    name: `${i}.txt`,
    mimetype: "text/plain",
    file: Buffer.from("x"),
  }));
  const split = await client.post(guild.id, {
    client_message_id: "deliver2",
    chat_id: channel.id,
    body: `\`\`\`\n${"x".repeat(1_900)}\n${"y".repeat(80)} ${"z".repeat(20)}\n\`\`\``,
    files: many,
    actions: [{ id: "approve:2", label: "Approve", style: "primary" }],
  });
  const parts = channel.sent.slice(1) as Array<{ content?: string; files?: unknown[]; components?: unknown[] }>;
  assert.deepEqual(
    parts.map((p) => [p.content, p.files?.length, p.components?.length]),
    [
      [`\`\`\`\n${"x".repeat(1_900)}\n\`\`\``, undefined, undefined],
      [`\`\`\`\n${"y".repeat(80)} ${"z".repeat(20)}\n\`\`\``, 10, undefined],
      [undefined, 1, 1],
    ],
  );
  assert.equal(split.message_id, "sent-4");
  await assert.rejects(
    () => client.update(guild.id, { chat_id: channel.id, message_id: "sent-1", body: "z".repeat(2_001) }),
    refused(400),
  );
});

test("starts a Discord native thread only under the supplied parent", async () => {
  const guild = new FakeGuild("guild1");
  const parent = new FakeChannel("channel1");
  const thread = new FakeThreadChannel("100", parent.id);
  const source = new FakeMessage(thread.id, "original message");
  source.threadToStart = thread;
  parent.messagesById.set(source.id, source);
  guild.channelsById.set(parent.id, parent);
  const wrongParentThread = new FakeThreadChannel("200", "elsewhere");
  guild.channelsById.set(wrongParentThread.id, wrongParentThread);
  const client = discordClient(guild);

  await client.post(guild.id, {
    client_message_id: "deliver1",
    chat_id: parent.id,
    thread_id: thread.id,
    body: "thread reply",
  });
  await assert.rejects(
    () =>
      client.post(guild.id, {
        client_message_id: "deliver2",
        chat_id: parent.id,
        thread_id: wrongParentThread.id,
        body: "bad",
      }),
    refused(400),
  );

  assert.equal(parent.sent.length, 0);
  assert.equal(thread.sent.length, 1);
  assert.equal((thread.sent[0] as { content: string }).content, "thread reply");
  assert.deepEqual(source.startedWith, { name: "original message" });
});

test("sends DMs by channel id and only to current guild members", async () => {
  const guild = new FakeGuild("guild1");
  const aliceDm = new FakeDmChannel("dm-alice", "user1");
  const bobDm = new FakeDmChannel("dm-bob", "user2");
  const channels = new Map<string, FakeChannel>([
    [aliceDm.id, aliceDm],
    [bobDm.id, bobDm],
  ]);
  guild.membersById.set("user1", new FakeMember(aliceDm));
  const client = discordClient(guild, channels);

  await client.post(guild.id, { client_message_id: "deliver1", chat_id: aliceDm.id, body: "private" });
  await assert.rejects(
    () => client.post(guild.id, { client_message_id: "deliver2", chat_id: bobDm.id, body: "blocked" }),
    refused(404),
  );

  assert.equal(aliceDm.sent.length, 1);
  assert.equal((aliceDm.sent[0] as { content: string }).content, "private");
  assert.equal(bobDm.sent.length, 0);
  const target = { chat_id: aliceDm.id, message_id: "sent-1" };
  const sent = aliceDm.messagesById.get(target.message_id)!;
  sent.attachments.set("keep", { id: "keep" });
  await client.update(guild.id, { ...target, body: "updated" });
  assert.deepEqual((sent.edited as { attachments: unknown }).attachments, [{ id: "keep" }]);
  await client.update(guild.id, { ...target, body: "decided", actions: [] });
  assert.deepEqual((sent.edited as { components: unknown }).components, []);
  await client.delete(guild.id, target);
  assert.equal(sent.deleted, true);
});

test("sends private recipient replies from group channels through a validated DM", async () => {
  const guild = new FakeGuild("guild1");
  const group = new FakeChannel("channel1");
  const dm = new FakeDmChannel("dm-alice", "user1");
  guild.channelsById.set(group.id, group);
  guild.membersById.set("user1", new FakeMember(dm));
  const client = discordClient(guild);

  await client.post(guild.id, {
    client_message_id: "deliver1",
    chat_id: group.id,
    recipient_user_id: "user1",
    body: "secret",
  });

  assert.equal(group.sent.length, 0);
  assert.equal(dm.sent.length, 1);
  assert.equal((dm.sent[0] as { content: string }).content, "secret");
});

test("downloads only Discord CDN attachments", async () => {
  const guild = new FakeGuild("guild1");
  const client = discordClient(guild);
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(new Uint8Array([1, 2, 3]));
  }) as typeof fetch;
  try {
    assert.deepEqual(
      await client.downloadFile!(guild.id, {
        id: "1",
        name: "x.txt",
        content_type: "text/plain",
        url: "https://cdn.discordapp.com/attachments/a/b/x.txt",
      }),
      new Uint8Array([1, 2, 3]),
    );
    await assert.rejects(
      () =>
        client.downloadFile!(guild.id, {
          id: "2",
          name: "x.txt",
          content_type: "text/plain",
          url: "https://example.com/x.txt",
        }),
      refused(400),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(urls, ["https://cdn.discordapp.com/attachments/a/b/x.txt"]);
});

test("keeps transient Discord failures retryable and maps Discord 403/404 to terminal refusals", async () => {
  const guild = new FakeGuild("guild1");
  const channel = new FakeChannel("channel1");
  guild.channelsById.set(channel.id, channel);
  const dm = new FakeDmChannel(channel.id, "user1");
  guild.membersById.set("user1", new FakeMember(dm));
  const client = discordClient(guild, new Map([[dm.id, dm]]));
  const message = { client_message_id: "deliver1", chat_id: channel.id, body: "hello" };

  const offline = await createDiscordClient(() => undefined)
    .post(guild.id, message)
    .catch((e: unknown) => e);
  assert.ok(offline instanceof GenericChatHttpError && !refusedStatus(offline.status));
  const reset = new Error("ECONNRESET");
  guild.channelFailure = reset;
  await assert.rejects(() => client.post(guild.id, message), reset);
  guild.channelFailure = apiError(403, 50001);
  await assert.rejects(() => client.post(guild.id, message), refused(422));
  guild.channelFailure = undefined;
  assert.equal(dm.sent.length, 0);
  const outage = apiError(503, 0);
  channel.sendFailure = outage;
  await assert.rejects(() => client.post(guild.id, message), outage);
  channel.sendFailure = apiError(404, 10003);
  await assert.rejects(() => client.post(guild.id, message), refused(404));
  channel.sendFailure = apiError(403, 50013);
  await assert.rejects(() => client.post(guild.id, message), refused(422));
});

test("spreads attachments across messages within Discord's upload limit and names only oversized files", () => {
  const limits: DiscordLimits = { content: 100, files: 3, uploadBytes: 10 };
  const file = (name: string, size: number) => ({ name, mimetype: "text/plain", file: Buffer.alloc(size) });
  const files = [file("huge.bin", 11), file("a.txt", 8), file("b.txt", 1), file("c.txt", 8), file("d.txt", 1)];
  assert.deepEqual(
    planDiscordMessage("hello", files, limits).map((p) => [p.content, p.files.map((f) => f.name)]),
    [
      ["hello\n\n_(Not attached, over Discord's upload limit: huge.bin.)_", ["a.txt", "b.txt"]],
      [undefined, ["c.txt", "d.txt"]],
    ],
  );
});

test("reuses a thread another sender created first and titles threads without the bot mention", async () => {
  const guild = new FakeGuild("guild1");
  const parent = new FakeChannel("channel1");
  const thread = new FakeThreadChannel("100", parent.id);
  const source = new FakeMessage(
    thread.id,
    "<@999>   summarize\n<@!111111111111111111> notes <#222222222222222222> <:party:333333333333333333>",
  );
  source.channel = {
    guild: { members: { cache: new Map([["111111111111111111", { displayName: "Ana" }]]) } },
    client: { channels: { cache: new Map([["222222222222222222", { name: "general" }]]) } },
  };
  source.startFailure = apiError(400, 160004);
  parent.messagesById.set(source.id, source);
  guild.channelsById.set(parent.id, parent);
  const client = discordClient(guild);
  guild.channels.fetch = async (id: string) => {
    if (id === thread.id && !source.startedWith) return null;
    return id === thread.id ? thread : (guild.channelsById.get(id) ?? null);
  };

  await client.post(guild.id, { client_message_id: "deliver1", chat_id: parent.id, thread_id: thread.id, body: "hi" });

  assert.deepEqual(source.startedWith, { name: "summarize @Ana notes #general :party:" });
  assert.equal(thread.sent.length, 1);
});

test("rechecks that the DM recipient is still allowed on every post and edit, not on typing or deletes", async () => {
  const guild = new FakeGuild("guild1");
  const dm = new FakeDmChannel("dm-alice", "user1");
  guild.membersById.set("user1", new FakeMember(dm));
  let asked = 0;
  let allowed = true;
  const client = discordClient(guild, new Map([[dm.id, dm]]), async () => {
    asked++;
    return allowed;
  });
  await client.post(guild.id, { client_message_id: "d1", chat_id: dm.id, body: "a" });
  await client.typing(guild.id, { chat_id: dm.id, typing: true });
  await client.update(guild.id, { chat_id: dm.id, message_id: "sent-1", body: "b" });
  assert.equal(asked, 2);
  allowed = false;
  await assert.rejects(
    () => client.post(guild.id, { client_message_id: "d2", chat_id: dm.id, body: "c" }),
    refused(422),
  );
  await client.delete(guild.id, { chat_id: dm.id, message_id: "sent-1" });
  assert.deepEqual([asked, dm.sent.length, dm.messagesById.get("sent-1")!.deleted], [3, 1, true]);
});
