import assert from "node:assert/strict";
import test from "node:test";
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
      ],
      approvals: () => [{ requestId: "a-1", command: "git push", reason: "ask", subagent: "Kid", blocksInput: false }],
      api: (asked, init) => {
        if ((init?.method ?? "GET") !== "GET") writes.push(asked);
        if (asked === "/me") return Response.json(me);
        if (asked.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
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
