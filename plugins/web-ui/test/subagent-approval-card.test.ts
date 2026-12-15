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
};
const approval = {
  requestId: "child-1",
  sessionId: child.id,
  command: "brew install postgresql@16",
  reason: "requires approval",
  blocksInput: false,
  subagent: "Rig builder",
};

const items = [
  item("UserMessage", { seq: 1, createdAt: Date.now() - 30_000, text: "build the rig" }),
  item("AgentMessage", { seq: 2, createdAt: Date.now() - 20_000, text: "A subagent is building it." }),
];

const answered = (canContinue: boolean) => async (): Promise<void> => {
  const decisions: unknown[] = [];
  let pending = [approval];
  const parent: CoreSession = { ...SESSION, type: "dm", createdAt: 0, canContinue };
  const h = await harness({
    path: `/s/${SESSION.id}`,
    session: parent,
    listSessions: [parent, child],
    items,
    approvals: (sessionId) => (sessionId === SESSION.id ? pending : []),
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== `/api/approvals/${approval.requestId}`) return undefined;
      decisions.push(JSON.parse(String(init?.body)));
      pending = [];
      return Response.json({ status: "queued", runId: "child-run" }, { status: 202 });
    },
  });
  const host = (): HTMLElement => h.visibleConversation().state.host!;
  const card = (): HTMLElement | null => host().querySelector(".ac-card");
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await until(() => card() !== null);
    assert.match(card()!.textContent ?? "", /Rig builder\s*needs your approval/);
    assert.equal(host().querySelector(".subagent-activity .ac-card"), null);
    assert.equal(host().querySelector(".readonly-banner") === null, canContinue);

    const approve = host().querySelector<HTMLButtonElement>(".ac-confirm, .ac-approve");
    assert.ok(approve, host().innerHTML.slice(-3000));
    assert.equal(approve.disabled, false);
    approve.click();
    await until(() => decisions.length === 1);
    assert.equal((decisions[0] as { approved: boolean }).approved, true);
    await until(() => h.requests.at(-1) !== `/api/approvals/${approval.requestId}` && card() === null);
    assert.equal(
      h.requests.some((path) => path.startsWith("/api/runs/child-run")),
      false,
      "the parent chat does not follow the subagent's run",
    );
  } finally {
    await h.close();
  }
};

test("a subagent's approval is answered from the conversation that started it", answered(true));
test("a subagent's approval is answered from a read-only view of that conversation", answered(false));

test("an approval a working subagent raises mid-run shows in the conversation that started it", async () => {
  const parent: CoreSession = { ...SESSION, type: "dm", createdAt: 0, canContinue: true };
  const working: CoreSession = { ...child, working: true, workingRun: "run-1", workingSince: Date.now() - 5_000 };
  const sessions = [parent, working];
  let pending: unknown[] = [];
  const h = await harness({
    path: `/s/${SESSION.id}`,
    session: parent,
    listSessions: sessions,
    items,
    approvals: () => pending,
  });
  const reads = (): number => h.requests.filter((path) => path.endsWith(`/${SESSION.id}/approvals`)).length;
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await until(() => h.requests.some((path) => path.endsWith("/children")));
    sessions[1] = { ...working, approvals: { pending: 1, latestAt: Date.now() } };
    pending = [approval];
    await until(() => h.visibleConversation().state.host!.querySelector(".ac-card") !== null);
    assert.equal(reads(), 2, "one read when the chat opened and one when the subagent asked");
  } finally {
    await h.close();
  }
});
