import { countTokens } from "../src/util/tokens.ts";
import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { sideChatContext } from "../src/core/side-chat-context.ts";
import { buildApp } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { testConfig } from "./support/test-config.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { personalScope, scopeId } from "../src/types.ts";

function discussions(text: string) {
  const json = text.split("```untrusted-data\n")[1]?.split("\n```")[0];
  return json ? JSON.parse(json) : [];
}

test("side-chat context excludes copied history, tools, footers, private memory, and promoted sessions", async () => {
  const store = createPostgresSessionStore(testDatabaseUrl());
  const parent = await store.getOrCreateByThread("parent", "dm", personalScope("alice"));
  await store.addParticipant(parent.id, "alice");
  await store.addParticipant(parent.id, "bob");
  const parentWriter = { sessionId: parent.id };
  await store.append(parentWriter, { kind: "UserMessage", text: "selected passage" });
  const child = await store.getOrCreateByThread("child", "dm", parent.scopeId);
  await store.addParticipant(child.id, "alice");
  const writer = { sessionId: child.id };
  await store.append(writer, { kind: "UserMessage", text: "copied parent message" });
  await store.updateForkProvenance(child.id, {
    forkedFrom: { sessionId: parent.id },
    forkBoundarySeq: 0,
    sideChat: { entrySeq: 0, quote: "selected passage", occurrence: 0, expanded: false },
  });
  await store.append(writer, {
    kind: "UserMessage",
    text: "private earlier question",
    body: { speakerId: "alice", environment: "do not copy footer", memoryRecall: "private memory" },
  });
  await store.addParticipant(child.id, "bob");
  await store.append(writer, {
    kind: "UserMessage",
    text: "shared question",
    body: { speakerId: "bob", environment: "do not copy footer" },
  });
  await store.append(writer, { kind: "AgentMessage", text: "shared answer" });
  await store.append(writer, { kind: "ToolResult", callId: "side-context-tool", tool: "read", text: "tool secret" });
  await store.addShownSources(child.id, { sources: [scopeId("channel", "C-SIDE")] });
  const text = await sideChatContext(store, parent, ["alice", "bob"], 10000);
  assert.ok((await store.shownSources(parent.id)).includes(scopeId("channel", "C-SIDE")));
  const [discussion] = discussions(text);
  assert.equal(discussion.passage, "selected passage");
  assert.deepEqual(
    discussion.messages.map((message: { text: string }) => message.text),
    ["private earlier question", "shared question", "shared answer"],
  );
  assert.equal(discussion.messages[1].user, "bob");
  assert.equal(typeof discussion.messages[1].timestamp, "number");
  assert.equal(text.includes("do not copy footer"), false);
  assert.equal(text.includes("private memory"), false);
  assert.equal(await sideChatContext(store, parent, ["outsider"], 10000), "");
  await store.removeParticipant(child.id, "bob");
  assert.equal(await sideChatContext(store, parent, ["alice", "bob"], 10000), "");
  await store.expandSideChat(child.id);
  assert.equal(await sideChatContext(store, parent, ["alice"], 10000), "");
});

test("parent reads persisted side-chat exchanges on its next turn without a synthetic parent turn", async () => {
  const inputs: AgentTurnInput[] = [];
  const mock = createMockAgent();
  const { app } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "qm-side-context-")) }), {
    agent: {
      ...mock,
      runTurn: async (input) => {
        inputs.push(input);
        return mock.runTurn(input);
      },
    },
  });
  const turn = (threadRef: string, text: string) =>
    app.turn({
      surface: "test",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef },
      text,
    });
  const first = await turn("web:U1:context-parent", "Explain queues");
  const child = await app.forkSession(first.sessionId!, "U1", {
    sideChat: { entrySeq: 0, quote: "queues", occurrence: 0 },
  });
  assert.ok(child);
  await turn(child.session.threadRef, "The retry decision is five attempts");
  assert.equal(inputs.length, 2);
  const messaging = inputs[1]!.tools.sessionSyscalls;
  assert.ok(messaging);
  const sent = await messaging.write({ target: first.sessionId!, text: "Side discussion update", wake: false });
  assert.equal(sent.ok, true);
  const delegated = await messaging.open({ task: "Investigate the retry policy" });
  assert.equal(delegated.ok, false);
  await turn("web:U1:context-parent", "Continue with the agreed retry decision");
  assert.equal(inputs.length, 3);
  assert.equal(inputs[2]!.systemPrompt, inputs[0]!.systemPrompt);
  const [discussion] = discussions(inputs[2]!.environment ?? "");
  assert.equal(discussion.sessionId, child.session.id);
  assert.ok(
    discussion.messages.some((message: { text: string }) => message.text === "The retry decision is five attempts"),
  );
  assert.equal(
    discussion.messages.some((message: { text: string }) => message.text === "Explain queues"),
    false,
  );
  assert.ok(discussion.messages.every((message: object) => !Object.hasOwn(message, "environment")));
  await app.expandSideChat("U1", child.session.id);
  await turn(child.session.threadRef, "Now this is a normal session");
  await turn("web:U1:context-parent", "Any remaining side discussions?");
  assert.deepEqual(discussions(inputs.at(-1)!.environment ?? ""), []);
});

test("side-chat context pages messages and reports exchanges omitted by the model budget", async () => {
  const store = createPostgresSessionStore(testDatabaseUrl());
  const parent = await store.getOrCreateByThread("budget-parent", "dm", personalScope("alice"));
  await store.addParticipant(parent.id, "alice");
  const parentWriter = { sessionId: parent.id };
  await store.append(parentWriter, { kind: "UserMessage", text: "queue" });
  for (let childIndex = 0; childIndex < 2; childIndex++) {
    const child = await store.getOrCreateByThread(`budget-child-${childIndex}`, "dm", parent.scopeId);
    await store.addParticipant(child.id, "alice");
    await store.updateForkProvenance(child.id, {
      forkedFrom: { sessionId: parent.id },
      forkBoundarySeq: 0,
      sideChat: { entrySeq: 0, quote: "queue", occurrence: 0, expanded: false },
    });
    const writer = { sessionId: child.id };
    await store.append(writer, { kind: "UserMessage", text: "copied" });
    for (let index = 0; index < 130; index++) {
      await store.append(writer, { kind: "UserMessage", text: `message ${childIndex}/${index}` });
    }
    await store.append(writer, {
      kind: "ToolResult",
      callId: "big-tool",
      tool: "read",
      text: "tool data ".repeat(10000),
    });
  }
  const full = await sideChatContext(store, parent, ["alice"], 20000);
  assert.equal(discussions(full).flatMap((d: { messages: unknown[] }) => d.messages).length, 260);
  const bounded = await sideChatContext(store, parent, ["alice"], 600);
  assert.ok(countTokens(bounded) <= 600);
  assert.match(bounded, /omitted/);
  assert.ok(discussions(bounded).flatMap((d: { messages: unknown[] }) => d.messages).length < 260);
  const latest = (await store.sideChatsOf(parent.id)).sort(
    (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
  )[0]!;
  const writer = { sessionId: latest.id };
  await store.append(writer, { kind: "AgentMessage", text: "oversized answer ".repeat(10000) });
  const oversized = await sideChatContext(store, parent, ["alice"], 600);
  assert.ok(countTokens(oversized) <= 600);
  assert.match(oversized, /omitted/);
  assert.deepEqual(discussions(oversized), []);
});
