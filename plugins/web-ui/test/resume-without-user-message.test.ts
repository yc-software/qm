import { item } from "./item-fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-web-ui";
import { continuableMessages, itemsToMessages, resumeAnchor, runIsTerminal } from "../src/core-bridge.ts";

const assistant = (text: string): AgentMessage =>
  ({ role: "assistant", content: [{ type: "text", text }] }) as unknown as AgentMessage;
const user = (text: string): AgentMessage => ({ role: "user", content: text }) as unknown as AgentMessage;

test("approval continuation preserves the paused work without seeding its text into the new reply", () => {
  const history = itemsToMessages([
    item("UserMessage", { seq: 0, createdAt: 10, text: "show help" }),
    item("AgentMessage", {
      seq: 1,
      createdAt: 11,
      variant: "narration",
      text: "Checking help",
      body: { phase: "commentary" },
    }),
    item("ToolCall", { seq: 2, createdAt: 12, body: { command: "help" } }),
    item("ToolResult", { seq: 3, createdAt: 13, body: { blocked: "needs_approval" } }),
  ]);
  const resumed = continuableMessages(history);
  assert.deepEqual(resumed.messages.slice(0, history.length), history);
  assert.deepEqual(resumed.popped, []);
  assert.deepEqual(resumed.messages.at(-1), resumeAnchor());
  const continuing = continuableMessages([...history, assistant("New continuation")]);
  assert.deepEqual(continuing.messages, resumed.messages);
  assert.deepEqual(continuing.popped, [assistant("New continuation")]);
});

test("a pending run restores its input without consuming the previous reply", () => {
  const earlier = [user("repeat"), assistant("Earlier answer")];
  const restored = continuableMessages(earlier, {
    runId: "pending",
    seq: null,
    text: "repeat",
    spoken: true,
    createdAt: 20,
    attachments: [{ name: "notes.txt", mimetype: "text/plain", sizeBytes: 50 }],
  });
  assert.deepEqual(restored.messages.slice(0, 2), earlier);
  assert.deepEqual(restored.popped, []);
  assert.deepEqual(restored.messages[2], {
    role: "user",
    runId: "pending",
    content: "repeat",
    timestamp: 20,
    spoken: true,
    attachments: [{ id: "pending:0", type: "document", fileName: "notes.txt", mimeType: "text/plain", size: 50 }],
  });
});

test("a recorded input wins over an older pending snapshot without text-based deduplication", () => {
  const messages = itemsToMessages([
    item("UserMessage", { seq: 0, createdAt: 20, text: "original", turnId: "run" }),
    item("AgentMessage", {
      seq: 1,
      createdAt: 21,
      variant: "narration",
      text: "Working",
      body: { phase: "commentary" },
    }),
    item("SteeringMessage", { seq: 2, createdAt: 22, text: "steer", turnId: "run" }),
  ]);
  const resumed = continuableMessages(messages, { runId: "run", seq: null, text: "stale", createdAt: 19 });
  assert.equal(resumed.messages.length, 2);
  assert.equal(resumed.popped.length, 1);
  assert.equal((resumed.messages[0] as { content: unknown }).content, "original");
});

test("legacy run boundaries at sequence zero also identify the recorded input", () => {
  const messages = itemsToMessages([item("UserMessage", { seq: 0, createdAt: 20, text: "recorded" })]);
  const resumed = continuableMessages(messages, { runId: "legacy", seq: 0, text: "request", createdAt: 19 });
  assert.deepEqual(resumed.messages, messages);
});

test("a window holding nothing the person said still yields a continuable conversation", () => {
  const { messages, popped } = continuableMessages([assistant("tool churn"), assistant("more churn")]);
  assert.equal(messages.length, 1);
  assert.equal((messages[0] as { role?: string }).role, "user");
  assert.equal((messages[0] as { resumeAnchor?: boolean }).resumeAnchor, true);
  assert.equal(popped.length, 2, "the assistant text is handed back for the live stream to re-seed");
});

test("a window that does hold the person's message is left alone", () => {
  const { messages, popped } = continuableMessages([user("do the thing"), assistant("on it")]);
  assert.deepEqual(
    messages.map((m) => (m as { role?: string }).role),
    ["user"],
  );
  assert.equal((messages[0] as { resumeAnchor?: boolean }).resumeAnchor, undefined);
  assert.equal(popped.length, 1);
});

test("an empty window anchors rather than refusing", () => {
  assert.equal(continuableMessages([]).messages.length, 1);
});

test("the anchor is never drawn", () => {
  assert.equal((resumeAnchor() as { content?: unknown }).content, "");
});

test("a run whose reply already landed is not something to attach to", () => {
  assert.equal(runIsTerminal({ status: "running", result: null, replyComplete: true }), true);
  assert.equal(runIsTerminal({ status: "done", result: null }), true);
  assert.equal(runIsTerminal({ status: "running", result: null }), false);
});

test("attaching after a stopped turn keeps the stopped message out of the live reply", () => {
  const history = itemsToMessages([
    item("UserMessage", { seq: 0, createdAt: 10, text: "check" }),
    item("AgentMessage", { seq: 1, createdAt: 11, text: "Partial answer", body: { stopped: true } }),
    item("Stop", { seq: 2, createdAt: 12, body: { reason: "by user" } }),
  ]);
  const resumed = continuableMessages(history);
  assert.deepEqual(resumed.popped, []);
  assert.deepEqual(resumed.messages, [...history, resumeAnchor()]);
});
