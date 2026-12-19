import { item } from "./item-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { continuableMessages } from "../src/core-bridge.ts";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";

const tess = { id: "tester", name: "Tess Ter" };
const maya = { id: "maya", name: "Maya Chen" };
const daniel = { id: "daniel", name: "Daniel Okafor" };

const said = (seq: number, who: typeof tess, text: string, kind: "UserMessage" | "SteeringMessage" = "UserMessage") =>
  item(kind, { seq, createdAt: 1000 + seq, text, body: { speakerId: who.id, name: who.name } });
const roster = (seq: number, action: "added" | "removed", by: typeof tess, members: Array<typeof tess>) =>
  item("Wake", {
    seq,
    createdAt: 1000 + seq,
    wakeCause: "system",
    body: { kind: "members_changed", action, by, members },
  });

test("a shared chat names everyone but the viewer and notes who was added and who left", async () => {
  const session = {
    ...SESSION,
    type: "group" as const,
    createdAt: 1000,
    scopeId: "group:web:tester:chat",
    threadRef: "web:tester:chat",
  };
  const h = await harness({
    path: `/s/${session.id}`,
    session,
    listSessions: [session],
    api: (request) =>
      request === `/api/sessions/${session.id}/participants`
        ? Response.json({ chat: { members: [maya, daniel].map((m) => ({ principalId: m.id, displayName: m.name })) } })
        : undefined,
    items: [
      said(0, tess, "Mine"),
      item("AgentMessage", { seq: 1, createdAt: 1001, text: "First reply." }),
      roster(2, "added", tess, [maya, daniel]),
      said(3, maya, "Hers"),
      said(4, maya, "Hers again"),
      item("AgentMessage", { seq: 5, createdAt: 1005, text: "Second reply." }),
      roster(6, "removed", daniel, [daniel]),
      roster(7, "added", maya, [daniel, tess]),
      said(8, tess, "Go"),
      item("ToolCall", { seq: 9, createdAt: 1009, tool: "execute", callId: "9", body: { command: "echo one" } }),
      item("ToolResult", { seq: 10, createdAt: 1010, tool: "execute", callId: "9", text: "one", body: { code: 0 } }),
      roster(11, "removed", tess, [daniel]),
      said(12, maya, "Wait", "SteeringMessage"),
      item("AgentMessage", { seq: 13, createdAt: 1013, text: "Done." }),
    ],
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const rows = () =>
      [...document.querySelectorAll(".message-stack .user-row")].map((row) => [
        row.classList.contains("others-row"),
        row.querySelector(".speaker-label > span[title]")?.textContent ?? null,
        row.querySelector(":scope > .inbox-avatar")?.textContent?.trim() ?? null,
      ]);
    assert.deepEqual(rows(), [
      [false, null, null],
      [true, "Maya Chen", "MC"],
      [true, null, "MC"],
      [false, null, null],
      [true, "Maya Chen", "MC"],
    ]);
    assert.deepEqual(
      [...document.querySelectorAll(".members-note > span:last-child")].map((note) => note.textContent?.trim()),
      [
        "You added Maya Chen and Daniel Okafor",
        "Daniel Okafor left",
        "Maya Chen added you and Daniel Okafor",
        "You removed Daniel Okafor",
      ],
    );
    assert.equal(document.querySelectorAll(".message-stack > .assistant-row").length, 3);

    const conversation = h.visibleConversation();
    const agent = conversation.state.agent!;
    agent.state.messages = continuableMessages(agent.state.messages, {
      runId: "run-in-flight",
      seq: null,
      text: "Still being answered",
      createdAt: 2000,
      speakerId: daniel.id,
      speaker: daniel.name,
    }).messages;
    conversation.drawActiveChat();
    assert.deepEqual(rows().at(-1), [true, "Daniel Okafor", "DO"]);
    const unnamed = [
      [{ speakerId: maya.id }, [true, "Maya Chen", "MC"]],
      [{ authorId: daniel.id }, [true, "Daniel Okafor", "DO"]],
    ] as const;
    for (const [sender, shown] of unnamed) {
      const live = { runId: `run-${shown[2]}`, seq: null, text: "No name sent", createdAt: 2001, ...sender };
      agent.state.messages = continuableMessages(agent.state.messages, live).messages;
      conversation.drawActiveChat();
      await settle(() => rows().at(-1)?.[1] === shown[1]);
      assert.deepEqual(rows().at(-1), shown);
    }
  } finally {
    await h.close();
  }
});

test("speech heard in a meeting keeps the face in the name line and the viewer's own name", async () => {
  const heard = (seq: number, speakerId: string, name: string) =>
    item("UserMessage", {
      seq,
      createdAt: 1000 + seq,
      text: `Line ${seq}`,
      body: { overheard: true, speakerId, name },
    });
  const session = { ...SESSION, type: "dm" as const, createdAt: 1000 };
  const h = await harness({
    path: `/s/${session.id}`,
    session,
    listSessions: [session],
    items: [said(0, tess, "Typed"), heard(1, "me", tess.name), heard(2, "others", "Others")],
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    assert.deepEqual(
      [...document.querySelectorAll(".message-stack .user-row")].map((row) => [
        row.querySelector(".speaker-label > span[title]")?.textContent,
        row.querySelector(".speaker-label > .inbox-avatar")?.textContent?.trim(),
        row.querySelector(":scope > .inbox-avatar"),
      ]),
      [
        ["Tess Ter", "TT", null],
        ["Tess Ter", "TT", null],
        ["Others", "OT", null],
      ],
    );
  } finally {
    await h.close();
  }
});

test("a chat that is read-only here keeps its header labels when someone else typed", async () => {
  const session = { ...SESSION, type: "group" as const, createdAt: 1000, canContinue: false };
  const items = [said(0, tess, "Mine"), said(1, maya, "Theirs")];
  const h = await harness({ path: `/s/${session.id}`, session, listSessions: [session], items });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => document.querySelector(".readonly-scroll .user-row") !== null);
    const labels = [...document.querySelectorAll(".readonly-scroll .speaker-label > span[title]")];
    assert.deepEqual(
      [document.querySelector(".group-chat"), labels.map((el) => el.textContent)],
      [null, ["Tess Ter", "Maya Chen"]],
    );
  } finally {
    await h.close();
  }
});

test("a roster change made while the chat is open shows its line without a reload", async () => {
  const heard: Array<(event: { data: string }) => void> = [];
  class Stream {
    onopen = null;
    addEventListener(name: string, listener: (event: { data: string }) => void): void {
      if (name === "session_state") heard.push(listener);
    }
    close(): void {}
  }
  const session = { ...SESSION, type: "dm" as const, createdAt: 1000 };
  const items = [said(0, tess, "Mine")];
  const h = await harness({ path: `/s/${session.id}`, session, listSessions: [session], items });
  Object.defineProperty(globalThis, "EventSource", { configurable: true, writable: true, value: Stream });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => heard.length > 0);
    const hear = () => {
      const frame = { threadRef: session.threadRef, sessionId: session.id, state: "metadata", at: Date.now() };
      for (const listener of heard) listener({ data: JSON.stringify(frame) });
    };
    const lines = () =>
      [...document.querySelectorAll(".members-note > span:last-child")].map((el) => el.textContent?.trim());
    const facesAsked = () =>
      h.requests.flatMap((path) => (path.startsWith("/api/directory/resolve?q=") ? [path.split("=")[1]] : []));

    items.push(roster(1, "added", tess, [maya]));
    hear();
    await settle(() => lines().length === 1);
    assert.deepEqual(lines(), ["You added Maya Chen"]);
    assert.deepEqual(facesAsked(), ["maya"]);

    const crowd = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, name: `Person ${i}` }));
    items.push(roster(2, "added", tess, crowd));
    hear();
    await settle(() => lines().length === 2);
    assert.deepEqual(facesAsked(), ["maya", "p0", "p1"], "only the faces drawn are looked up");
  } finally {
    await h.close();
  }
});
