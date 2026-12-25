import { channelPair, seedChannels, seedMembers, testChannel } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import type { TurnRequest } from "../src/types.ts";
import type { SurfaceContextResult } from "../src/reach/reach.ts";
import { testConfig } from "./support/test-config.ts";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freshApp() {
  const dataDir = mkdtempSync(join(tmpdir(), "ap-readtools-"));
  return buildApp(testConfig({ dataDir }));
}

const actor = { externalId: "U1", displayName: "Ada" };
const mate = { externalId: "U2", displayName: "Bob", type: "internal" as const };

function mention(text: string, channel: string, root: string, audience: any[] = [actor, mate]): TurnRequest {
  const publishMembers = audience.some((p) => p.type === "guest") ? undefined : audience;
  const threadRef = `ch:${channel}:${root}`;
  return {
    surface: "slack",
    actor,
    conversation: { kind: "channel", threadRef, channelRef: channel, audience, publishMembers },
    deliveryTarget: `${channel}:${root}`,
    text,
    origin: { kind: "human" },
    async: true,
  };
}

async function joinChannel(built: ReturnType<typeof freshApp>, channelId: string): Promise<void> {
  const people = [actor, mate].map((p) => ({ principalId: p.externalId, displayName: p.displayName }));
  await seedMembers(
    built.app,
    people.map((p) => ({ ...p, type: "internal" as const })),
  );
  await seedChannels(
    built.app,
    [testChannel(channelId, channelId)],
    people.map(({ principalId }) => channelPair(channelId, principalId)),
  );
}

function startFulfiller(app: any, messages: unknown[], extra: Partial<SurfaceContextResult> = {}) {
  let running = true;
  const loop = (async () => {
    while (running) {
      const pending = await app.pendingContextRequests("slack");
      for (const r of pending) await app.fulfillContextRequest(r.id, { result: { messages, ...extra } });
      await sleep(20);
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}

async function subToolResult(built: any, root: string, tool: string, deadlineMs = 6_000): Promise<any> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const sub = await built.sessions.getByThread(`ch:${root}`);
    if (sub) {
      const items = await built.sessions.getItems(sub.id);
      const hit = items.find((item: any) => item.kind === "AgentMessage" && item.variant === null && item.text);
      if (hit) return hit.text as string;
    }
    await sleep(50);
  }
  throw new Error(`no assistant reply for ${tool}`);
}

test("read_thread leaves an omitted limit to the surface provider", async () => {
  const built = freshApp();
  built.runtime.start();
  let running = true;
  const queries: any[] = [];
  const loop = (async () => {
    while (running) {
      for (const request of await built.app.pendingContextRequests("slack")) {
        queries.push(request.query);
        await built.app.fulfillContextRequest(request.id, { result: { messages: [] } });
      }
      await sleep(20);
    }
  })();
  try {
    await built.app.turn(mention("!read_thread", "C10", "1000.1"));
    assert.match(await subToolResult(built, "C10:1000.1", "read_thread"), /read 0 message/);
    assert.equal(queries.length, 1);
    assert.equal(queries[0].count, undefined);
  } finally {
    running = false;
    await loop;
    await built.runtime.stop();
  }
});

test("whats_new returns POINTERS (counts of new-here + other active threads), never message prose", async () => {
  const built = freshApp();
  built.runtime.start();
  const root = "C10:1000.1";
  const stop = startFulfiller(
    built.app,
    [
      { ts: "1000.1", author: "Ann", text: "the anchor message" },
      { ts: "1000.2", author: "Bob", text: "here 1", threadTs: "1000.1" },
      { ts: "1000.3", author: "you", text: "here 2 from a person named you", threadTs: "1000.1" },
      { ts: "1000.4", author: "you", text: "the agent's own reply", threadTs: "1000.1" },
      { ts: "2000.2", author: "Dee", text: "other 1", threadTs: "2000.1" },
      { ts: "2000.3", author: "Eve", text: "other 2", threadTs: "2000.1" },
      { ts: "3000.1", author: "Fay", text: "a top-level channel post" },
    ],
    { selfTs: ["1000.4"] },
  );
  try {
    await built.app.turn(mention("!whats_new", "C10", "1000.1"));
    const reply = await subToolResult(built, root, "whats_new");
    assert.match(reply, /whats_new here=3 others=1/);
  } finally {
    await stop();
    await built.runtime.stop();
  }
});

test("enabled mirror search uses the current channel and returns author/snippet pointers without a live pull", async () => {
  const built = freshApp();
  built.runtime.start();
  const root = "C11:1100.1";
  await built.surfaceCache.ingest([
    { container: "C11", ts: "1100.2", authorName: "Bob", text: "the budget doc is in shared/q2.md" },
    { container: "C11", ts: "1100.3", authorName: "Cat", text: "unrelated chatter" },
    { container: "CSECRET", ts: "1100.4", authorName: "Eve", text: "the secret budget" },
  ]);
  try {
    await built.app.turn(mention("!search budget", "C11", "1100.1"));
    const reply = await subToolResult(built, root, "search");
    assert.match(reply, /search\(cache\) 1 hit/);
    assert.deepEqual(await built.app.pendingContextRequests("slack"), []);
    assert.match(reply, /first=Bob:the budget doc/);
  } finally {
    await built.runtime.stop();
  }
});

function surfaceTool(tc: Record<string, unknown>): any {
  const ref = { current: tc } as unknown as ToolContextRef;
  return createAgentTools(ref, { surfaceTools: true }).find((t) => t.name === "slack")!;
}

test("search action appends the mirror-coverage window to hits, and gives an honest no-match line when the mirror is bounded", async () => {
  const hit = await surfaceTool({
    async search() {
      return {
        ok: true,
        hits: [{ author: "Bob", when: "t", ref: "1.1", snippet: "the budget doc" }],
        source: "cache",
        coverageSince: "2026-06-01T00:00:00.000Z",
      };
    },
  }).execute("c1", { action: "search", query: "budget" });
  assert.match(hit.content[0].text, /the budget doc/);
  assert.match(hit.content[0].text, /mirror covers this channel since 2026-06-01/);

  const bounded = await surfaceTool({
    async search() {
      return { ok: true, hits: [], source: "cache", coverageSince: "2026-06-01T00:00:00.000Z" };
    },
  }).execute("c2", { action: "search", query: "budget" });
  assert.match(bounded.content[0].text, /no matches in the mirror — it only covers this channel since 2026-06-01/);
  assert.match(bounded.content[0].text, /retry with source "slack"/);

  const plain = await surfaceTool({
    async search() {
      return { ok: true, hits: [], source: "cache" };
    },
  }).execute("c3", { action: "search", query: "budget" });
  assert.match(plain.content[0].text, /nothing here matches "budget"/);

  const live = await surfaceTool({
    async search() {
      return { ok: true, hits: [], source: "slack" };
    },
  }).execute("c4", { action: "search", query: "budget" });
  assert.match(live.content[0].text, /as far as the asking person can see/);
});

test("search action forwards the `source` param to the tool context (§4.3)", async () => {
  let seen: string | undefined;
  await surfaceTool({
    async search(_q: string, opts?: { source?: string }) {
      seen = opts?.source;
      return { ok: true, hits: [], source: "live" };
    },
  }).execute("c1", { action: "search", query: "x", source: "slack" });
  assert.equal(seen, "slack");
});

test("whats_new action appends the mirror-coverage window when known", async () => {
  const r = await surfaceTool({
    async whatsNew() {
      return {
        ok: true,
        hereNew: 2,
        activeSubConversations: 1,
        latest: "5.0",
        coverageSince: "2026-06-01T00:00:00.000Z",
      };
    },
  }).execute("c1", { action: "whats_new" });
  assert.match(r.content[0].text, /mirror covers this channel since 2026-06-01/);
});

test("search/whats_new surface the mirror coverage window end-to-end once the mirror has ingested history (§4.1/§4.2)", async () => {
  const built = freshApp();
  built.runtime.start();
  const root = "C30:3000.1";
  await built.app.ingestSurfaceEvents(
    [
      {
        container: "C30",
        ts: "3000.1",
        authorId: "U2",
        authorName: "Bob",
        text: "an old budget note",
        createdAt: 1,
      },
    ],
    "slack",
  );
  const stop = startFulfiller(built.app, [{ ts: "3000.1", author: "Bob", text: "the budget doc" }]);
  try {
    await built.app.turn(mention("!search budget", "C30", "3000.1"));
    const searchReply = await subToolResult(built, root, "search");
    assert.match(searchReply, /coverage=\d{4}-\d\d-\d\d/, "the search reply carries the mirror coverage floor");
    await built.app.turn(mention("!whats_new", "C30", "3000.2"));
    const wnReply = await subToolResult(built, "C30:3000.2", "whats_new");
    assert.match(wnReply, /coverage=\d{4}-\d\d-\d\d/, "whats_new carries the mirror coverage floor");
  } finally {
    await stop();
    await built.runtime.stop();
  }
});

test("search source=slack routes through the live-search seam; an unconfigured plugin surfaces the not-configured line (§4.3)", async () => {
  const built = freshApp();
  built.runtime.start();
  const root = "C31:3100.1";
  let running = true;
  const loop = (async () => {
    while (running) {
      for (const r of await built.app.pendingContextRequests("slack")) {
        const body = (r as any).query?.searchAll
          ? { messages: [], liveSearch: "unconfigured" as const }
          : { messages: [] };
        await built.app.fulfillContextRequest(r.id, { result: body });
      }
      await sleep(20);
    }
  })();
  try {
    await joinChannel(built, "C31");
    await built.app.turn(mention("!search source=slack budget", "C31", "3100.1"));
    const reply = await subToolResult(built, root, "search");
    assert.match(reply, /live search isn't configured/);
  } finally {
    running = false;
    await loop;
    await built.runtime.stop();
  }
});

test("search source=slack with no connected login for the asker tells the agent to offer a connect link, and a Slack bot's turn never searches live (§4.3)", async () => {
  const built = freshApp();
  built.runtime.start();
  const root = "C32:3200.1";
  let running = true;
  const liveQueries: any[] = [];
  const loop = (async () => {
    while (running) {
      for (const r of await built.app.pendingContextRequests("slack")) {
        const q = (r as any).query ?? {};
        if (q.searchAll) liveQueries.push(q);
        const body =
          q.searchAll && !q.viewerToken ? { messages: [], liveSearch: "unconnected" as const } : { messages: [] };
        await built.app.fulfillContextRequest(r.id, { result: body });
      }
      await sleep(20);
    }
  })();
  try {
    await joinChannel(built, "C32");
    await built.app.turn(mention("!search source=slack budget", "C32", "3200.1"));
    const reply = await subToolResult(built, root, "search");
    assert.match(reply, /no connected one/, "the miss explains the missing login");
    assert.match(reply, /self-connect|Connectors page/, "and points at the session-gated self-connect page");
    await built.app.turn({ ...mention("!search source=slack budget", "C33", "3300.1"), botActor: true });
    assert.match(await subToolResult(built, "C33:3300.1", "search"), /a Slack bot's turn cannot use it/);
    const gm = mention("!search source=slack budget", "C34", "3400.1", [actor, { externalId: "G1", type: "guest" }]);
    await built.app.turn(gm);
    assert.match(await subToolResult(built, "C34:3400.1", "search"), /all-internal conversation/);
    assert.equal(liveQueries.length, 1);
    assert.equal(liveQueries[0].searchRoom?.kind, "public");
    assert.equal(liveQueries[0].viewerSlackId, "U1");
  } finally {
    running = false;
    await loop;
    await built.runtime.stop();
  }
});

test("set_standing_order writes the channel policy the ambient judge reads (recorded via a real turn)", async () => {
  const built = freshApp();
  built.runtime.start();
  try {
    await built.app.turn(
      mention("!set_standing_order when someone posts a tweet link, reply with a piratey line", "C20", "2000.1"),
    );
    const reply = await subToolResult(built, "C20:2000.1", "set_standing_order");
    assert.match(reply, /standing order set/);
    const policy = await built.app.getChannelPolicy("C20");
    assert.ok(policy && /piratey/.test(policy.orders), "the policy store holds what the tool wrote");

    await built.app.turn(mention("!get_standing_order", "C20", "2000.2"));
    const got = await subToolResult(built, "C20:2000.2", "get_standing_order");
    assert.match(got, /piratey/);
  } finally {
    await built.runtime.stop();
  }
});

test("successful Slack reads preserve partial-context and rate-limit guidance in model tool results", async () => {
  const guidance =
    "Some context is missing. Slack history is rate-limited; retry in 60 seconds or set up your own Slack app at https://qm.test/admin/?setup=slack";
  const tool = surfaceTool({
    async readThread() {
      return { ok: true, messages: [{ text: "available thread context" }], message: guidance };
    },
    async whatsNew() {
      return { ok: true, hereNew: 2, activeSubConversations: 1, message: guidance };
    },
    async search() {
      return { ok: true, hits: [{ snippet: "available search hit" }], source: "cache", message: guidance };
    },
  });
  for (const [action, expected] of [
    ["read_thread", "available thread context"],
    ["whats_new", "2 new in this thread"],
    ["search", "available search hit"],
  ]) {
    const result = await tool.execute(`partial-${action}`, { action, query: "available" });
    const output = result.content.map((item: { text?: string }) => item.text ?? "").join("\n");
    assert.ok(output.includes(expected!), action);
    assert.ok(output.includes(guidance), action);
  }
});

test("external Slack accounts disable in-process surface-context and mirror reads", async () => {
  const { createSurfaceToolDeps } = await import("../src/surfaces/surface-tools.ts");
  const fail = async () => {
    throw new Error("should not query internal surface");
  };
  const extPol = { companyDomains: ["a.co"], companyTeamIds: ["T1"], serviceCredentials: [] };
  const mk = (surface: string, surfaceContext: any, account?: { id: string }, key = "partner", extra?: any) =>
    createSurfaceToolDeps({
      tenant: { id: "t1" } as any,
      deps: {
        externalSlackPolicies: { [key]: extPol },
        surfaceContext,
        surfaceCache: { search: fail },
        surfaces: new Map([[surface, { capabilities: { mirrored: true, nativeActor: true } }]]),
      } as any,
      input: { surface, surfaceTools: true, origin: { kind: "human" } } as any,
      actor: { id: "u1" } as any,
      conversation: { kind: "dm", audience: [] } as any,
      session: { id: "s1" } as any,
      scopeId: "personal:u1" as any,
      strictReadOnly: false,
      defaultDestination: {
        type: surface,
        target: "D1",
        audienceScopeId: "personal:u1",
        ...(account ? { account } : {}),
      },
      blobTransfer: {} as any,
      fileRegistration: {} as any,
      provision: fail as any,
      openStored: fail as any,
      postProvenance: () => ({}) as any,
      postKeys: {} as any,
      spine: {} as any,
      ...extra,
    })!;
  const deps = mk("slack", { pull: fail, searchLive: fail }, { id: "partner" });
  const defExt = mk("slack", { pull: fail, searchLive: fail }, undefined, "default");
  const cross = mk("slack", { pull: fail, searchLive: fail }, undefined, "partner", {
    defaultDestination: { type: "slack", target: "C2:1" },
  });
  assert.equal((await deps.readThread!()).ok, false);
  assert.equal((await defExt.readThread!()).ok, false);
  assert.equal((await deps.whatsNew!()).ok, false);
  assert.equal((await deps.search!("q", { source: "slack" })).ok, false);
  assert.equal((await deps.search!("q", { source: "mirror" })).ok, false);
  const blocked = await cross.readThread!();
  assert.deepEqual([blocked.ok, /all-internal audience/.test(blocked.message ?? "")], [false, true]);
  assert.equal((await cross.search!("q", { source: "mirror" })).ok, false);
  let pulled = 0;
  const nonSlack = mk("partner-chat", { pull: async () => (++pulled, { messages: [] }) }, { id: "partner" });
  assert.equal((await nonSlack.readThread!()).ok, true);
  assert.equal(pulled, 1);
});
