import assert from "node:assert/strict";
import test from "node:test";
import type { CoreSession } from "../src/core-bridge.ts";
import { item } from "./item-fixture.ts";
import { harness, runtimeConfig, SESSION } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const child: CoreSession = {
  id: "sess-child",
  threadRef: "agent:main:subagent:sess-child",
  scopeId: "personal:tester",
  type: "dm",
  title: "Rig builder",
  createdAt: Date.now() - 60_000,
  parentSessionId: SESSION.id,
};
const working: CoreSession = { ...child, working: true, workingRun: "run-1", workingSince: Date.now() - 5_000 };
const asking: CoreSession = { ...child, approvals: { pending: 1, latestAt: Date.now() } };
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

const host = (h: Harness): HTMLElement => h.visibleConversation().state.host!;
const card = (h: Harness): HTMLElement | null => host(h).querySelector(".ac-card");

const opened =
  (
    root: Partial<CoreSession>,
    rows: CoreSession[],
    served: Pick<Parameters<typeof harness>[0], "approvals" | "api">,
    then: (h: Harness, sessions: CoreSession[]) => Promise<void>,
  ) =>
  async (): Promise<void> => {
    const sessions: CoreSession[] = [{ ...SESSION, type: "dm", createdAt: 0, ...root }, ...rows];
    const h = await harness({ path: "/", session: sessions[0], listSessions: sessions, items, ...served });
    try {
      const booted = h.boot();
      h.releaseSessions();
      await booted;
      await h.openSession(sessions[0]!);
      await then(h, sessions);
    } finally {
      await h.close();
    }
  };

const answered = (canContinue: boolean, control = ".ac-confirm, .ac-approve") => {
  const decisions: unknown[] = [];
  let reread = (): void => {};
  const held = new Promise<void>((resolve) => (reread = resolve));
  const reads = (): Promise<Response> => held.then(() => Response.json({ approvals: [], sessions: [] }));
  const served = {
    approvals: (sessionId: string) => (sessionId === SESSION.id ? [approval] : []),
    api: (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (decisions.length && path.startsWith("/api/sessions")) return reads();
      if (path !== `/api/approvals/${approval.requestId}`) return undefined;
      decisions.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "queued", runId: "child-run" }, { status: 202 });
    },
  };
  return opened({ canContinue }, [child], served, async (h) => {
    await until(() => card(h) !== null);
    assert.equal(card(h)!.querySelector(".ac-asker")?.textContent, "Rig builder");
    assert.ok(card(h)!.textContent?.includes("needs your approval"));
    assert.equal(host(h).querySelector(".subagent-activity .ac-card"), null);
    assert.equal(host(h).querySelector(".readonly-banner") === null, canContinue);

    const approve = host(h).querySelector<HTMLButtonElement>(control);
    assert.ok(approve, host(h).innerHTML.slice(-3000));
    assert.equal(approve.disabled, false);
    approve.click();
    await until(() => decisions.length === 1);
    assert.equal((decisions[0] as { approved: boolean }).approved, true);
    const after = (): string[] => h.requests.slice(h.requests.indexOf(`/api/approvals/${approval.requestId}`));
    await until(() => after().some((path) => path.includes(`${SESSION.id}/approvals`)));
    const left = card(h) === null;
    reread();
    assert.ok(left, "the card leaves with the decision, before the list is read again");
    assert.equal(
      h.requests.some((path) => path.startsWith("/api/runs/child-run")),
      false,
      "the parent chat does not follow the subagent's run",
    );
  });
};

test("a subagent's approval is answered from the conversation that started it", answered(true));
test("a subagent's approval is answered from a read-only view of that conversation", answered(false));
test(
  "a subagent's approval allowed for the session leaves before the list is read again",
  answered(true, ".ac-scopes button"),
);

const raisedMidRun = (canContinue: boolean) => {
  let reads = 0;
  return opened({ canContinue }, [working], { approvals: () => (reads++ ? [approval] : []) }, async (h, sessions) => {
    sessions[1] = { ...working, ...asking };
    await until(() => card(h) !== null);
    assert.equal(reads, 2, "one read when the chat opened and one when the subagent asked");
  });
};

test("an approval a working subagent raises mid-run shows in the conversation that started it", raisedMidRun(true));
test("an approval a working subagent raises mid-run shows in a read-only view", raisedMidRun(false));

test("an approval the read on reopening missed shows once the chat is drawn", () => {
  const other: CoreSession = { ...SESSION, type: "dm", createdAt: 0, id: "sess-other", threadRef: "web:tester:other" };
  let missing = 0;
  const served = {
    approvals: () => (missing-- > 0 ? [] : [approval]),
    api: (path: string) =>
      path.startsWith(`/api/sessions/${other.id}?`) ? Response.json({ session: other, items: [] }) : undefined,
  };
  return opened({ canContinue: true }, [asking, other], served, async (h, sessions) => {
    await until(() => card(h) !== null);
    await h.openSession(other);
    missing = 1;
    await h.openSession(sessions[0]!);
    await until(() => card(h) !== null);
  })();
});

test(
  "a read-only view whose own row still counts a running subagent does not refresh rows none of which is working",
  opened({ canContinue: false, subagents: { running: 1, waiting: 0 } }, [child], {}, async (h) => {
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    assert.equal(h.requests.filter((path) => path.endsWith("/children")).length, 1);
  }),
);

test("approving the chat's own call and a subagent's together sends the subagent's decision first", () => {
  const decided: string[] = [];
  const served = {
    approvals: () => [{ ...approval, requestId: "own-1", sessionId: SESSION.id, subagent: undefined }, approval],
    api: (path: string) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/runs/own-run")) return Response.json({ status: "running", alive: true, attempt: 1 });
      if (!path.startsWith("/api/approvals/")) return undefined;
      decided.push(path.slice("/api/approvals/".length));
      return Response.json({ status: "queued", runId: "own-run" }, { status: 202 });
    },
  };
  return opened({ canContinue: true }, [child], served, async (h) => {
    await until(() => card(h) !== null);
    host(h).querySelector<HTMLButtonElement>(".ac-confirm, .ac-approve")!.click();
    await until(() => decided.length === 2);
    assert.deepEqual(decided, [approval.requestId, "own-1"]);
  })();
});
