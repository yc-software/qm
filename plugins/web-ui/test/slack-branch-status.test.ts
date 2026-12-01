import assert from "node:assert/strict";
import { test } from "node:test";
import { item } from "./item-fixture.ts";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";

test("the Slack thread view shows a running subagent's step under QM's ack", async () => {
  const root = {
    ...SESSION,
    type: "channel" as const,
    createdAt: 1,
    surface: "slack",
    canContinue: false,
    channelName: "qm-infra",
    subagents: { running: 1, waiting: 0 },
  };
  const child = {
    id: "child-session",
    type: "channel" as const,
    scopeId: root.scopeId,
    threadRef: "subagent:child",
    createdAt: 2,
    parentSessionId: root.id,
    title: "devbox provider",
    working: true,
    workingSince: 2,
    purpose: "Inspecting qm-fleet packages",
  };
  const h = await harness({
    path: `/s/${root.id}`,
    session: root,
    listSessions: [root, child],
    items: [
      item("UserMessage", {
        seq: 1,
        createdAt: 1,
        text: "please build it",
        body: { name: "Regan", speakerId: "regan@example.com" },
      }),
      item("AgentMessage", { seq: 2, createdAt: 2, text: "On it." }),
    ],
  });
  try {
    h.releaseSessions();
    await h.boot();
    const footer = () => document.querySelector(".assistant-row .slack-work .slack-live-footer");
    for (let i = 0; i < 400 && !footer(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(footer()?.textContent?.trim(), "Still working: inspecting qm-fleet packages");
  } finally {
    await h.close();
  }
});
