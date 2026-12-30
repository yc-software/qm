import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

test("each thing said in a call is its own bubble, named on the first and faced on the last, and a typed message with a blank line stays one", async () => {
  const browser = { surface: "web", client: "browser" };
  const session = {
    ...SESSION,
    type: "group" as const,
    createdAt: 1,
    scopeId: "group:G1",
    threadRef: "web:group:chat",
  };
  const h = await harness({
    path: `/s/${session.id}`,
    session,
    listSessions: [session],
    items: [
      item("UserMessage", {
        seq: 1,
        createdAt: 1000,
        text: "Voice request: What's the capital of Australia?\n\nThanks. Now draft a fun fact about Canberra",
        body: {
          display: "What's the capital of Australia?\n\nThanks. Now draft a fun fact about Canberra",
          source: { ...browser, spoken: true },
          name: "Alex",
          speakerId: "person-a",
        },
      }),
      item("AgentMessage", { seq: 2, createdAt: 2000, text: "Canberra was a compromise." }),
      item("UserMessage", {
        seq: 3,
        createdAt: 3000,
        text: "Typed line\n\nSecond paragraph",
        body: { source: browser },
      }),
    ],
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const rows = [...document.querySelectorAll(".message-stack .user-row")];
    assert.deepEqual(
      rows.map((row) => [
        row.querySelector<HTMLElement & { content: string }>(".user-bubble qm-markdown")?.content,
        row.querySelector(".message-meta") !== null,
        row.querySelector(":scope > .speaker-label")?.textContent?.trim(),
        row.querySelectorAll(":scope > .inbox-avatar").length,
      ]),
      [
        ["What's the capital of Australia?", false, "Alex", 0],
        ["Thanks. Now draft a fun fact about Canberra", true, undefined, 1],
        ["Typed line\n\nSecond paragraph", true, undefined, 0],
      ],
    );
  } finally {
    await h.close();
  }
});
