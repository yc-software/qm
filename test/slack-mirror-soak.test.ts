import { test } from "node:test";
import assert from "node:assert/strict";
import { createSlackHistoryReader } from "../src/slack/history.ts";
import { slackMessageToIngestEvent } from "../src/slack/mirror.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { BotIdentity } from "../src/slack/directory.ts";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const ids = { botUserId: "UBOT", ownBotId: "BBOT" } as BotIdentity;

test("mirror selects newest channel roots and the first thread page", async () => {
  const cache = createPostgresSurfaceCache(testDatabaseUrl());
  const ts = (n: number) => String(n).padStart(6, "0");
  const slack = (m: { ts: string; thread_ts?: string }) => slackMessageToIngestEvent({ channel: "C1", ...m }, ids);
  await cache.ingest(Array.from({ length: 205 }, (_, i) => slack({ ts: ts(i) })));
  await cache.ingest(Array.from({ length: 250 }, (_, i) => slack({ ts: ts(300 + i), thread_ts: ts(204) })));
  const read = createSlackHistoryReader({
    ids,
    directory: {} as any,
    externalParticipantsEnabled: async () => true,
    core: { readSurfaceMessages: cache.readMessages } as unknown as SlackCoreClient,
  });
  const roots = await read({}, "C1");
  assert.equal(roots.raw.length, 200);
  assert.equal(roots.raw[0]?.ts, ts(5));
  assert.equal(roots.raw.at(-1)?.ts, ts(204));
  const thread = await read({}, "C1", ts(204));
  assert.equal(thread.raw.length, 200);
  assert.equal(thread.raw[0]?.ts, ts(204));
  assert.equal(thread.raw.at(-1)?.ts, ts(498));
  const expanded = await read({}, "C1", undefined, undefined, true);
  assert.equal(expanded.raw.length, 399);
  assert.equal(expanded.raw.at(-1)?.ts, ts(498));
});
