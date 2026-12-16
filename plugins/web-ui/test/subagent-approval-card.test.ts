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
  purpose: "Install Postgres for the rig",
  reason: "requires approval",
  grantCovers: "brew install",
  blocksInput: false,
  subagent: "Rig builder",
};

const items = [
  item("UserMessage", { seq: 1, createdAt: Date.now() - 30_000, text: "build the rig" }),
  item("AgentMessage", { seq: 2, createdAt: Date.now() - 20_000, text: "A subagent is building it." }),
];

const host = (h: Harness): HTMLElement => h.visibleConversation().state.host!;
const card = (h: Harness): HTMLElement | null => host(h).querySelector(".ac-card");
const button = (h: Harness, control = ".ac-confirm, .ac-approve") => host(h).querySelector<HTMLButtonElement>(control);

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

const answered = (canContinue: boolean, scope = "once", calls = [approval]) => {
  const decisions: unknown[] = [];
  const rereads: Array<() => void> = [];
  const served = {
    approvals: (sessionId: string) => (sessionId === SESSION.id ? calls : []),
    api: (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (decisions.length && path.endsWith(`${SESSION.id}/approvals`))
        return new Promise<Response>((done) => rereads.push(() => done(Response.json({ approvals: calls.slice(1) }))));
      if (!path.startsWith("/api/approvals/")) return undefined;
      decisions.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "queued", runId: "child-run" }, { status: 202 });
    },
  };
  return opened({ canContinue }, [child], served, async (h) => {
    await until(() => card(h) !== null);
    assert.ok(card(h)!.querySelector(".ac-eyebrow")?.textContent?.startsWith("Rig builder needs your approval"));
    assert.equal(host(h).querySelector(".subagent-activity .ac-card"), null);
    assert.equal(host(h).querySelector(".readonly-banner") === null, canContinue);
    if (scope !== "once") button(h, '.ac-grant [aria-checked="false"]')!.click();
    assert.equal(button(h)?.disabled, false);
    button(h)!.click();
    const receipt = host(h).querySelector(".ac-receipt");
    const left = (): boolean => card(h) === null && host(h).querySelector(".ac-receipt") === receipt;
    try {
      await until(() => rereads.length === calls.length);
      assert.deepEqual(decisions, Array(calls.length).fill({ approved: true, scope }));
      assert.ok(left(), "the card leaves with the decision, once, before the list is read again");
      rereads[0]!();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(left(), "a read made before the last decision does not bring its card back");
    } finally {
      for (const reread of rereads) reread();
    }
    assert.ok(!h.requests.some((path) => path.startsWith("/api/runs/child-run")), "the parent follows no run");
  });
};

test("a subagent's approval is answered from the conversation that started it", answered(true));
test("a subagent's approval is answered from a read-only view of that conversation", answered(false));
test("a subagent's approval allowed for the session leaves before the next read", answered(true, "session"));
test(
  "approving two calls of a subagent together keeps the second away when an earlier read lists it",
  answered(true, undefined, [approval, { ...approval, requestId: "child-2" }]),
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
  "a read-only view of a run whose own row still counts a running subagent does not refresh rows none of which is working",
  opened({ canContinue: false, subagents: { running: 1, waiting: 0 } }, [child], {}, async (h) => {
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    assert.equal(h.requests.filter((path) => path.endsWith("/children")).length, 1);
  }),
);

const own = { sessionId: SESSION.id, subagent: undefined };
const together = (refusals: number, retry?: string, canContinue = true, other: object = own) => {
  const decided: string[] = [];
  const calls = [{ ...approval, requestId: "other-1", ...other }, approval];
  const served = {
    approvals: () => calls.filter((call) => !decided.slice(refusals).includes(call.requestId)),
    api: (path: string) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/runs/own-run")) return Response.json({ status: "running", alive: true, attempt: 1 });
      if (!path.startsWith("/api/approvals/")) return undefined;
      if (decided.push(path.split("/")[3]!) <= refusals) return Response.json({ error: "boom" }, { status: 500 });
      return Response.json({ status: "queued", runId: "own-run" }, { status: 202 });
    },
  };
  return opened({ canContinue }, [child], served, async (h) => {
    const failure = (): string | undefined => host(h).querySelector(".composer-error")?.textContent?.trim();
    await until(() => card(h) !== null);
    assert.equal(card(h)!.textContent!.split(approval.purpose).length - 1, other === own ? 2 : 1);
    button(h)!.click();
    await until(() => decided.length === 2);
    assert.deepEqual(decided, other === own ? [approval.requestId, "other-1"] : ["other-1", approval.requestId]);
    assert.equal(failure(), refusals ? "boom" : undefined);
    for (let sent = 3; canContinue && sent <= 2 + refusals; sent++) {
      await until(() => (button(h, retry) ?? button(h))?.disabled === false);
      (button(h, retry) ?? button(h))!.click();
      await until(() => failure() === undefined && decided.length === sent, "each click clears the message");
    }
  });
};
test("approving the chat's own call and a subagent's together sends the subagent's decision first", together(0));
test("a subagent's failed decision keeps its message while the chat's own is sent", together(1));
test("a subagent's decision that fails in a read-only view keeps its message up", together(1, undefined, false));
test("a subagent's first call failing keeps its message up while the second is sent", together(1, undefined, true, {}));
test("two failed decisions approved again one by one clear their message", together(2, ".ac-drop", true, {}));
