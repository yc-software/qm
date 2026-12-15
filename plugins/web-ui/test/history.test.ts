import type { Item } from "../src/items.ts";
import { item, MODEL, kinds } from "./item-fixture.ts";
import { activityItems, activitySeq } from "../src/items.ts";
import { buildTimeline, messageWorkTimeline } from "../src/timeline.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  attachPendingApprovals,
  appendConsumedSteers,
  forkCutSeq,
  continuableMessages,
  messagesWithStreaming,
  itemsToMessages,
  messageText,
  type AssistantWork,
  type PendingApproval,
} from "../src/core-bridge.ts";

test("approval decisions remain visible history events instead of unresolved tool rows", () => {
  const messages = itemsToMessages([
    item("UserMessage", { seq: 1, createdAt: 1, text: "show help" }),
    item("ToolResult", { seq: 2, createdAt: 2, tool: "execute", body: { blocked: "needs_approval" } }),
    item("AgentMessage", { seq: 3, createdAt: 3, text: "" }),
    item("ElicitationResponse", {
      seq: 4,
      createdAt: 4,
      elicitId: "req",
      approved: false,
      body: { command: "rm -r --help" },
    }),
    item("ElicitationResponse", {
      seq: 5,
      createdAt: 5,
      elicitId: "req",
      approved: true,
      body: { command: "rm -r --help", scope: "once" },
    }),
  ]);
  assert.deepEqual(messages.slice(-2), [
    {
      role: "approval-decision",
      command: "rm -r --help",
      approved: false,
      requestId: "req",
      timestamp: 4,
      entrySeq: 4,
    },
    {
      role: "approval-decision",
      command: "rm -r --help",
      approved: true,
      requestId: "req",
      scope: "once",
      timestamp: 5,
      entrySeq: 5,
    },
  ]);
});

test("steering keeps the active turn together through hydration and tool completion", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 1, seq: 1, text: "start" }),
    item("AgentMessage", {
      createdAt: 2,
      seq: 2,
      variant: "narration",
      text: "Working",
      body: { phase: "commentary" },
    }),
    item("ToolCall", { createdAt: 3, seq: 3, tool: "execute", callId: "one", body: { command: "sleep 40" } }),
    item("SteeringMessage", { createdAt: 4, seq: 4, text: "change direction" }),
    item("SteeringMessage", { createdAt: 5, seq: 5, text: "finish briefly" }),
  ];
  const active = itemsToMessages(items);
  assert.deepEqual(
    active.map((message) => message.role),
    ["user", "user", "user", "assistant"],
  );
  const resumed = continuableMessages(active);
  assert.deepEqual(
    resumed.messages.map((message) => message.role),
    ["user", "user", "user"],
  );
  assert.equal(resumed.popped.length, 1);
  assert.deepEqual((resumed.popped[0] as AssistantWork).work?.activity.map(activitySeq), [2, 3, 4, 5]);
  const finished = itemsToMessages([
    ...items,
    item("ToolResult", { createdAt: 6, seq: 6, tool: "execute", callId: "one", body: { code: 0 } }),
    item("AgentMessage", { createdAt: 7, seq: 7, text: "Done" }),
  ]);
  assert.deepEqual(
    finished.map((message) => message.role),
    ["user", "user", "user", "assistant"],
  );
  const work = (finished.at(-1) as AssistantWork).work!;
  assert.deepEqual(work.activity.map(activitySeq), [2, 3, 4, 5, 6]);
  assert.deepEqual(
    buildTimeline(work).map((item) => item.kind),
    ["text", "tool", "steer", "steer"],
  );
  const tools = buildTimeline(work).filter((item) => item.kind === "tool");
  assert.equal(tools.length, 1);
  assert.equal(tools[0]!.row.call?.seq, 3);
  assert.equal(tools[0]!.row.result?.seq, 6);
});

test("steering preserves an in-flight post and does not promote its closing narration", () => {
  const messages = itemsToMessages([
    item("UserMessage", { createdAt: 1, seq: 1, text: "start" }),
    item("ToolCall", { createdAt: 2, seq: 2, tool: "web", callId: "one", body: { action: "post", text: "Delivered" } }),
    item("SteeringMessage", { createdAt: 3, seq: 3, text: "finish briefly" }),
    item("ToolResult", { createdAt: 4, seq: 4, tool: "web", callId: "one", body: { action: "post", ok: true } }),
    item("SteeringMessage", { createdAt: 5, seq: 5, text: "no more posts" }),
    item("AgentMessage", { createdAt: 6, seq: 6, variant: "narration", text: "Finished posting" }),
    item("AgentMessage", { createdAt: 7, seq: 7, text: "" }),
  ]);
  const replies = messages.filter((message) => message.role === "assistant") as AssistantWork[];
  assert.equal(replies.length, 2);
  assert.deepEqual(
    replies.map((message) => message.content),
    [[{ type: "text", text: "Delivered" }], [{ type: "text", text: "" }]],
  );
  assert.deepEqual(replies[1]!.work?.activity.map(activitySeq), [5, 6]);
});

test("tool items are folded into the following assistant reply's work block", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "hi" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "execute", body: { command: "ls" } }),
    item("ToolResult", { createdAt: 120, seq: 3, tool: "execute", text: "a\nb", body: { code: 0 } }),
    item("AgentMessage", { createdAt: 130, text: "done" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 2, "user + assistant");
  const work = (msgs[1] as AssistantWork).work;
  assert.ok(work, "the assistant reply carries a work block");
  assert.equal(work?.status, "complete");
  assert.equal(work?.startedAt, 110, "work starts at the first tool step");
  assert.equal(work?.finishedAt, 130, "work ends at the assistant reply");
  assert.deepEqual(kinds(work), ["ToolCall", "ToolResult"]);
});

test("a subagent mail entry carries a structured ref so the transcript can render a chip", () => {
  const envelope = [
    '<wake reason="subagent" name="Poet &quot;one&quot;" sessionId="child-1" kind="final_answer" at="2026-09-03T00:00:00.000Z">',
    '  <why>Your subagent session "Poet one" finished a turn and sent back its result.</why>',
    "  <content>the poem</content>",
    "</wake>",
  ].join("\n");
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: envelope, body: { display: "[subagent Poet one: final answer]" } }),
    item("AgentMessage", { createdAt: 110, text: "here it is" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const mail = (msgs[0] as { subagentMail?: { sessionId: string; title: string; kind: string } }).subagentMail;
  assert.deepEqual(mail, { sessionId: "child-1", title: 'Poet "one"', kind: "final_answer" });
  const plain = itemsToMessages([item("UserMessage", { createdAt: 100, text: "hi" })], MODEL);
  assert.equal((plain[0] as { subagentMail?: unknown }).subagentMail, undefined);
});

test("a hidden proactive-opener user entry never renders, but its assistant greeting does", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "open the conversation", hidden: true }),
    item("AgentMessage", { createdAt: 110, text: "Hi — I'm your AI teammate 👋" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 1, "only the greeting, never the opener seed");
  assert.equal((msgs[0] as { role?: string }).role, "assistant");
});

test("a delivered cron reply renders as an assistant reply", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "remind me later" }),
    item("AgentMessage", { createdAt: 110, text: "will do" }),
    item("AgentMessage", { createdAt: 200, seq: 2, text: "Reminder: standup in 10 minutes", body: { via: "cron" } }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 3, "user + reply + delivered reminder");
  const delivered = msgs[2] as AssistantWork & { role?: string; content?: Array<{ text?: string }> };
  assert.equal(delivered.role, "assistant");
  assert.equal(delivered.content?.[0]?.text, "Reminder: standup in 10 minutes");
  assert.equal(delivered.work, undefined, "a delivery is a reply, not tool activity");
});

test("a migrated reply and delivered-file entry render text and file chips", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "make gifs" }),
    item("AgentMessage", { createdAt: 120, seq: 1, text: "rsi.gif" }),
    item("AgentMessage", {
      createdAt: 121,
      seq: 2,
      variant: "files_delivered",
      body: { files: [{ name: "rsi.gif", mimetype: "image/gif", sizeBytes: 42, artifactId: "art-1" }] },
    }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 2);
  assert.deepEqual((msgs[1] as AssistantWork).deliveredFiles, [
    { name: "rsi.gif", mimetype: "image/gif", sizeBytes: 42, artifactId: "art-1" },
  ]);
});

test("a durable turn_failure entry renders like the live inline error (survives reload)", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "how did it go?" }),
    item("Error", { createdAt: 110, errorCode: "turn_failure", text: "API integrators: you can reduce refusals…" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 2, "user + error");
  const err = msgs[1] as { role?: string; stopReason?: string; errorMessage?: string };
  assert.equal(err.role, "assistant");
  assert.equal(err.stopReason, "error");
  assert.equal(err.errorMessage, "API integrators: you can reduce refusals…");
});

test("a mid-turn withheld-message note renders as a system note, not a turn failure", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "prepare the report" }),
    item("Error", { createdAt: 110, errorCode: "steer_withheld", text: "A message from U2 was withheld." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.deepEqual(msgs[1], {
    role: "system-note",
    note: "notice",
    content: "A message from U2 was withheld.",
    timestamp: 110,
  });
});

test("user items carry the stored speaker identity, name and slack ts onto the rebuilt message", () => {
  const items: Item[] = [
    item("UserMessage", {
      createdAt: 100,
      text: "hi",
      externalId: "100.1",
      body: { name: "Alice Example", speakerId: "person-a" },
    }),
    item("UserMessage", { createdAt: 110, text: "anonymous web message" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const [slack, web] = msgs as Array<{ speaker?: string; speakerId?: string; ts?: string }>;
  assert.equal(slack?.speaker, "Alice Example");
  assert.equal(slack?.speakerId, "person-a");
  assert.equal(slack?.ts, "100.1");
  assert.equal(web?.speaker, undefined);
  assert.equal(web?.speakerId, undefined);
  assert.equal(web?.ts, undefined);
});

test("the agent's own Slack posts replayed as overheard entries never become user messages", () => {
  const reply = "gpt-image-1.5, through the image-edit tool, and yes, it grew him a third arm.";
  const echo = { overheard: true, sourceRole: "agent", name: "Alice Example" };
  const items: Item[] = [
    item("UserMessage", { seq: 1, createdAt: 1, text: "what model was used?", body: { name: "Alice Example" } }),
    item("AgentMessage", { seq: 2, createdAt: 2, text: reply }),
    item("UserMessage", { seq: 3, createdAt: 3, text: reply, externalId: "3.0", body: echo }),
    item("UserMessage", { seq: 4, createdAt: 4, externalId: "4.0", body: { ...echo, files: ["dance.gif"] } }),
    item("UserMessage", {
      seq: 5,
      createdAt: 5,
      text: "nice",
      externalId: "5.0",
      body: { overheard: true, name: "Bob Example" },
    }),
    item("UserMessage", { seq: 6, createdAt: 6, text: "can you expand?", body: { name: "Alice Example" } }),
    item("AgentMessage", { seq: 7, createdAt: 7, text: "Outpainting him downward." }),
  ];
  const messages = itemsToMessages(items, MODEL);
  assert.deepEqual(
    messages.map((m) => [m.role, (m as { speaker?: string }).speaker, (m as { entrySeq?: number }).entrySeq]),
    [
      ["user", "Alice Example", 1],
      ["assistant", undefined, undefined],
      ["user", "Bob Example", 5],
      ["user", "Alice Example", 6],
      ["assistant", undefined, undefined],
    ],
  );
  assert.equal(messages.filter((m) => JSON.stringify(m).includes(reply)).length, 1);
  const live = [...itemsToMessages(items.slice(0, 2), MODEL), { role: "user", content: "nice" } as AgentMessage];
  assert.equal(forkCutSeq(items, live, 2), 5);
});

test("a message_revision marker renders as a system note and badges the original bubble", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "original", externalId: "100.1", body: { name: "Alice Example" } }),
    item("AgentMessage", { createdAt: 110, text: "reply" }),
    item("Retraction", {
      createdAt: 120,
      body: { action: "edited", ts: "100.1", text: "fixed", name: "Alice Example" },
    }),
    item("Retraction", { createdAt: 130, body: { action: "deleted", ts: "100.1", name: "Alice Example" } }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 4, "user + reply + edit note + delete note");
  const original = msgs[0] as { edited?: boolean; deleted?: boolean };
  assert.equal(original.edited, true);
  assert.equal(original.deleted, true);
  const note = msgs[2] as { role?: string; action?: string; content?: string; speaker?: string; timestamp?: number };
  assert.equal(note.role, "system-note");
  assert.equal(note.action, "edited");
  assert.equal(note.content, "fixed");
  assert.equal(note.speaker, "Alice Example");
  assert.equal(note.timestamp, 120);
  assert.equal((msgs[3] as { action?: string }).action, "deleted");
});

test("a revision of the agent's own Slack message is attributed to the agent, not the person", () => {
  const msgs = itemsToMessages(
    [
      item("UserMessage", { seq: 1, createdAt: 1, text: "hi", externalId: "1.0", body: { name: "Alice Example" } }),
      item("AgentMessage", { seq: 2, createdAt: 2, text: "reply" }),
      item("Retraction", {
        seq: 3,
        createdAt: 3,
        body: { action: "edited", ts: "2.0", text: "reply, fixed", sourceRole: "agent" },
      }),
    ],
    MODEL,
  );
  const note = msgs[2] as { role?: string; byAgent?: boolean; speaker?: string; content?: string };
  assert.equal(note.role, "system-note");
  assert.equal(note.byAgent, true);
  assert.equal(note.speaker, undefined);
  assert.equal(note.content, "reply, fixed");
});

test("a voiced reply shows the words that were spoken, in the order they were said", () => {
  const spoken = (seq: number, text: string, runId?: string, before?: string) =>
    item("Retraction", { seq, createdAt: seq, body: { action: "spoken", text, runId, before } });
  const ask = (seq: number, runId: string, text: string) =>
    item("UserMessage", { seq, createdAt: seq, turnId: runId, text });
  const shown = (items: Item[]) =>
    itemsToMessages(items, MODEL).map((message) => {
      const row = message as AssistantWork;
      return [row.role, messageText(row), kinds(row.work).length] as const;
    });
  assert.deepEqual(
    shown([
      spoken(1, "What are we working on?"),
      ask(2, "r1", "What is two plus two"),
      item("ToolCall", { seq: 3, createdAt: 3, turnId: "r1", tool: "execute", callId: "a", body: {} }),
      spoken(4, "On it."),
      item("ToolResult", { seq: 5, createdAt: 5, turnId: "r1", tool: "execute", callId: "a", body: {} }),
      item("AgentMessage", { seq: 6, createdAt: 6, turnId: "r1", text: "2 + 2 = 4, computed with `bc`." }),
      spoken(7, "It's four.", "r1"),
      spoken(8, "Anything else?"),
      ask(9, "r2", "And three plus three"),
      item("AgentMessage", { seq: 10, createdAt: 10, turnId: "r2", text: "3 + 3 = 6." }),
      spoken(11, "Still on the first one.", undefined, "r2"),
      spoken(12, "Six.", "r2"),
      ask(13, "r3", "Typed question"),
      item("AgentMessage", { seq: 14, createdAt: 14, turnId: "r3", text: "Written answer." }),
      spoken(15, "One moment.", undefined, "r3"),
    ]),
    [
      ["assistant", "What are we working on?", 0],
      ["user", "What is two plus two", 0],
      ["assistant", "On it.", 0],
      ["assistant", "It's four.", 2],
      ["assistant", "Anything else?", 0],
      ["user", "And three plus three", 0],
      ["assistant", "Still on the first one.", 0],
      ["assistant", "Six.", 0],
      ["user", "Typed question", 0],
      ["assistant", "One moment.", 0],
      ["assistant", "Written answer.", 0],
    ],
  );
  const dana = { action: "spoken", speakerId: "dana" };
  const heard = itemsToMessages([
    ask(1, "r1", "Question"),
    item("AgentMessage", { seq: 2, createdAt: 2, turnId: "r1", text: "Written." }),
    item("Retraction", { seq: 3, createdAt: 3, body: { ...dana, text: "On it.", before: "r1" } }),
    item("Retraction", { seq: 4, createdAt: 4, body: { ...dana, text: "Said.", runId: "r1" } }),
  ]) as AssistantWork[];
  assert.deepEqual(
    heard.slice(1).map((row) => [messageText(row), row.spokenTo]),
    [
      ["On it.", "dana"],
      ["Said.", "dana"],
    ],
  );
});

test("an agent echo closes a turn that ended without a reply, like any later message does", () => {
  const msgs = itemsToMessages([
    item("UserMessage", { seq: 1, createdAt: 1, text: "start" }),
    item("ToolCall", { seq: 2, createdAt: 2, tool: "execute", callId: "a", body: { command: "ls" } }),
    item("UserMessage", {
      seq: 3,
      createdAt: 3,
      text: "hello",
      externalId: "3.0",
      body: { overheard: true, sourceRole: "agent" },
    }),
    item("UserMessage", { seq: 4, createdAt: 4, text: "wake", hidden: true }),
    item("ToolCall", { seq: 5, createdAt: 5, tool: "execute", callId: "b", body: { command: "pwd" } }),
    item("AgentMessage", { seq: 6, createdAt: 6, text: "done" }),
  ]);
  assert.deepEqual(
    msgs.map((m) => [m.role, (m as AssistantWork).work?.activity.map(activitySeq)]),
    [
      ["user", undefined],
      ["assistant", [2]],
      ["assistant", [5]],
    ],
  );
});

test("a revision marker whose original message is outside the window still renders as a note", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 200, text: "later message", externalId: "200.0" }),
    item("Retraction", { createdAt: 210, body: { action: "deleted", ts: "100.1" } }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 2);
  assert.equal((msgs[0] as { deleted?: boolean }).deleted, undefined, "the wrong bubble is never badged");
  assert.equal((msgs[1] as { role?: string }).role, "system-note");
});

test("other system items (file events, context summaries) still never render", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "hi" }),
    item("ContextCompaction", { createdAt: 106, throughSeq: 1, text: "summary" }),
    item("AgentMessage", { createdAt: 110, text: "hello" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 2, "user + assistant only");
});

test("a turn with no tool items gets no work block (plain markdown, prior behavior)", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 200, text: "again" }),
    item("AgentMessage", { createdAt: 210, text: "plain" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal((msgs[1] as AssistantWork).work, undefined);
});

test("user attachments survive the reload rebuild — image with text keeps a renderable attachment", () => {
  const items: Item[] = [
    item("UserMessage", {
      createdAt: 100,
      seq: 1,
      text: "look at this",
      body: {
        attachments: [
          { name: "shot.png", mimetype: "image/png", sizeBytes: 116526, direction: "in", artifactId: "art-9" },
        ],
      },
    }),
    item("AgentMessage", { createdAt: 110, text: "Looking." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const user = msgs[0] as { role?: string; content?: string; attachments?: Array<Record<string, unknown>> };
  assert.equal(user.role, "user");
  assert.equal(user.content, "look at this", "the text stays the bubble text");
  assert.deepEqual(user.attachments, [
    { id: "art-9", type: "image", fileName: "shot.png", mimeType: "image/png", size: 116526, artifactId: "art-9" },
  ]);
});

test("an attachment-only user entry rebuilds as a real user message with attachments, not a \u{1F4CE} text line", () => {
  const items: Item[] = [
    item("UserMessage", {
      createdAt: 100,
      seq: 1,
      text: "",
      body: {
        attachments: [{ name: "cat.png", mimetype: "image/png", sizeBytes: 5, direction: "in", artifactId: "art-1" }],
      },
    }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 1);
  const user = msgs[0] as { content?: string; attachments?: Array<{ fileName?: string }> };
  assert.equal(user.content, "", "no synthetic emoji line");
  assert.equal(user.attachments?.[0]?.fileName, "cat.png");
});

test("a legacy user entry without artifactId keeps a metadata-only attachment (chip fallback)", () => {
  const items: Item[] = [
    item("UserMessage", {
      createdAt: 100,
      seq: 3,
      text: "old one",
      body: { attachments: [{ name: "doc.pdf", mimetype: "application/pdf", sizeBytes: 9, direction: "in" }] },
    }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const att = (msgs[0] as { attachments?: Array<Record<string, unknown>> }).attachments?.[0];
  assert.ok(att, "attachment survives");
  assert.equal(att!.type, "document");
  assert.equal(att!.artifactId, undefined, "no fabricated artifact link");
});

test("an attach tool result attaches openable files to the turn's assistant message", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "make a report" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "attach", callId: "c1", body: { files: ["report.md"] } }),
    item("ToolResult", {
      createdAt: 111,
      seq: 3,
      tool: "attach",
      callId: "c1",
      body: { ok: true, files: [{ name: "report.md", mimetype: "text/markdown", sizeBytes: 12, artifactId: "art-9" }] },
    }),
    item("AgentMessage", { createdAt: 120, text: "Here it is." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.deepEqual((msgs[1] as AssistantWork).deliveredFiles, [
    { name: "report.md", mimetype: "text/markdown", sizeBytes: 12, artifactId: "art-9" },
  ]);
});

test("re-attaching a path renders one chip, not two", () => {
  const attachResult = (callId: string, artifactId: string, seq: number): Item =>
    item("ToolResult", {
      createdAt: 110 + seq,
      seq,
      tool: "attach",
      callId: callId,
      body: { ok: true, files: [{ name: "report.md", mimetype: "text/markdown", sizeBytes: 12, artifactId }] },
    });
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "make a report" }),
    attachResult("c1", "art-draft", 3),
    attachResult("c2", "art-fixed", 5),
    item("AgentMessage", { createdAt: 120, text: "Here it is." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.deepEqual((msgs[1] as AssistantWork).deliveredFiles, [
    { name: "report.md", mimetype: "text/markdown", sizeBytes: 12, artifactId: "art-fixed" },
  ]);
});

test("a failed attach tool result attaches no files", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "make a report" }),
    item("ToolResult", { createdAt: 111, seq: 3, tool: "attach", callId: "c1", body: { ok: false } }),
    item("AgentMessage", { createdAt: 120, text: "I could not find it." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal((msgs[1] as AssistantWork).deliveredFiles, undefined);
});

test("tool items from a prior turn don't leak into the next turn's assistant reply", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "one" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "read", body: { path: "/x" } }),
    item("UserMessage", { createdAt: 200, text: "two" }),
    item("AgentMessage", { createdAt: 210, text: "answer" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const last = msgs[msgs.length - 1] as AssistantWork;
  assert.equal(last.work, undefined, "the second turn's reply carries none of the first turn's activity");
  assert.ok(msgs.some((m) => kinds((m as AssistantWork).work).includes("ToolCall")));
});

test("a turn paused mid-stream (no closing assistant entry) flushes its activity into a work block", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "do it" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "execute", body: { command: "rm -rf x" } }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal(msgs.length, 2, "user + a synthetic assistant holding the paused activity");
  const work = (msgs[1] as AssistantWork).work;
  assert.ok(work, "trailing tool activity is not dropped");
  assert.deepEqual(kinds(work), ["ToolCall"]);
});

test("attachPendingApprovals hangs approvals on the trailing assistant turn after reload", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "do it" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "execute", body: { command: "deploy" } }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const approvals: PendingApproval[] = [{ requestId: "r1", command: "deploy", reason: "needs ok" }];
  attachPendingApprovals(msgs, approvals, MODEL);
  assert.deepEqual((msgs[msgs.length - 1] as AssistantWork).work?.pendingApprovals, approvals);
});

test("attachPendingApprovals anchors a stale approval to its own turn, not the latest one", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "do it" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "execute", body: { command: "deploy" } }),
    item("UserMessage", { createdAt: 200, text: "actually, nvm — what time is it?" }),
    item("AgentMessage", { createdAt: 210, text: "It's noon." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const before = msgs.length;
  const approvals: PendingApproval[] = [{ requestId: "r1", command: "deploy", reason: "needs ok" }];
  attachPendingApprovals(msgs, approvals, MODEL);
  assert.equal(msgs.length, before, "no synthetic turn is appended");
  const deployTurn = msgs.find((m) => kinds((m as AssistantWork).work).includes("ToolCall")) as AssistantWork;
  assert.deepEqual(deployTurn.work?.pendingApprovals, approvals, "buttons hang on the deploy turn");
  assert.equal((msgs[msgs.length - 1] as AssistantWork).work?.pendingApprovals, undefined, "not on the latest turn");
});

test("attachPendingApprovals attaches to a completed turn that carries the paused command (ok + pendingApprovals)", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, text: "deploy it in the background" }),
    item("ToolCall", { createdAt: 110, seq: 2, tool: "execute", body: { command: "deploy" } }),
    item("AgentMessage", { createdAt: 120, text: "Kicking that off." }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  const approvals: PendingApproval[] = [{ requestId: "r1", command: "deploy", reason: "needs ok" }];
  attachPendingApprovals(msgs, approvals, MODEL);
  assert.deepEqual((msgs[msgs.length - 1] as AssistantWork).work?.pendingApprovals, approvals);
});

test("attachPendingApprovals with no outstanding approvals leaves the transcript untouched", () => {
  const msgs: AgentMessage[] = [{ role: "user", content: "hi", timestamp: 1 } as AgentMessage];
  attachPendingApprovals(msgs, [], MODEL);
  assert.equal(msgs.length, 1);
});

test("attachPendingApprovals appends an assistant turn when the transcript ends on the user", () => {
  const msgs = itemsToMessages([item("UserMessage", { createdAt: 100, text: "approve please" })], MODEL);
  const approvals: PendingApproval[] = [{ requestId: "r1", command: "deploy" }];
  attachPendingApprovals(msgs, approvals, MODEL);
  const last = msgs[msgs.length - 1] as AssistantWork;
  assert.equal(last.role, "assistant");
  assert.deepEqual(last.work?.pendingApprovals, approvals);
});

test("thinking items are interleaved into the work block by seq (reload path)", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, seq: 1, text: "do it" }),
    item("Reasoning", { createdAt: 110, seq: 2, text: "let me look" }),
    item("ToolCall", { createdAt: 120, seq: 3, tool: "execute", body: { command: "ls" } }),
    item("ToolResult", { createdAt: 130, seq: 4, tool: "execute", body: { code: 0 } }),
    item("Reasoning", { createdAt: 135, seq: 5, text: "", body: { redacted: true } }),
    item("AgentMessage", { createdAt: 140, seq: 6, text: "done" }),
  ];
  const work = (itemsToMessages(items, MODEL)[1] as AssistantWork).work;
  assert.deepEqual(
    kinds(work),
    ["Reasoning", "ToolCall", "ToolResult"],
    "renderable thinking is kept in seq order; the redacted (empty) thinking is dropped",
  );
});

test("interstitial text items fold into the work timeline; the final reply stays separate", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, seq: 1, text: "go" }),
    item("AgentMessage", { createdAt: 110, seq: 2, variant: "narration", text: "Looking now." }),
    item("ToolCall", { createdAt: 120, seq: 3, tool: "execute", body: { command: "ls" } }),
    item("ToolResult", { createdAt: 130, seq: 4, tool: "execute", body: { code: 0 } }),
    item("AgentMessage", { createdAt: 140, seq: 5, text: "All set." }),
  ];
  const msg = itemsToMessages(items, MODEL)[1] as AssistantWork;
  assert.deepEqual(
    kinds(msg.work),
    ["AgentMessage:narration", "ToolCall", "ToolResult"],
    "narration is woven into the work block in seq order",
  );
  assert.equal(
    (msg.content[0] as { text: string }).text,
    "All set.",
    "the final reply is the assistant entry, not a text segment",
  );
});

test("a turn ending on a tool-call step doesn't duplicate its narration (reply == last text)", () => {
  const items: Item[] = [
    item("UserMessage", { createdAt: 100, seq: 1, text: "delete it" }),
    item("AgentMessage", { createdAt: 110, seq: 2, variant: "narration", text: "Deleting now." }),
    item("ToolCall", { createdAt: 120, seq: 3, tool: "execute", body: { command: "rm -rf x" } }),
    item("ToolResult", { createdAt: 130, seq: 4, tool: "execute", body: { blocked: "needs_approval" } }),
    item("AgentMessage", { createdAt: 140, seq: 5, text: "Deleting now." }),
  ];
  const msg = itemsToMessages(items, MODEL)[1] as AssistantWork;
  assert.deepEqual(
    kinds(msg.work),
    ["ToolCall", "ToolResult"],
    "the duplicated narration segment is dropped from the work block",
  );
  assert.equal((msg.content[0] as { text: string }).text, "Deleting now.", "it shows once, as the reply");
});

test("a wake-wrapped user entry renders its display text, never the raw envelope", () => {
  const items: Item[] = [
    item("UserMessage", {
      createdAt: 100,
      seq: 0,
      text: '<wake reason="addressed" surface="web"><addressed-messages>…</addressed-messages></wake>',
      body: { display: "Do you have any policies around sensitive data?", name: "carol" },
    }),
    item("AgentMessage", { createdAt: 130, seq: 1, text: "done" }),
  ];
  const msgs = itemsToMessages(items, MODEL);
  assert.equal((msgs[0] as { content?: string }).content, "Do you have any policies around sensitive data?");
  assert.ok(!JSON.stringify(msgs).includes("<wake"), "the envelope never reaches the transcript");
});

test("live approval decisions are outside tool folds and reconcile by request identity", () => {
  const entry = item("ElicitationResponse", {
    seq: 8,
    createdAt: 100,
    elicitId: "approval-1",
    approved: true,
    body: { command: "help", scope: "once" },
  });
  const streaming = {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    work: { status: "working", activity: [{ item: entry }] },
  } as unknown as AgentMessage;
  const live = messagesWithStreaming([], streaming);
  assert.equal(live.length, 2);
  assert.equal((live[0] as { role: string }).role, "approval-decision");
  assert.equal(live[1], streaming);
  assert.deepEqual(messagesWithStreaming([streaming]), live);
  assert.deepEqual(buildTimeline((streaming as AssistantWork).work!), []);
  const history = itemsToMessages([entry]);
  assert.deepEqual(messagesWithStreaming(history, streaming), [...history, streaming]);
  const repeated = {
    ...streaming,
    work: { status: "working", activity: [{ item: { ...entry, seq: 9, createdAt: 200 } }] },
  } as unknown as AgentMessage;
  assert.equal(messagesWithStreaming(history, repeated).length, 3);
  const denied = { ...entry, elicitId: "approval-2", approved: false };
  const denialStream = {
    ...streaming,
    work: { status: "complete", activity: [{ item: denied }] },
  } as unknown as AgentMessage;
  assert.equal(messagesWithStreaming(history, denialStream).length, 3);
});

test("a recorded decision clears stale approval labels without consuming a later request", () => {
  const pending = { requestId: "same-command", command: "help" };
  const blocked = (createdAt: number) =>
    ({
      role: "assistant",
      content: [{ type: "text", text: "" }],
      timestamp: createdAt,
      work: {
        status: "complete",
        pendingApprovals: [pending],
        activity: [{ item: item("ToolResult", { seq: 1, createdAt, body: { blocked: "needs_approval" } }) }],
      },
    }) as unknown as AgentMessage;
  const decision = item("ElicitationResponse", {
    seq: 2,
    createdAt: 200,
    elicitId: pending.requestId,
    approved: false,
    body: { command: pending.command },
  });
  const old = blocked(100);
  const fresh = blocked(300);
  const streaming = {
    role: "assistant",
    content: [],
    work: { status: "working", activity: [{ item: decision }] },
  } as unknown as AgentMessage;
  const visible = messagesWithStreaming([old, fresh], streaming);
  assert.deepEqual((visible[0] as AssistantWork).work?.pendingApprovals, []);
  assert.equal(visible[1], fresh);
  assert.deepEqual((old as AssistantWork).work?.pendingApprovals, [pending]);
  const history = messagesWithStreaming([old, ...itemsToMessages([decision]), fresh]);
  assert.deepEqual((history[0] as AssistantWork).work?.pendingApprovals, []);
  assert.equal(history.at(-1), fresh);
});

test("finish_silently retains explicit posts and audit without a phantom closing reply", () => {
  const items: Item[] = [
    item("UserMessage", { seq: 1, createdAt: 100, text: "post the answer" }),
    item("ToolCall", {
      seq: 2,
      createdAt: 110,
      tool: "slack",
      callId: "post1",
      body: { action: "post", text: "The answer." },
    }),
    item("ToolResult", { seq: 3, createdAt: 120, tool: "slack", callId: "post1", body: { action: "post", ok: true } }),
    item("AgentMessage", { seq: 4, createdAt: 130, variant: "narration", text: "Nothing to add." }),
    item("ToolCall", { seq: 5, createdAt: 140, tool: "finish_silently", body: { reason: "already posted" } }),
    item("ToolResult", { seq: 6, createdAt: 150, tool: "finish_silently", body: { silent: true } }),
    item("AgentMessage", { seq: 7, createdAt: 160, text: "" }),
  ];
  const replies = itemsToMessages(items, MODEL).filter((m) => m.role === "assistant") as AssistantWork[];
  assert.deepEqual(replies.map((m) => (m.content[0] as { text: string }).text).filter(Boolean), ["The answer."]);
  assert.ok(replies.some((m) => activityItems(m.work?.activity ?? []).some((a) => a.tool === "finish_silently")));
});

test("steering retains intake identity, authors and attachments after history reload", () => {
  const messages = itemsToMessages([
    item("UserMessage", { seq: 1, createdAt: 1, text: "start" }),
    item("ToolCall", { seq: 2, createdAt: 2, tool: "read", callId: "a" }),
    item("ToolResult", { seq: 3, createdAt: 3, tool: "read", callId: "a" }),
    item("SteeringMessage", {
      seq: 4,
      createdAt: 4,
      text: "Use this instead",
      body: {
        name: "Alex",
        ts: "input-1",
        attachments: [{ name: "sample.png", mimetype: "image/png", artifactId: "image-1" }],
      },
    }),
    item("ToolCall", { seq: 5, createdAt: 5, tool: "read", callId: "b" }),
    item("ToolResult", { seq: 6, createdAt: 6, tool: "read", callId: "b" }),
    item("AgentMessage", { seq: 7, createdAt: 7, text: "Done" }),
  ]);
  const work = (messages.at(-1) as AssistantWork).work!;
  const timeline = messageWorkTimeline(work, "Done");
  assert.deepEqual(
    timeline.map((item) => item.kind),
    ["tool", "steer", "tool"],
  );
  assert.equal(timeline[1]?.kind === "steer" && timeline[1].item.seq, 4);
  const steer = messages[1] as unknown as {
    entrySeq: number;
    speaker: string;
    attachments: Array<{ artifactId: string }>;
  };
  assert.equal(steer.entrySeq, 4);
  assert.equal(steer.speaker, "Alex");
  assert.equal(steer.attachments[0]?.artifactId, "image-1");
});

test("hidden steering never creates a history row or work marker", () => {
  const messages = itemsToMessages([
    item("UserMessage", { seq: 1, createdAt: 1, text: "start" }),
    item("SteeringMessage", { seq: 2, createdAt: 2, text: "private instruction", body: { hidden: true } }),
    item("AgentMessage", { seq: 3, createdAt: 3, text: "Done" }),
  ]);
  assert.equal(messages.length, 2);
  assert.equal((messages[1] as AssistantWork).work, undefined);
});

test("live consumed steers join canonical history once and survive stopped/error fork accounting", () => {
  const items: Item[] = [
    item("UserMessage", { seq: 1, createdAt: 1, text: "start" }),
    item("ToolCall", { seq: 2, createdAt: 2, tool: "execute", callId: "a" }),
    item("SteeringMessage", { seq: 3, createdAt: 3, text: "Change direction" }),
    item("ToolResult", { seq: 4, createdAt: 4, tool: "execute", callId: "a" }),
    item("Stop", { seq: 5, createdAt: 5, body: { reason: "by user" } }),
  ];
  const work = (itemsToMessages(items).at(-1) as AssistantWork).work!;
  for (const reason of ["aborted", "error"] as const) {
    const live = itemsToMessages(items.slice(0, 1));
    appendConsumedSteers(live, work);
    appendConsumedSteers(live, work);
    assert.equal(live.length, 2);
    assert.equal((live[1] as { entrySeq?: number }).entrySeq, 3);
    live.push({ ...itemsToMessages(items).at(-1)!, stopReason: reason } as AgentMessage);
    assert.equal(forkCutSeq(items, live, live.length - 1), 5);
    assert.equal(forkCutSeq(items, live, 1), 3);
  }
});
