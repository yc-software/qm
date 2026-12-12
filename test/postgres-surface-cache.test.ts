import { test } from "node:test";
import assert from "node:assert/strict";
import { createPostgresSurfaceCache } from "../src/surface-cache/surface-cache.ts";
import { createPostgresChannelPolicyStore } from "../src/surface-cache/channel-policy-store.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres surface-cache tests";

test("pg surface-cache: upsert idempotency + last-writer-wins on change-time", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    await cache.ingest([{ container: "C1", ts: "1.0", authorId: "U1", text: "original", createdAt: 1 }]);
    await cache.ingest([{ container: "C1", ts: "1.0", authorId: "U1", text: "original", createdAt: 1 }]);
    let msgs = await cache.readMessages("C1");
    assert.equal(msgs.length, 1, "the same ts stays one row");
    await cache.ingest([{ container: "C1", ts: "1.0", text: "edited", editedAt: 5, createdAt: 1 }]);
    msgs = await cache.readMessages("C1");
    assert.equal(msgs[0]!.text, "edited", "the edit wins");
    await cache.ingest([{ container: "C1", ts: "1.0", text: "original", createdAt: 1 }]);
    msgs = await cache.readMessages("C1");
    assert.equal(msgs[0]!.text, "edited", "a stale original does not clobber the newer edit");
  } finally {
    await cache.close();
  }
});

test("pg surface-cache: markHandled sets + survives a later ingest (edit) of the same ts", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    await cache.markHandled("CH1", "9.0");
    let msgs = await cache.readMessages("CH1", { noFallback: true });
    assert.equal(msgs[0]?.handled, true, "markHandled upserts a handled row even before ingest");

    await cache.ingest([{ container: "CH1", ts: "9.0", authorId: "U1", text: "the real body", createdAt: 1 }]);
    msgs = await cache.readMessages("CH1", { noFallback: true });
    assert.equal(msgs[0]!.text, "the real body", "ingest fills the body");
    assert.equal(msgs[0]!.handled, true, "ingest never clears handled");

    await cache.ingest([{ container: "CH2", ts: "1.0", text: "hi", createdAt: 1 }]);
    await cache.markHandled("CH2", "1.0");
    const c2 = await cache.readMessages("CH2", { noFallback: true });
    assert.equal(c2[0]!.handled, true, "markHandled flips an existing row");
    await cache.ingest([{ container: "CH2", ts: "1.0", text: "edited", editedAt: 5, createdAt: 1 }]);
    const c2b = await cache.readMessages("CH2", { noFallback: true });
    assert.equal(c2b[0]!.text, "edited", "the edit re-ingests the new text");
    assert.equal(c2b[0]!.handled, true, "an edit keeps handled set");

    await cache.ingest([{ container: "CH3", ts: "1.0", text: "thread follow", handled: true, createdAt: 1 }]);
    const c3 = await cache.readMessages("CH3", { noFallback: true });
    assert.equal(c3[0]!.text, "thread follow", "born-handled ingest still writes the body");
    assert.equal(c3[0]!.handled, true, "handled:true at ingest is stored");
    await cache.ingest([{ container: "CH3", ts: "1.0", text: "thread follow", createdAt: 1 }]);
    const c3b = await cache.readMessages("CH3", { noFallback: true });
    assert.equal(c3b[0]!.handled, true, "a later plain re-ingest never clears born-handled");
  } finally {
    await cache.close();
  }
});

test("pg surface-cache: tsvector search + active threads + membership", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    await cache.ingest([
      {
        container: "CS1",
        ts: "1.0",
        text: "the Q3 launch shipped",
        members: ["U1", "U2"],
        containerName: "launch",
        kind: "channel",
        createdAt: 1,
      },
      { container: "CS1", ts: "2.0", sub: "T1", text: "a thread reply about the launch", createdAt: 2 },
      { container: "CS1", ts: "3.0", text: "unrelated chatter", createdAt: 3 },
      { container: "CS1", ts: "4.0", text: "deleted launch note", deleted: true, createdAt: 4 },
    ]);
    const hits = await cache.search("launch");
    assert.ok(hits.length >= 2, "tsvector matches the two live 'launch' messages");
    assert.ok(!hits.some((h) => h.deleted), "the deleted row is excluded from search");
    const threads = await cache.activeThreads({ container: "CS1" });
    assert.equal(threads.length, 1, "activeThreads projects the one sub-conversation");
    assert.equal(threads[0]!.sub, "T1");
    assert.deepEqual((await cache.members("CS1")).sort(), ["U1", "U2"]);
    assert.equal(await cache.isMember("CS1", "U1"), true);
    assert.equal(await cache.isMember("CS1", "U9"), false);
    const st = await cache.containerState("CS1");
    assert.equal(st?.name, "launch");
    assert.equal(st?.kind, "channel", "the container kind round-trips through the store");
    assert.equal(st?.lastTs, "4.0");
    assert.equal((await cache.listContainers()).find((c) => c.container === "CS1")?.kind, "channel");
  } finally {
    await cache.close();
  }
});

test(
  "pg surface-cache: activeThreads excludes deleted + sub-null rows, orders by activity, honors limit",
  { skip },
  async () => {
    const cache = createPostgresSurfaceCache(URL!);
    try {
      await cache.ingest([
        { container: "CT1", ts: "1.0", sub: "T-a", text: "a1", createdAt: 9000000000001 },
        { container: "CT1", ts: "2.0", sub: "T-a", text: "a2", createdAt: 9000000000002 },
        { container: "CT1", ts: "2.5", sub: "T-a", text: "gone", deleted: true, createdAt: 9000000000005 },
        { container: "CT1", ts: "3.0", sub: "T-b", text: "b1", createdAt: 9000000000003 },
        { container: "CT1", ts: "4.0", text: "top-level, no sub", createdAt: 9000000000004 },
        { container: "CT1", ts: "5.0", sub: "T-c", text: "only deleted", deleted: true, createdAt: 9000000000006 },
        { container: "CT2", ts: "6.0", sub: "T-d", text: "d1", createdAt: 9000000000007 },
      ]);
      const threads = await cache.activeThreads({ container: "CT1" });
      assert.equal(threads.length, 2, "sub-null, deleted-only, and other-container rows are excluded");
      assert.equal(threads[0]!.sub, "T-b", "newest live activity first");
      const a = threads.find((t) => t.sub === "T-a")!;
      assert.equal(a.messageCount, 2, "the deleted reply does not count");
      assert.equal(a.lastTs, "2.0", "the deleted reply does not advance lastTs");
      assert.equal(a.lastActivityAt, 9000000000002, "the deleted reply does not advance lastActivityAt");
      const limited = await cache.activeThreads({ limit: 1 });
      assert.equal(limited.length, 1);
      assert.equal(limited[0]!.sub, "T-d", "the cross-container query returns the newest thread");
    } finally {
      await cache.close();
    }
  },
);

test("pg surface-cache: oldest_ts is the numeric floor (ts::numeric compare, not lexical)", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    await cache.ingest([{ container: "CF1", ts: "1000.1", text: "newest", createdAt: 3 }]);
    await cache.ingest([{ container: "CF1", ts: "999.1", text: "older", createdAt: 2 }]);
    await cache.ingest([{ container: "CF1", ts: "1500.1", text: "even newer", createdAt: 4 }]);
    const st = await cache.containerState("CF1");
    assert.equal(st?.oldestTs, "999.1", "the coverage floor is the numerically-smallest ts");
  } finally {
    await cache.close();
  }
});

test("pg channel-policy: set + get + list", { skip }, async () => {
  const store = createPostgresChannelPolicyStore(URL!);
  try {
    await store.set("C1", "flag anything about the Q3 launch", { setBy: "U-admin" });
    const p = await store.get("C1");
    assert.equal(p?.orders, "flag anything about the Q3 launch");
    assert.equal(p?.setBy, "U-admin");
    await store.set("C1", "stay silent unless @mentioned");
    assert.equal((await store.get("C1"))?.orders, "stay silent unless @mentioned");
    assert.equal((await store.list()).length, 1);
  } finally {
    await store.close();
  }
});

test(
  "pg channel-policy: ambientEnabled tri-state — unset default, round-trip, omitted preserved, null clears",
  { skip },
  async () => {
    const store = createPostgresChannelPolicyStore(URL!);
    try {
      await store.set("CPA1", "watch", { setBy: "U-admin" });
      assert.equal((await store.get("CPA1"))?.ambientEnabled, undefined, "unset by default");
      await store.set("CPA1", "watch", { setBy: "U-admin", ambientEnabled: false });
      assert.equal((await store.get("CPA1"))?.ambientEnabled, false);
      await store.set("CPA1", "watch more");
      assert.equal((await store.get("CPA1"))?.ambientEnabled, false, "omitted arg leaves the override unchanged");
      await store.set("CPA1", "watch more", { ambientEnabled: null });
      assert.equal((await store.get("CPA1"))?.ambientEnabled, undefined, "null clears back to the default rule");
      const h = await store.history("CPA1");
      assert.deepEqual(
        h.map((r) => r.ambientEnabled),
        [undefined, false, false, undefined].reverse(),
        "revisions record the override",
      );
    } finally {
      await store.close();
    }
  },
);

test("pg channel-policy: history appends a revision per set with provenance", { skip }, async () => {
  const store = createPostgresChannelPolicyStore(URL!);
  try {
    await store.set("CPH1", "watch the launch", { setBy: "U-alice", sessionId: "sess-1" });
    await store.set("CPH1", "watch the launch and incidents", { setBy: "U-bob", sessionId: "sess-2" });
    const h = await store.history("CPH1");
    assert.equal(h.length, 2);
    assert.equal(h[0]?.orders, "watch the launch and incidents");
    assert.equal(h[0]?.setBy, "U-bob");
    assert.equal(h[0]?.sessionId, "sess-2");
    assert.equal(h[1]?.setBy, "U-alice");
  } finally {
    await store.close();
  }
});

test("pg surface-cache: mentions JSONB round-trips and survives a mention-less edit", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    await cache.ingest([
      { container: "Cm", ts: "9.0", text: "hi @jordan", mentions: { U1: "jordan", U2: "avery" }, createdAt: 1 },
    ]);
    let msgs = await cache.readMessages("Cm");
    assert.deepEqual(msgs[0]!.mentions, { U1: "jordan", U2: "avery" });
    await cache.ingest([{ container: "Cm", ts: "9.0", text: "hi @jordan edited", editedAt: 5, createdAt: 1 }]);
    msgs = await cache.readMessages("Cm");
    assert.deepEqual(msgs[0]!.mentions, { U1: "jordan", U2: "avery" }, "a mention-less edit keeps the prior mentions");
  } finally {
    await cache.close();
  }
});

test("pg surface-cache: revisedSince returns edits and deletions after the watermark", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  const container = `Crev-${Date.now()}`;
  try {
    await cache.ingest([
      { container, ts: "1.0", text: "a", createdAt: 1 },
      { container, ts: "2.0", text: "b", createdAt: 2 },
      { container, ts: "3.0", text: "c", createdAt: 3 },
    ]);
    const before = Date.now();
    await cache.ingest([{ container, ts: "1.0", text: "a2", editedAt: before + 10 }]);
    await cache.ingest([{ container, ts: "2.0", deleted: true }]);
    const revised = (await cache.revisedSince(container, before - 1)).sort((a, b) => (a.ts < b.ts ? -1 : 1));
    assert.deepEqual(
      revised.map((m) => [m.ts, m.text, m.deleted ?? false]),
      [
        ["1.0", "a2", false],
        ["2.0", "b", true],
      ],
    );
    assert.ok((revised.find((m) => m.ts === "2.0")!.deletedAt ?? 0) >= before);
    assert.ok(
      (await cache.revisedSince(container, before + 10)).some((m) => m.ts === "1.0"),
      "the watermark itself is included",
    );
    assert.ok(!(await cache.revisedSince(container, before + 11)).some((m) => m.ts === "1.0"));
  } finally {
    await cache.close();
  }
});

test("pg surface-cache: revisedSince includes self edits and scopes to a thread", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  const container = `Cthr-${Date.now()}`;
  try {
    await cache.ingest([
      { container, ts: "1.0", text: "root", createdAt: 1 },
      { container, ts: "1.5", sub: "1.0", text: "reply", createdAt: 2 },
      { container, ts: "2.0", text: "other root", createdAt: 3 },
      { container, ts: "2.5", sub: "2.0", text: "bot reply", self: true, createdAt: 4 },
    ]);
    await cache.ingest([
      { container, ts: "1.0", text: "root edited", editedAt: 10 },
      { container, ts: "1.5", sub: "1.0", text: "reply edited", editedAt: 11 },
      { container, ts: "2.0", text: "other root edited", editedAt: 12 },
      { container, ts: "2.5", sub: "2.0", text: "bot reply edited", self: true, editedAt: 13 },
    ]);
    assert.deepEqual(
      (await cache.revisedSince(container, 0)).map((m) => m.ts),
      ["2.5", "2.0", "1.5", "1.0"],
    );
    assert.deepEqual(
      (await cache.revisedSince(container, 0, { thread: "1.0" })).map((m) => m.ts),
      ["1.5", "1.0"],
    );
  } finally {
    await cache.close();
  }
});

test("pg mirror reads sanitize NUL, retain files and preserve newer text on a handled replay", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    await cache.ingest([
      {
        container: "CMIRROR",
        ts: "1.0",
        text: "a\0b \\u0000",
        editedAt: 50,
        files: [{ fileId: "F1", name: "notes\0.txt" }],
      },
    ]);
    await cache.ingest([{ container: "CMIRROR", ts: "1.0", text: "stale", handled: true }]);
    const [message] = await cache.readMessages("CMIRROR", { at: "1.0", noFallback: true });
    assert.equal(message?.text, "ab \\u0000");
    assert.equal(message?.handled, true);
    assert.equal(message?.files?.[0]?.name, "notes.txt");
    assert.deepEqual(await cache.readMessages("CMIRROR", { at: "2.0", noFallback: true }), []);
  } finally {
    await cache.close();
  }
});

test("cache revisions preserve attachments and parent against stale handled events", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    const base = { container: "CSNAPSHOT", ts: "2.0" };
    await cache.ingest([{ ...base, sub: "1.0", text: "latest", editedAt: 20, files: [{ fileId: "F1", name: "one" }] }]);
    await cache.ingest([
      { ...base, sub: "wrong", text: "stale", editedAt: 10, handled: true, files: [{ fileId: "F2" }] },
    ]);
    let [message] = await cache.readMessages(base.container, { at: base.ts });
    assert.equal(message?.text, "latest");
    assert.equal(message?.sub, "1.0");
    assert.equal(message?.handled, true);
    assert.deepEqual(
      message?.files?.map((f) => f.fileId),
      ["F1"],
    );
    await cache.ingest([{ ...base, sub: null, text: "root corrected", editedAt: 30 }]);
    [message] = await cache.readMessages(base.container, { at: base.ts });
    assert.equal(message?.sub, undefined);
    assert.deepEqual(
      message?.files?.map((f) => f.fileId),
      ["F1"],
    );
    await cache.ingest([{ ...base, text: "replacement", editedAt: 40, files: [{ fileId: "F2", name: "renamed" }] }]);
    [message] = await cache.readMessages(base.container, { at: base.ts });
    assert.equal(message?.sub, undefined);
    assert.deepEqual(
      message?.files?.map((f) => [f.fileId, f.name]),
      [["F2", "renamed"]],
    );
    await cache.ingest([{ ...base, text: "empty", editedAt: 50, files: [] }]);
    await cache.ingest([{ ...base, text: "stale", editedAt: 40, files: [{ fileId: "F2" }] }]);
    [message] = await cache.readMessages(base.container, { at: base.ts });
    assert.equal(message?.text, "empty");
    assert.equal(message?.files?.length ?? 0, 0);
    await cache.ingest([{ ...base, deleted: true }]);
    await cache.ingest([{ ...base, sub: "wrong", text: "revive", editedAt: 60, files: [{ fileId: "F3" }] }]);
    [message] = await cache.readMessages(base.container, { at: base.ts, includeDeleted: true });
    assert.equal(message?.deleted, true);
    assert.equal(message?.text, "empty");
    assert.equal(message?.sub, undefined);
    assert.equal(message?.files?.length ?? 0, 0);
  } finally {
    await cache.close();
  }
});

test("cache selects exact timestamps and oldest pages with live reply counts", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    const container = "CSELECT";
    await cache.ingest([
      { container, ts: "1.0", sub: null, text: "first" },
      { container, ts: "2.0", sub: "1.0", text: "reply" },
      { container, ts: "3.0", sub: "1.0", text: "deleted reply", deleted: true },
      { container, ts: "4.0", sub: null, text: "second root" },
      { container: "OTHER", ts: "5.0", sub: "1.0", text: "other container" },
    ]);
    assert.deepEqual(
      (await cache.readMessages(container, { timestamps: ["4.0", "1.0", "missing"] })).map((m) => m.ts),
      ["1.0", "4.0"],
    );
    assert.deepEqual(await cache.readMessages(container, { timestamps: [] }), []);
    await assert.rejects(cache.readMessages(container, { timestamps: Array(501).fill("1.0") }), /500/);
    const [oldest] = await cache.readMessages(container, { sub: null, oldestFirst: true, limit: 1 });
    assert.equal(oldest?.ts, "1.0");
    assert.equal(oldest?.replyCount, 1);
    assert.deepEqual(
      (await cache.readMessages(container, { sub: null, limit: 1 })).map((m) => m.ts),
      ["4.0"],
    );
    assert.deepEqual(
      (await cache.readMessages(container, { sub: "1.0", oldestFirst: true })).map((m) => m.ts),
      ["2.0"],
    );
    await cache.ingest([{ container, ts: "2.0", sub: null, text: "corrected" }]);
    assert.equal((await cache.readMessages(container, { at: "1.0" }))[0]?.replyCount, 0);
  } finally {
    await cache.close();
  }
});

test("pg attachment snapshots roll back with a failed ingestion transaction", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    const base = { container: "CATOMIC", ts: "1.0" };
    await cache.ingest([{ ...base, text: "original", files: [{ fileId: "F1" }], editedAt: 10 }]);
    await assert.rejects(
      cache.ingest([
        { ...base, text: "replacement", files: [], editedAt: 20 },
        { container: base.container, ts: "invalid timestamp", text: "invalid" },
      ]),
    );
    const [message] = await cache.readMessages(base.container, { at: base.ts });
    assert.equal(message?.text, "original");
    assert.deepEqual(
      message?.files?.map((f) => f.fileId),
      ["F1"],
    );
  } finally {
    await cache.close();
  }
});

test("channel history includes broadcasts while exact roots exclude them", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    const container = "CBROADCAST";
    await cache.ingest([
      { container, ts: "1.0", sub: null, text: "root" },
      { container, ts: "2.0", sub: "1.0", text: "ordinary reply" },
      { container, ts: "3.0", sub: "1.0", text: "broadcast", broadcast: true, editedAt: 20 },
    ]);
    await cache.ingest([
      { container, ts: "3.0", sub: "1.0", text: "stale", broadcast: false, editedAt: 10, handled: true },
    ]);
    await cache.ingest([{ container, ts: "3.0", sub: "1.0", text: "edit without subtype", editedAt: 30 }]);
    assert.deepEqual(
      (await cache.readMessages(container, { channelHistory: true })).map((m) => m.ts),
      ["1.0", "3.0"],
    );
    assert.deepEqual(
      (await cache.readMessages(container, { sub: null })).map((m) => m.ts),
      ["1.0"],
    );
    assert.equal((await cache.readMessages(container, { at: "3.0" }))[0]?.broadcast, true);
    await cache.ingest([
      { container, ts: "3.0", sub: "1.0", text: "corrected subtype", broadcast: false, editedAt: 40 },
    ]);
    assert.deepEqual(
      (await cache.readMessages(container, { channelHistory: true })).map((m) => m.ts),
      ["1.0"],
    );
  } finally {
    await cache.close();
  }
});

test("pg channel guidance edits compare the stored text atomically across connections", { skip }, async () => {
  const left = createPostgresChannelPolicyStore(URL!);
  const right = createPostgresChannelPolicyStore(URL!);
  const initial = "First rule. Second rule.";
  try {
    await left.set("CAS", initial, { ambientEnabled: true, bots: { B01NEWS: {} } });
    const attempts = await Promise.allSettled([
      left.set("CAS", "First updated. Second rule.", { expectedOrders: initial }),
      right.set("CAS", "First rule. Second updated.", { expectedOrders: initial }),
    ]);
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = attempts.find((result) => result.status === "rejected");
    assert.ok(rejected?.status === "rejected");
    assert.match(String(rejected.reason), /guidance changed/);
    assert.equal((await left.history("CAS")).length, 2);
    const current = (await right.get("CAS"))!;
    assert.equal(current.ambientEnabled, true);
    assert.deepEqual(current.bots, { B01NEWS: {} });
    await right.set("CAS", "First updated. Second updated.", { expectedOrders: current.orders });
    assert.equal((await left.get("CAS"))!.orders, "First updated. Second updated.");
    await assert.rejects(left.set("CAS-missing", "new", { expectedOrders: "old" }), /guidance changed/);
    assert.equal(await right.get("CAS-missing"), null);
    await left.set("CAS", undefined, { ambientEnabled: false });
    assert.equal((await right.get("CAS"))!.orders, "First updated. Second updated.");
    assert.equal((await left.history("CAS"))[0]!.orders, "First updated. Second updated.");
    await right.set("CAS-new", undefined, { bots: { B01NEWS: {} } });
    assert.equal((await left.get("CAS-new"))!.orders, "");
    await left.set("CAS", "replace");
    assert.equal((await right.get("CAS"))!.orders, "replace");
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
});

test("pg surface-cache: a ts suffix read finds only that message in the keyed container", { skip }, async () => {
  const cache = createPostgresSurfaceCache(URL!);
  try {
    const at = (s: number, id: number) => `${s}.${String(id).padStart(20, "0")}`;
    await cache.ingest([
      { surface: "partner-chat", container: "pc:1", ts: at(100, 7), text: "seven", self: true },
      { surface: "partner-chat", container: "pc:1", ts: at(100, 17), text: "seventeen" },
      { surface: "partner-chat", container: "pc:1", ts: at(200, 70), text: "seventy" },
      { surface: "partner-chat", container: "pc:2", ts: at(300, 7), text: "other chat" },
    ]);
    const find = (suffix: string, self?: boolean) =>
      cache
        .readMessages("pc:1", {
          surface: "partner-chat",
          tsSuffix: suffix,
          ...(self === undefined ? {} : { self }),
          noFallback: true,
        })
        .then((rows) => rows.map((m) => m.text));
    assert.deepEqual(await find(`.${"7".padStart(20, "0")}`), ["seven"]);
    assert.deepEqual(await find(`.${"17".padStart(20, "0")}`, false), ["seventeen"]);
    assert.deepEqual(await find(`.${"17".padStart(20, "0")}`, true), []);
    assert.deepEqual(await find(`.${"5".padStart(20, "0")}`), []);
    await assert.rejects(() => find(""), RangeError);
  } finally {
    await cache.close();
  }
});

test(
  "pg surface-cache: repliedSince finds threads with a live reply after each cursor from someone else",
  { skip },
  async () => {
    const cache = createPostgresSurfaceCache(URL!);
    try {
      await cache.ingest([
        { container: "CR1", ts: "2.0", sub: "R-a", authorId: "U_OTHER", text: "new", createdAt: 1 },
        { container: "CR1", ts: "2.1", sub: "R-b", authorId: "U_OWNER", text: "mine", createdAt: 1 },
        { container: "CR1", ts: "3.0", sub: "R-c", authorId: "U_OTHER", text: "gone", deleted: true, createdAt: 1 },
        { container: "CR1", ts: "1.0", sub: "R-d", authorId: "U_OTHER", text: "old", createdAt: 1 },
        { container: "CR1", ts: "2.2", sub: "R-e", text: "bot post without a user", createdAt: 1 },
      ]);
      const threads = ["R-a", "R-b", "R-c", "R-d", "R-e"].map((sub) => ({ container: "CR1", sub, after: "1.5" }));
      assert.deepEqual(await cache.repliedSince(threads, { excludeAuthor: "U_OWNER" }), [
        { container: "CR1", sub: "R-a" },
        { container: "CR1", sub: "R-e" },
      ]);
    } finally {
      await cache.close();
    }
  },
);
