import assert from "node:assert/strict";
import test from "node:test";
import { item } from "./item-fixture.ts";
import { harness, runtimeConfig, SESSION, settle } from "./deep-link-boot-fixture.ts";

for (const path of [`/s/${SESSION.id}`, "/settings/connections"])
  test(`impersonating draws a notice instead of refused controls at ${path}`, async () => {
    const me = { user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy: "admin" };
    const writes: string[] = [];
    const h = await harness({
      path,
      listSessions: [
        { ...SESSION, unread: true },
        { ...SESSION, id: "other", threadRef: "web:tester:other", title: "Other chat" },
        { ...SESSION, id: "kid", threadRef: "kid", title: "Kid", parentSessionId: SESSION.id, working: true },
        {
          ...SESSION,
          id: "side",
          threadRef: "web:tester:side",
          title: "Side",
          forkedFrom: { sessionId: SESSION.id },
          sideChat: { entrySeq: 0, quote: "durable", occurrence: 0 },
        },
      ],
      items: [
        item("UserMessage", {
          seq: 0,
          createdAt: 1,
          text: "Use a durable queue",
          body: { name: "Ada", speakerId: "ada@example.com" },
        }),
      ],
      approvals: () => [{ requestId: "a-1", command: "git push", reason: "ask", subagent: "Kid", blocksInput: false }],
      api: (asked, init) => {
        if ((init?.method ?? "GET") !== "GET") writes.push(asked);
        if (asked === "/me") return Response.json(me);
        if (asked.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
        if (asked.startsWith("/api/runs/active"))
          return Response.json({ runId: null, queued: [{ runId: "q-1", text: "Then deploy" }] });
        if (asked.endsWith("/members")) return Response.json({ chat: { members: [], canAdd: true, canRemove: true } });
        return undefined;
      },
    });
    try {
      h.releaseSessions();
      await h.boot();
      await settle(() => document.querySelector(".readonly-banner") !== null);
      assert.ok(document.querySelector(".readonly-banner"));
      assert.equal(document.querySelector(".composer-wrap, .send-btn, qm-slack-account, qm-onboarding-welcome"), null);
      assert.ok(!h.requests.some((asked) => asked.startsWith("/api/composio")));
      assert.deepEqual(writes, []);
      assert.equal(document.querySelector(".session-archive-btn, .split-tab-archive"), null);
      const row = document.querySelector<HTMLElement>(".session-row a.session");
      row?.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
      assert.equal(document.querySelector(".multi-select-bar"), null);
      assert.equal(document.querySelector('.members-button[aria-label*="add people"]'), null);
      if (path.startsWith("/s/")) {
        await settle(() => document.querySelector(".ac-approve") !== null);
        assert.equal(document.querySelector<HTMLButtonElement>(".ac-approve")?.disabled, true);
        assert.equal(h.visibleConversation().composer.keyboardApproval(), null);
        await settle(() => document.querySelector(".queued-chip, .side-chat-marker") !== null);
        assert.match(document.querySelector(".chat-bottom-dock .subagent-row")?.textContent ?? "", /Kid/);
        assert.ok(document.querySelector(".message-stack.group-chat"));
        assert.match(document.querySelector(".queued-chip")?.textContent ?? "", /Then deploy/);
        assert.equal(document.querySelector(".subagent-row-action, .queued-chip button"), null);
        document.querySelector<HTMLButtonElement>(".side-chat-marker")!.click();
        await settle(() => document.querySelector(".side-chat-panel .readonly-chat") !== null);
        assert.ok(document.querySelector(".side-chat-panel .readonly-chat"));
        assert.equal(
          document.querySelector<HTMLButtonElement>('.side-chat-panel [aria-label="Open as session"]')?.disabled,
          true,
        );
        assert.deepEqual(writes, []);
        const hover = new window.MouseEvent("pointermove", { bubbles: true });
        Object.defineProperty(hover, "pointerType", { value: "mouse" });
        document.querySelector('.session-row a[href$="/other"]')?.dispatchEvent(hover);
        await settle(() => document.querySelector(".chat-peek-card") !== null);
        assert.ok(document.querySelector(".chat-peek-card"));
      }
    } finally {
      await h.close();
    }
  });

test("a strip pane says an impersonated chat needs approval", async () => {
  const me = { user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy: "admin" };
  const h = await harness({
    path: `/s/${SESSION.id}`,
    listSessions: [SESSION],
    approvals: () => [{ requestId: "a-1", command: "git push", reason: "ask", blocksInput: false }],
    api: (asked) => (asked === "/me" ? Response.json(me) : undefined),
  });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 1000, height: 80 }) as DOMRect;
  try {
    h.releaseSessions();
    await h.boot();
    const summary = () => document.querySelector(".pane-strip-text")?.textContent?.trim();
    await settle(() => summary() === "Needs your approval");
    assert.equal(summary(), "Needs your approval");
  } finally {
    await h.close();
  }
});

test("a failed mark-read is not retried until the chat has new activity", async () => {
  const row = { ...SESSION, unread: true, lastActivityAt: 1 };
  let writes = 0;
  const h = await harness({
    path: `/s/${SESSION.id}`,
    listSessions: [row],
    api: (asked, init) => {
      if (init?.method !== "POST" || asked !== `/api/sessions/${SESSION.id}`) return undefined;
      writes++;
      if (writes > 5) return Response.json({ session: { ...row, unread: false } });
      return Response.json({ error: "down" }, { status: 500 });
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => writes > 5);
    assert.equal(writes, 1);
    row.lastActivityAt = 2;
    await h.refreshSessions();
    await settle(() => writes > 5);
    assert.equal(writes, 2);
  } finally {
    await h.close();
  }
});
