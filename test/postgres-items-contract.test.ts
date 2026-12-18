import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalDurableByteStore } from "../src/files/durable-byte-store.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { DuplicateCallError } from "../src/sessions/session-store.ts";
import {
  createPostgresToolOutputStore,
  cutToolOutput,
  DEFAULT_INLINE_TOKENS,
  parkedOutputKey,
} from "../src/sessions/tool-output.ts";
import { scopeId } from "../src/types.ts";
import { testTenant } from "./support/test-tenant.ts";
import type { Item, NewItem } from "../src/sessions/items.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the items contract test";

const stored = ({ sessionId: _sessionId, createdAt: _createdAt, ...item }: Item) =>
  Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null));

async function withSchema(
  prefix: string,
  fn: (ctx: {
    raw: import("pg").Pool;
    url: string;
    store: ReturnType<typeof createPostgresSessionStore>;
  }) => Promise<void>,
): Promise<void> {
  const pg = (await import("pg")).default;
  const url = new globalThis.URL(testDatabaseUrl());
  url.searchParams.set("application_name", `${prefix}_${randomUUID().replaceAll("-", "")}`);
  const raw = new pg.Pool({ connectionString: url.toString() });
  try {
    await fn({ raw, url: url.toString(), store: createPostgresSessionStore(url.toString()) });
  } finally {
    await raw.end();
  }
}

test("pg items keep turn, author and time in typed columns", { skip }, async () => {
  await withSchema("items_columns", async ({ raw, store }) => {
    const scope = scopeId("personal", "alice");
    const session = await store.getOrCreateByThread("web:columns", "dm", scope);
    const writer = { sessionId: session.id };
    const runId = randomUUID();
    const turn = { ...writer, turnId: runId };
    const user = await store.append(turn, { kind: "UserMessage", text: "hi", author: "alice" });
    await store.append(turn, { kind: "SteeringMessage", text: "also", author: "bob" });
    await store.append(turn, { kind: "AgentMessage", text: "hello", author: "ignored-on-agent-items" });
    await store.append({ ...writer, turnId: "not-a-uuid" }, { kind: "ToolCall", tool: "execute", callId: "c1" });
    await store.append(writer, { kind: "Error", errorCode: "turn_failure", text: "x" });
    const stopped = await store.append(turn, {
      kind: "Stop",
      author: "alice",
      body: { reason: "user", text: "Stopped" },
    });
    assert.deepEqual(stored((await store.getItem(session.id, stopped.seq))!), {
      seq: 5,
      kind: "Stop",
      turnId: runId,
      author: "alice",
      body: { reason: "user", text: "Stopped" },
    });

    assert.deepEqual((await store.getItems(session.id)).map(stored), [
      { seq: 0, kind: "UserMessage", turnId: runId, author: "alice", text: "hi", body: {} },
      { seq: 1, kind: "SteeringMessage", turnId: runId, author: "bob", text: "also", body: {} },
      { seq: 2, kind: "AgentMessage", turnId: runId, text: "hello", body: {} },
      { seq: 3, kind: "ToolCall", callId: "c1", tool: "execute", body: {} },
      { seq: 4, kind: "Error", errorCode: "turn_failure", text: "x", body: {} },
      { seq: 5, kind: "Stop", turnId: runId, author: "alice", body: { reason: "user", text: "Stopped" } },
    ]);

    const rows = (
      await raw.query(
        `SELECT seq::int, kind, turn_id::text, author, error_code, (extract(epoch FROM created_at) * 1000)::bigint AS ms
           FROM items WHERE session_id = $1 ORDER BY seq`,
        [session.id],
      )
    ).rows;
    assert.deepEqual(
      rows.map((row) => [row.seq, row.kind, row.turn_id, row.author, row.error_code]),
      [
        [0, "UserMessage", runId, "alice", null],
        [1, "SteeringMessage", runId, "bob", null],
        [2, "AgentMessage", runId, null, null],
        [3, "ToolCall", null, null, null],
        [4, "Error", null, null, "turn_failure"],
        [5, "Stop", runId, "alice", null],
      ],
    );
    assert.equal(Number(rows[0].ms), user.createdAt);
    assert.equal((await store.getItems(session.id))[0]!.createdAt, user.createdAt);
    await assert.rejects(
      raw.query(
        "INSERT INTO items(tenant_id, session_id, seq, kind, author, body, created_at) VALUES (qm_bound_tenant(), $1, 9, 'AgentMessage', 'x', '{}', now())",
        [session.id],
      ),
      /items_author_kind/,
    );
  });
});

test("pg items reject a second call with the same call id, leaving the log untouched", { skip }, async () => {
  await withSchema("items_calls", async ({ store }) => {
    const scope = scopeId("personal", "alice");
    const session = await store.getOrCreateByThread("web:calls", "dm", scope);
    const writer = { sessionId: session.id };
    const callId = "cron:1";
    const call: NewItem = { kind: "ToolCall", tool: "deliver", callId, body: { text: "hi" } };
    const result: NewItem = { kind: "ToolResult", tool: "deliver", callId, text: "delivered" };
    await store.appendMany(writer, [call, result]);
    await assert.rejects(store.appendMany(writer, [call, result]), DuplicateCallError);
    const items = await store.getItems(session.id);
    assert.deepEqual(items.map(stored), [
      { seq: 0, kind: "ToolCall", callId, tool: "deliver", body: { text: "hi" } },
      { seq: 1, kind: "ToolResult", callId, tool: "deliver", text: "delivered", body: {} },
    ]);
    const next = await store.append(writer, { kind: "AgentMessage", text: "after" });
    assert.equal(next.seq, 2);
  });
});

test(
  "pg tool output: the inline cap comes from qm_settings and parked text reads back by a gateway call id carrying a large thought signature",
  { skip },
  async () => {
    await withSchema("items_tool_output", async ({ raw, url, store }) => {
      const dir = await mkdtemp(join(tmpdir(), "tool-output-"));
      const pool = createPgPool(url);
      try {
        const scope = scopeId("personal", "alice");
        const session = await store.getOrCreateByThread("web:tool-output", "dm", scope);
        let clock = Date.now();
        const outputs = createPostgresToolOutputStore({
          pool,
          bytesFor: (prefix) => createLocalDurableByteStore(join(dir, prefix)),
          now: () => clock,
        });
        assert.equal(await outputs.inlineTokens(), DEFAULT_INLINE_TOKENS);
        await raw.query(
          "INSERT INTO qm_settings(key, value) VALUES ('tool_result_inline_tokens', '0') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        );
        assert.equal(await outputs.inlineTokens(), DEFAULT_INLINE_TOKENS, "cached for a short while");
        clock += 60_000;
        assert.equal(await outputs.inlineTokens(), 0);

        const full = "ünï line\n".repeat(10_000);
        const blob = await outputs.save(full);
        const callId = `call_${randomUUID()}__thought__${randomBytes(4_500).toString("base64")}`;
        const writer = { sessionId: session.id };
        const call: NewItem = { kind: "ToolCall", tool: "execute", callId };
        await store.append(writer, call);
        await store.append(writer, {
          kind: "ToolResult",
          tool: "execute",
          callId,
          text: "head…tail",
          blobSha: blob,
          body: { output: { chars: full.length, shownChars: 8 } },
        });
        await assert.rejects(store.append(writer, call), DuplicateCallError);
        await store.append(writer, {
          kind: "ToolResult",
          tool: "execute",
          callId: "toolu_short",
          text: "head…tail",
          blobSha: blob,
          body: { output: {} },
        });
        assert.deepEqual((await store.getItems(session.id)).map(stored), [
          { seq: 0, kind: "ToolCall", callId, tool: "execute", body: {} },
          {
            seq: 1,
            kind: "ToolResult",
            callId,
            tool: "execute",
            text: "head…tail",
            blobSha: blob,
            body: { output: { chars: full.length, shownChars: 8 } },
          },
          {
            seq: 2,
            kind: "ToolResult",
            callId: "toolu_short",
            tool: "execute",
            text: "head…tail",
            blobSha: blob,
            body: { output: {} },
          },
        ]);
        const markerPath = /tool-output\/\S+/.exec(cutToolOutput(full, 1, callId)!.text)![0];
        assert.deepEqual(await outputs.read(session.id, parkedOutputKey(markerPath)!), { text: full });
        assert.deepEqual(await outputs.read(session.id, parkedOutputKey("tool-output/toolu_short")!), { text: full });
        assert.equal(await outputs.read(session.id, parkedOutputKey("tool-output/missing")!), null);
        assert.equal(await outputs.read("other-session", parkedOutputKey(markerPath)!), null);
        const child = await store.getOrCreateByThread("agent:main:subagent:tool-output", "dm", scope);
        const grandchild = await store.getOrCreateByThread("agent:main:subagent:tool-output-2", "dm", scope);
        await store.setParentSession(child.id, session.id);
        await store.setParentSession(grandchild.id, child.id);
        assert.deepEqual(await outputs.read(grandchild.id, parkedOutputKey(markerPath)!), { text: full });
        await store.append({ sessionId: child.id }, { kind: "ToolCall", tool: "execute", callId: "toolu_child" });
        await store.append(
          { sessionId: child.id },
          { kind: "ToolResult", tool: "execute", callId: "toolu_child", text: "cut", blobSha: blob, body: {} },
        );
        assert.equal(await outputs.read(session.id, parkedOutputKey("tool-output/toolu_child")!), null);
        const row = (
          await raw.query(
            "SELECT size, storage_key, (extract(epoch FROM expires_at - created_at) / 86400)::int AS days FROM blobs",
          )
        ).rows[0];
        assert.deepEqual([Number(row.size), row.days], [Buffer.byteLength(full), 30]);
        assert.match(row.storage_key, /^tool-output\/[0-9a-f-]{36}\/files\/[0-9a-f]{64}$/);
        await raw.query(
          "SET session_replication_role = replica; UPDATE items SET created_at = now() - interval '31 days' WHERE call_id = 'toolu_short'; SET session_replication_role = origin",
        );
        assert.deepEqual(await outputs.read(session.id, parkedOutputKey("tool-output/toolu_short")!), {
          expired: true,
        });
        assert.deepEqual(await outputs.read(session.id, parkedOutputKey(markerPath)!), { text: full });
      } finally {
        await pool.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

test("pg items hide a Slack reply receipt once the real message arrives", { skip }, async () => {
  await withSchema("items_receipts", async ({ store }) => {
    const scope = scopeId("personal", "alice");
    const session = await store.getOrCreateByThread("slack:T1:C1:1.0", "dm", scope);
    const writer = { sessionId: session.id };
    const receipt: NewItem = {
      kind: "UserMessage",
      text: "sent from web",
      externalId: "2.0",
      body: { name: "Alice", slackReplyReceipt: true, deliveryKey: "k-1" },
    };
    await store.appendMany({ ...writer, turnId: randomUUID() }, [receipt]);
    assert.equal(await store.appendDelivery({ ...writer, turnId: randomUUID() }, receipt), false);
    const texts = async () =>
      (await store.getItems(session.id, { transcript: true })).map((item) => [
        item.text,
        item.body.slackReplyReceipt === true,
      ]);
    assert.deepEqual(await texts(), [["sent from web", true]]);
    await store.append(writer, { kind: "UserMessage", text: "sent from web", externalId: "2.0" });
    assert.deepEqual(await texts(), [["sent from web", false]]);
    assert.equal(await store.countItemsBefore(session.id, 10), 1);
    assert.equal((await store.getItems(session.id)).length, 2);
  });
});

test("message-only transcript reads filter before pagination and retain visibility", { skip }, async () => {
  await withSchema("message_pages", async ({ store }) => {
    const scope = scopeId("personal", "alice");
    const session = await store.getOrCreateByThread("web:message-pages", "dm", scope);
    await store.addParticipant(session.id, "alice");
    const writer = { sessionId: session.id };
    await store.append(writer, { kind: "UserMessage", text: "question" });
    const answer = await store.append(writer, { kind: "AgentMessage", text: "answer" });
    await store.append(writer, { kind: "ToolResult", callId: "read", tool: "read", text: "irrelevant tool output" });
    assert.deepEqual(
      (await store.getItems(session.id, { messagesOnly: true, limit: 1 })).map((e) => e.seq),
      [answer.seq],
    );
    assert.deepEqual(
      (await store.visibleItems(session.id, ["alice"], { messagesOnly: true, limit: 1 })).map((e) => e.seq),
      [answer.seq],
    );
    assert.deepEqual(await store.visibleItems(session.id, ["outsider"], { messagesOnly: true, limit: 1 }), []);
  });
});

test("latest visible prompt excludes hidden continuations and automatic wakes", { skip }, async () => {
  await withSchema("items_prompt", async ({ url }) => {
    let at = 1000;
    const store = createPostgresSessionStore(url, { now: () => ++at });
    const session = await store.getOrCreateByThread("web:prompt", "dm", scopeId("personal", "alice"));
    await store.addParticipant(session.id, "alice");
    const writer = { sessionId: session.id };
    const human = await store.append(writer, { kind: "UserMessage", text: "Start", body: { speakerId: "alice" } });
    await store.append(writer, { kind: "UserMessage", text: "Continue", hidden: true, body: { speakerId: "alice" } });
    await store.append(writer, { kind: "UserMessage", text: "Automatic wake", author: "alice" });
    await store.append(writer, {
      kind: "UserMessage",
      text: "Overheard",
      body: { overheard: true, speakerId: "alice" },
    });
    assert.equal(await store.latestVisiblePromptAt(session.id, "alice"), human.createdAt);
    assert.equal(await store.latestVisiblePromptAt(session.id, "outsider"), undefined);
    const steering = await store.append(writer, { kind: "SteeringMessage", text: "Next", author: "alice" });
    assert.equal(await store.latestVisiblePromptAt(session.id, "alice"), steering.createdAt);
    const receipt = await store.append(writer, {
      kind: "UserMessage",
      text: "Slack reply",
      body: { slackReplyReceipt: true },
    });
    assert.equal(await store.latestVisiblePromptAt(session.id, "alice"), receipt.createdAt);
  });
});

test(
  "migration 0040 clears untracked deltas, backfills compactions, and does not block concurrent appends",
  { skip },
  async () => {
    await withSchema("mig_0040", async ({ raw, store }) => {
      const session = await store.getOrCreateByThread("ch:mig0040", "channel", scopeId("channel", "C1"));
      const other = await store.getOrCreateByThread("ch:mig0040-other", "channel", scopeId("channel", "C1"));
      const writer = { sessionId: session.id };
      const pre = await store.append(writer, {
        kind: "UserMessage",
        author: "U_PRE",
        text: "pre",
        body: {
          name: "Pre Speaker",
          environmentLabels: {
            speakers: [{ id: "U_JOIN", name: "Joined Speaker" }],
            credentials: [{ id: "c_pre", ownerId: "U_PRE", label: "svc_pre" }],
          },
          screenedLabels: { speakers: [{ id: "U_PRE", name: "Pre Speaker" }], credentials: [] },
          environment: 'Added to "Credentials › Alice":\n- `env:1` — old',
        },
      });
      const compaction = await store.append(writer, {
        kind: "ContextCompaction",
        throughSeq: pre.seq,
        text: "summary",
      });
      const delta = await store.append(writer, {
        kind: "UserMessage",
        text: "delta",
        body: {
          environment: 'Added to "Credentials › Alice":\n- `env:2` — leak',
          memoryRecall: { facts: ["f1"] },
          conversationHeader: "hdr",
          appSource: { rev: 1 },
        },
      });
      const leftDelta = await store.append(writer, {
        kind: "UserMessage",
        text: "left",
        body: { environment: 'Left: Departed Person.\nRemoved all of "Credentials › Leak".' },
      });
      const ordinary = await store.append(writer, {
        kind: "UserMessage",
        text: "ok",
        body: {
          environment: "Local time: 2026-12-09",
          screenedLabels: { speakers: [{ id: "U_NEW", name: "Kept Speaker" }], credentials: [] },
        },
      });
      const tenantId = (await raw.query<{ id: string }>("SELECT id FROM tenants LIMIT 1")).rows[0]!.id;
      await raw.query("INSERT INTO prompt_snapshots (tenant_id, id, json) VALUES ($1, $2, '{}'::jsonb)", [
        tenantId,
        session.id,
      ]);
      const sql = await readFile(
        new globalThis.URL("../db/migrations/0040-clear-untracked-environment-deltas.sql", import.meta.url),
        "utf8",
      );
      const guardEnd = sql.indexOf("END $$;") + "END $$;".length;
      const autocommit = await raw.connect();
      try {
        await autocommit.query("SET LOCAL qm.migration_0040 = 'on'");
        await assert.rejects(
          autocommit.query(sql.slice(sql.indexOf("DO $$"), guardEnd)),
          /migration 0040 must run inside a transaction/,
        );
      } finally {
        autocommit.release();
      }
      const concurrent = await raw.connect();
      const client = await raw.connect();
      try {
        await concurrent.query("BEGIN");
        await concurrent.query(
          "INSERT INTO items (tenant_id, session_id, seq, created_at, kind, text, body) VALUES ($1, $2, 1, NOW(), 'UserMessage', 'live', '{}'::jsonb)",
          [tenantId, other.id],
        );
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("COMMIT");
        await concurrent.query("COMMIT");
      } finally {
        concurrent.release();
        client.release();
      }
      const items = await store.getItems(session.id);
      const compacted = items.find((i) => i.seq === compaction.seq);
      assert.deepEqual(compacted?.body.environmentLabels, {
        speakers: [
          { id: "U_JOIN", name: "Joined Speaker" },
          { id: "U_PRE", name: "Pre Speaker" },
        ],
        credentials: [{ id: "c_pre", ownerId: "U_PRE", label: "svc_pre" }],
      });
      assert.equal(compacted?.body.screenedLabels, undefined);
      assert.equal(compacted?.body.lastUserAt, pre.createdAt);
      assert.ok(typeof items.find((i) => i.seq === pre.seq)?.body.environment === "string");
      assert.equal(items.find((i) => i.seq === delta.seq)?.body.environment, undefined);
      assert.equal(items.find((i) => i.seq === delta.seq)?.body.memoryRecall, undefined);
      assert.equal(items.find((i) => i.seq === delta.seq)?.body.conversationHeader, undefined);
      assert.equal(items.find((i) => i.seq === delta.seq)?.body.appSource, undefined);
      assert.equal(items.find((i) => i.seq === leftDelta.seq)?.body.environment, undefined);
      assert.ok(typeof items.find((i) => i.seq === ordinary.seq)?.body.environment === "string");
      const state = await store.screeningState(testTenant, session.id, true);
      assert.deepEqual(state.screened, { speakers: [{ id: "U_NEW", name: "Kept Speaker" }], credentials: [] });
      assert.equal((await raw.query("SELECT 1 FROM prompt_snapshots WHERE id = $1", [session.id])).rowCount, 0);
      await assert.rejects(
        raw.query("UPDATE items SET text = 'x' WHERE session_id = $1 AND seq = $2", [session.id, ordinary.seq]),
        /UPDATE on items is forbidden/,
      );
    });
  },
);
