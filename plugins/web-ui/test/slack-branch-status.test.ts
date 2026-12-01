import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreSession } from "../src/core-bridge.ts";
import { slackBranchStatus } from "../src/slack-view.ts";

const session = (id: string, extra: Partial<CoreSession> = {}): CoreSession => ({
  id,
  type: "channel",
  scopeId: "channel:C1",
  threadRef: `t:${id}`,
  createdAt: 1,
  ...extra,
});

test("a running subagent keeps the Slack thread saying what it is doing", () => {
  const list = [
    session("root", { surface: "slack" }),
    session("child", {
      parentSessionId: "root",
      working: true,
      workingSince: 5,
      purpose: "Inspecting qm-fleet packages",
    }),
  ];
  assert.deepEqual(slackBranchStatus(list, "root"), {
    label: "Still working: inspecting qm-fleet packages",
    sessionId: "child",
  });
});

test("no footer once every subagent has finished", () => {
  const list = [session("root"), session("child", { parentSessionId: "root", purpose: "Done thing" })];
  assert.equal(slackBranchStatus(list, "root"), null);
});

test("a subagent without a step yet still shows it is working; acronyms keep their case", () => {
  assert.equal(
    slackBranchStatus([session("root"), session("c", { parentSessionId: "root", working: true })], "root")?.label,
    "Still working: thinking it through",
  );
  assert.equal(
    slackBranchStatus(
      [session("root"), session("c", { parentSessionId: "root", working: true, purpose: "CI checks" })],
      "root",
    )?.label,
    "Still working: CI checks",
  );
});

test("the Slack thread view shows a running subagent's step under QM's ack", async () => {
  const { item } = await import("./item-fixture.ts");
  const { harness, SESSION } = await import("./deep-link-boot-fixture.ts");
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
