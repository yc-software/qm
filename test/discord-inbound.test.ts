import { test } from "node:test";
import assert from "node:assert/strict";

import type { App } from "../src/api/app-types.ts";
import type { CachedMessage, IngestEvent, ReadMessagesOpts } from "../src/surface-cache/types.ts";
import { normalizeDiscordDeletionEvent, type DiscordNormalizationDeps } from "../src/surfaces/discord/events.ts";
import type { GenericChatClient } from "../src/surfaces/generic-chat/client.ts";
import { createGenericChatInbound } from "../src/surfaces/generic-chat/inbound.ts";
import type { Destination } from "../src/types.ts";
import { TEST_TENANT } from "./support/test-tenant-id.ts";

const GUILD = "7001";
const CHANNEL = "1200000000000000100";
const THREAD = "1200000000000000300";
const DM = "1200000000000000400";
const GROUP = `discord:${GUILD}:group:${CHANNEL}`;
const DM_CHAT = `discord:${GUILD}:dm:${DM}`;
const BOT = { id: "999", name: "QM", bot: true, member: true };
const ADA = { id: "111", email: "ada@example.com", name: "Ada", member: true };

const pad = (id: string) => `.${id.padStart(20, "0")}`;

function harness(rows: CachedMessage[]) {
  const ingested: IngestEvent[][] = [];
  const reads: Array<[string, ReadMessagesOpts | undefined]> = [];
  const guestReplies: Destination[] = [];
  const turns: unknown[] = [];
  const inbound = createGenericChatInbound({
    accountTenant: async () => TEST_TENANT,
    client: { surface: "discord", nativeFiles: true } as unknown as GenericChatClient,
    stageBlob: async () => ({ blobId: "b" }),
    app: {
      ingestSurfaceEvents: async (events: IngestEvent[]) => (ingested.push(events), { upserted: events.length }),
      onContextRequestCreated: () => () => {},
      turn: async () => ({ runId: "r1" }),
    } as unknown as App,
    surfaceCache: {
      readMessages: async (container, opts) => {
        reads.push([container, opts]);
        return rows
          .filter(
            (m) =>
              m.container === container &&
              (!opts?.tsSuffixes || opts.tsSuffixes.some((suffix) => m.ts.endsWith(suffix))) &&
              (opts?.includeDeleted || !m.deleted) &&
              (!opts?.self || m.self),
          )
          .slice(0, opts?.limit ?? 100);
      },
    },
    isInternalEmail: async (email) => email.endsWith("@example.com"),
    unansweredReply: async () => {},
    guestReply: async (destination) => void guestReplies.push(destination),
    turns: { start: async (turn) => void turns.push(turn) },
    onAction: async () => {},
    registerGroup: async () => {},
  });
  return { inbound, ingested, reads, guestReplies, turns };
}

const normalization: DiscordNormalizationDeps = {
  account: GUILD,
  boundGuildId: GUILD,
  bot: BOT,
  resolveIdentity: async ({ userId }) =>
    userId === "111" ? { linked: true, currentMember: true, email: "ada@example.com", name: "Ada" } : undefined,
};

async function deletion(messageId: string, channel: { id: string; threadId?: string; dm?: boolean }) {
  const event = await normalizeDiscordDeletionEvent(
    {
      eventId: `discord:message:deleted:${messageId}`,
      messageId,
      channel: channel.dm ? { id: channel.id, dm: true } : { ...channel, guildId: GUILD },
      ...(channel.dm ? { recipient: { id: "111" } } : {}),
    },
    normalization,
  );
  assert.ok(event);
  return event;
}

test("an id-only Discord deletion tombstones the mirrored message in place, keeping its ts, thread, author, and self mark", async () => {
  const reply = "1200000000000000011";
  const own = "1200000000000000012";
  const h = harness([
    {
      container: GROUP,
      surface: "discord",
      ts: `1765368000${pad(reply)}`,
      sub: THREAD,
      authorId: "ada@example.com",
      authorName: "Ada",
      text: "thread reply",
      createdAt: 1765368000000,
    },
    {
      container: GROUP,
      surface: "discord",
      ts: `1765368123${pad(own)}`,
      sub: THREAD,
      authorId: "999",
      text: "agent reply",
      self: true,
      bot: true,
      createdAt: 1765368123000,
    },
  ]);
  assert.deepEqual(await h.inbound.dispatch(await deletion(reply, { id: CHANNEL, threadId: THREAD })), {
    status: 200,
    body: { ok: true },
  });
  assert.deepEqual(await h.inbound.dispatch(await deletion(own, { id: CHANNEL, threadId: THREAD })), {
    status: 200,
    body: { ok: true },
  });
  assert.deepEqual(h.ingested, [
    [
      {
        surface: "discord",
        container: GROUP,
        ts: `1765368000${pad(reply)}`,
        sub: THREAD,
        authorId: "ada@example.com",
        text: "thread reply",
        handled: true,
        deleted: true,
        createdAt: 1765368000000,
        members: [],
        kind: "group",
      },
    ],
    [
      {
        surface: "discord",
        container: GROUP,
        ts: `1765368123${pad(own)}`,
        sub: THREAD,
        authorId: "999",
        text: "agent reply",
        self: true,
        bot: true,
        handled: true,
        deleted: true,
        createdAt: 1765368123000,
        members: [],
        kind: "group",
      },
    ],
  ]);
  assert.ok(h.reads.every(([container, opts]) => container === GROUP && opts?.includeDeleted && opts.tsSuffixes));
  assert.deepEqual(h.turns, []);
});

test("a deletion of a message the chat never mirrored leaves a tombstone, and one already gone is left alone", async () => {
  const unseen = "1200000000000000023";
  const gone = "1200000000000000022";
  const h = harness([
    {
      container: GROUP,
      surface: "discord",
      ts: `1765368000${pad(gone)}`,
      text: "",
      deleted: true,
      createdAt: 1765368000000,
    },
  ]);
  assert.deepEqual(await h.inbound.dispatch(await deletion(gone, { id: CHANNEL })), {
    status: 200,
    body: { ok: true },
  });
  assert.equal(h.ingested.length, 0);
  assert.deepEqual(await h.inbound.dispatch(await deletion(unseen, { id: CHANNEL })), {
    status: 200,
    body: { ok: true },
  });
  assert.deepEqual(
    h.ingested.map(([e]) => [e!.container, e!.deleted, e!.text]),
    [[GROUP, true, ""]],
  );
});

test("a Discord DM deletion needs the DM to list exactly one internal member", async () => {
  const id = "1200000000000000031";
  const h = harness([
    { container: DM_CHAT, surface: "discord", ts: `1765368000${pad(id)}`, text: "hi", createdAt: 1765368000000 },
  ]);
  const event = await deletion(id, { id: DM, dm: true });
  for (const members of [[BOT], [{ id: "111", member: true }, BOT], [ADA, ADA, BOT]])
    assert.ok((await h.inbound.dispatch({ ...event, chat: { ...event.chat, members } })).body.ignored);
  assert.equal(h.ingested.length, 0);
  assert.deepEqual(await h.inbound.dispatch(event), { status: 200, body: { ok: true } });
  assert.deepEqual(
    h.ingested.map(([e]) => [e!.container, e!.deleted, e!.kind]),
    [[DM_CHAT, true, "dm"]],
  );
});

function guestMention(thread?: string) {
  return {
    protocol: 2,
    event_id: "ev-guest",
    type: "message.created",
    account: GUILD,
    chat: { id: CHANNEL, kind: "group", name: "general", members: [{ id: "222", name: "Guest" }, BOT] },
    ...(thread ? { thread_id: thread } : {}),
    message: {
      id: "1200000000000000041",
      user: { id: "222", name: "Guest" },
      body: "hey <@999>",
      mentions_agent: true,
      created_at: "2026-12-10T12:00:00.000Z",
    },
  };
}

test("an unlinked Discord member's mention is refused where a reply would go, and starts no turn", async () => {
  const h = harness([]);
  assert.deepEqual(await h.inbound.dispatch(guestMention()), {
    status: 200,
    body: { ok: true, ignored: "guest_author" },
  });
  assert.deepEqual(await h.inbound.dispatch(guestMention(THREAD)), {
    status: 200,
    body: { ok: true, ignored: "guest_author" },
  });
  assert.deepEqual(
    h.guestReplies.map((d) => d.target),
    [`${GROUP}:1200000000000000041`, `${GROUP}:${THREAD}`],
  );
  assert.deepEqual(h.turns, []);
});

test("a bulk deletion reads the chat once and writes every tombstone in one batch, whatever its size", async () => {
  for (const size of [2, 40]) {
    const ids = Array.from({ length: size }, (_, i) => String(1200000000000001000n + BigInt(i)));
    const h = harness(
      ids.map((id) => ({
        container: GROUP,
        surface: "discord",
        ts: `1765368000${pad(id)}`,
        authorId: "ada@example.com",
        text: `message ${id}`,
        createdAt: 1765368000000,
      })),
    );
    const event = await deletion(ids[0]!, { id: CHANNEL });
    assert.deepEqual(await h.inbound.dispatchDeletions(event, ids), { status: 200, body: { ok: true } });
    assert.deepEqual([h.reads.length, h.ingested.length, h.ingested[0]!.length], [1, 1, size]);
    assert.ok(h.ingested[0]!.every((e) => e.deleted && e.authorId === "ada@example.com"));
  }
});
