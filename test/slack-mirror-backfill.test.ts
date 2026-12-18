import { TEST_TENANT } from "./support/test-tenant-id.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSlackHistoryReader } from "../src/slack/history.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { BotIdentity } from "../src/slack/directory.ts";
import { registerSlackEvents } from "../src/slack/events.ts";
import { createDeduper } from "../src/slack/lib.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const ids = { botUserId: "UBOT", ownBotId: "BBOT" } as BotIdentity;

function fixture(fail?: Error, opts: { externalAccess?: boolean; externalOn?: boolean; allow?: string[] } = {}) {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  const state = { fail };
  const reads: string[] = [];
  const core = {
    readSurfaceMessages: (c: string, o?: any) => (reads.push(c), cache.readMessages(c, o)),
    surfaceHistoryFill: (_tenant: string, c: string, t?: string) => cache.historyFill(ambientTenant(), c, t),
    rememberSurfaceHistory: async (events, fill) => void (await cache.ingest(events, fill ? { fill } : {})),
  } as SlackCoreClient;
  const calls: string[] = [];
  const historyClient = {
    conversations: {
      history: async (args: any) => {
        calls.push(`history:${args.latest ?? ""}:${args.limit}`);
        if (state.fail) throw state.fail;
        return {
          messages: [
            { ts: "20.000000", text: "root", user: "U1", thread_ts: "20.000000", reply_count: 1 },
            { ts: "10.000000", text: "earlier plan", user: "U2" },
          ],
          has_more: !args.latest,
        };
      },
      replies: async (args: any) => {
        calls.push(`replies:${args.ts}:${args.limit}`);
        if (state.fail) throw state.fail;
        return {
          messages: [
            { ts: "20.000000", text: "root", user: "U1", thread_ts: "20.000000" },
            { ts: "21.000000", text: "what did we decide above?", user: "U1", thread_ts: "20.000000" },
          ],
        };
      },
    },
  };
  const directory = {
    getChannelInfo: async (_c: any, ch: string) => ({ id: ch, is_ext_shared: ch === "C_EXT" }),
    allInternalRosters: async (_c: any, refs: Array<{ id: string }>) =>
      refs[0]?.id === "C_ERR"
        ? Promise.reject(new Error("members_failed"))
        : new Map(refs.filter((r) => !opts.allow || opts.allow.includes(r.id)).map((r) => [r.id, []])),
  };
  const { externalAccess } = opts;
  const externalParticipantsEnabled = async () => opts.externalOn ?? true;
  const reader = () =>
    createSlackHistoryReader({
      tenant: TEST_TENANT,
      core,
      ids,
      directory,
      externalParticipantsEnabled,
      externalAccess,
      historyClient,
    });
  return { cache, calls, reads, state, reader, readHistory: reader() };
}

async function joinedLate(cache: ReturnType<typeof createPostgresSurfaceCache>) {
  await cache.ingest([
    { container: "C1", ts: "20.000000", text: "root", authorId: "U1" },
    { container: "C1", ts: "21.000000", sub: "20.000000", text: "what did we decide above?", authorId: "U1" },
  ]);
}

test("a first read fills from Slack once; later reads and restarted readers stay local", async () => {
  const { cache, calls, readHistory, reader } = fixture();
  await joinedLate(cache);
  const [thread, concurrent] = await Promise.all([
    readHistory({}, "C1", "20.000000", undefined, true),
    readHistory({}, "C1", "20.000000", undefined, true),
  ]);
  assert.deepEqual(thread.raw.map((m) => m.ts).sort(), ["20.000000", "21.000000"]);
  assert.deepEqual(concurrent.raw.map((m) => m.ts).sort(), ["20.000000", "21.000000"]);
  const channel = await readHistory({}, "C1");
  assert.ok(channel.raw.some((m) => m.text === "earlier plan"));
  const restarted = reader();
  await restarted({}, "C1", "20.000000");
  assert.ok((await restarted({}, "C1")).raw.some((m) => m.text === "earlier plan"));
  assert.deepEqual(calls, ["replies:20.000000:200", "history::200"]);
});

test("a rate-limited fill waits out Retry-After, falls back to the mirror, and is retried later", async () => {
  const limited = Object.assign(new Error("rate limited"), {
    code: "slack_webapi_rate_limited_error",
    retryAfter: 30,
  });
  const { cache, calls, readHistory, state, reader } = fixture(limited);
  await joinedLate(cache);
  const pages = await Promise.all([
    readHistory({}, "C1", "20.000000", undefined, true),
    readHistory({}, "C1", "20.000000", undefined, true),
  ]);
  pages.push(await readHistory({}, "C1"));
  for (const page of pages) assert.match(page.note!, /Try again in 30 seconds/);
  assert.deepEqual(pages[0]!.raw.map((m) => m.ts).sort(), ["20.000000", "21.000000"]);
  state.fail = undefined;
  const later = reader();
  await later({}, "C1", "20.000000", undefined, true);
  await later({}, "C1", "20.000000", undefined, true);
  assert.deepEqual(calls, ["replies:20.000000:200", "replies:20.000000:200"]);
});

test("older pages fill from Slack only beyond the stored range, and a rejoin refills", async () => {
  const { cache, calls, readHistory } = fixture();
  await joinedLate(cache);
  await readHistory({}, "C1", undefined, "15.000000");
  await readHistory({}, "C1");
  await cache.ingest([{ container: "C1", ts: "8.000000", text: "stored before the fill" }]);
  const edge = await readHistory({}, "C1", undefined, "10.500000");
  assert.deepEqual([edge.raw.map((m) => m.ts), edge.hasMore], [["10.000000"], true]);
  await readHistory({}, "C1", undefined, "10.000000");
  await readHistory({}, "C1", undefined, "5.000000");
  await readHistory({}, "C1", "20.000000");
  await readHistory.refill({}, "C1");
  await readHistory({}, "C1");
  await readHistory({}, "C1", "20.000000");
  assert.deepEqual(calls, [
    "history:15.000000:200",
    "history::200",
    "history:10.000000:200",
    "replies:20.000000:200",
    "history::200",
    "replies:20.000000:200",
  ]);
});

test("the bot joining a channel backfills it once, and a failed pull never blocks the join", async () => {
  const events = new Map<string, (args: any) => Promise<void>>();
  const pulled: string[] = [];
  let synced = 0;
  registerSlackEvents({ event: (n: string, h: any) => void events.set(n, h), message: () => {} } as any, {
    handler: {} as any,
    mirror: { present: async () => {} } as any,
    directory: {
      forceDirectorySync: async () => {
        synced++;
      },
    } as any,
    ids,
    deduper: createDeduper(),
    externalParticipantsEnabled: async () => true,
    allowActor: () => true,
    backfillHistory: async (_client, channel) => {
      pulled.push(channel);
      if (channel === "C2") throw new Error("rate limited");
    },
  });
  const join = (channel: string, user: string) =>
    events.get("member_joined_channel")!({
      event: { channel, user, event_ts: `${channel}${user}` },
      body: {},
      client: {},
    });
  await join("C1", "UBOT");
  await join("C1", "U9");
  await join("C2", "UBOT");
  assert.deepEqual(pulled, ["C1", "C2"]);
  assert.equal(synced, 3);
});

test("readHistory skips the Postgres cache for externalAccess and gated rooms", async () => {
  const ext = fixture(undefined, { externalAccess: true, externalOn: true });
  assert.equal((await ext.readHistory({}, "C1")).raw.length + (await ext.readHistory({}, "C1")).raw.length, 4);
  assert.deepEqual([ext.reads, await ext.cache.readMessages("C1")], [[], []]);
  const g = fixture(undefined, { externalOn: false, allow: ["C_INT"] });
  const chs = ["C_EXT", "C_GUEST", "C_ERR", "C_INT"];
  for (const ch of chs) await g.readHistory({}, ch);
  assert.deepEqual(await Promise.all(chs.map((c) => g.cache.readMessages(c).then((r) => r.length))), [0, 0, 0, 2]);
  assert.deepEqual(await Promise.all(chs.map((c) => g.cache.historyFill(ambientTenant(), c).then((f) => f !== null))), [
    false,
    false,
    false,
    true,
  ]);
  const rl = Object.assign(new Error("rl"), { code: "slack_webapi_rate_limited_error" });
  await assert.rejects(fixture(rl, { externalOn: false, allow: [] }).readHistory({}, "C_GUEST"));
});
