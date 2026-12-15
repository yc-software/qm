import assert from "node:assert/strict";
import test from "node:test";
import type { CoreSession } from "../src/core-bridge.ts";
import { item } from "./item-fixture.ts";
import { harness, runtimeConfig, SESSION } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

const child: CoreSession = {
  id: "sess-child",
  threadRef: "agent:main:subagent:sess-child",
  scopeId: "personal:tester",
  type: "dm",
  title: "Rig builder",
  createdAt: Date.now() - 60_000,
  parentSessionId: SESSION.id,
  awaitingInput: true,
};
const approval = {
  requestId: "child-1",
  sessionId: child.id,
  command: "brew install postgresql@16",
  reason: "requires approval",
  blocksInput: false,
  subagent: "Rig builder",
};

test("a subagent's approval is answered from the conversation that started it", async () => {
  const decisions: unknown[] = [];
  let pending = [approval];
  const waitingChild = { ...child };
  const h = await harness({
    path: `/s/${SESSION.id}`,
    listSessions: [SESSION, waitingChild],
    items: [
      item("UserMessage", { seq: 1, createdAt: Date.now() - 30_000, text: "build the rig" }),
      item("AgentMessage", { seq: 2, createdAt: Date.now() - 20_000, text: "A subagent is building it." }),
    ],
    approvals: (sessionId) => (sessionId === SESSION.id ? pending : []),
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== `/api/approvals/${approval.requestId}`) return undefined;
      decisions.push(JSON.parse(String(init?.body)));
      pending = [];
      waitingChild.awaitingInput = false;
      return Response.json({ status: "queued", runId: "child-run" }, { status: 202 });
    },
  });
  const host = (): HTMLElement => h.visibleConversation().state.host!;
  const card = (): HTMLElement | null => host().querySelector(".composer-wrap .ac-card");
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await until(() => card() !== null);
    assert.match(card()!.textContent ?? "", /Rig builder\s*needs your approval/);
    assert.equal(host().querySelector(".subagent-activity .ac-card"), null);

    const approve = host().querySelector<HTMLButtonElement>(".ac-confirm, .ac-approve");
    assert.ok(approve, host().innerHTML.slice(-3000));
    assert.equal(approve.disabled, false);
    approve.click();
    await until(() => decisions.length === 1);
    assert.equal((decisions[0] as { approved: boolean }).approved, true);
    await until(() => card() === null);
    assert.equal(
      h.requests.some((path) => path.startsWith("/api/runs/child-run")),
      false,
      "the parent chat does not follow the subagent's run",
    );
  } finally {
    await h.close();
  }
});

test("a reply to the parent does not decline a subagent's approval", async () => {
  const decisions: unknown[] = [];
  const sent: string[] = [];
  const h = await harness({
    path: `/s/${SESSION.id}`,
    listSessions: [SESSION, child],
    items: [item("UserMessage", { seq: 1, createdAt: Date.now(), text: "build the rig" })],
    approvals: () => [approval],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path === "/api/turn") {
        sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ error: "test turn stopped" }, { status: 500 });
      }
      if (path === `/api/approvals/${approval.requestId}`) {
        decisions.push(JSON.parse(String(init?.body)));
        return Response.json({ status: "queued", runId: "child-run" }, { status: 202 });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const host = h.visibleConversation().state.host!;
    await until(() => host.querySelector(".composer-wrap .ac-card") !== null);
    const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "how is it going?";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await until(() => sent.length === 1);
    assert.deepEqual(decisions, []);
    assert.ok(host.querySelector(".composer-wrap .ac-card"));
  } finally {
    await h.close();
  }
});
