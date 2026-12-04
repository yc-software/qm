import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

test("a generic-chat direct conversation posts through its host and reuses its retry identity", async () => {
  const session = {
    ...SESSION,
    type: "dm" as const,
    createdAt: 1,
    threadRef: "partner-chat:7001:dm:301",
    surface: "partner-chat",
    canContinue: false,
    scopeId: "personal:10000000-0000-4000-8000-000000000001",
  };
  const posts: Array<{ clientMessageId: string; text: string; sessionId: string }> = [];
  let succeed = false;
  const h = await harness({
    personalScope: session.scopeId,
    api: (path, init) => {
      if (!path.endsWith("/generic-chat/reply")) return undefined;
      posts.push(JSON.parse(String(init?.body)));
      return succeed
        ? Response.json({ sent: true, ts: "1793649600.00000000000000001002" })
        : Response.json({ message: "Could not send your message." }, { status: 502 });
    },
    path: `/s/${session.id}`,
    session,
    listSessions: [session],
    items: [item("UserMessage", { seq: 1, text: "A chat message with a [link](https://example.com)" })],
  });
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = window.CustomEvent;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(check());
  };
  try {
    h.releaseSessions();
    await h.boot();
    assert.equal(document.querySelector(".chat-subtitle")!.textContent, "Community chat");
    await until(() => !!document.querySelector("qm-generic-chat-reply textarea"));
    assert.equal(document.querySelector(".readonly-banner"), null);
    const widget = document.querySelector("qm-generic-chat-reply")!;
    const field = widget.querySelector("textarea")!;
    field.value = "Continue our conversation";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => !!widget.querySelector('[role="alert"]'));
    assert.equal(field.value, "Continue our conversation");
    succeed = true;
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => field.value === "");
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], posts[1]);
    assert.equal(posts[0].sessionId, session.id);
    assert.equal(posts[0].text, "Continue our conversation");
    assert.equal(h.requests.includes("/api/turn"), false);
    assert.equal(document.querySelector(".readonly-chat a[href='https://example.com']")?.textContent, "link");
    assert.equal(document.querySelector("qm-slack-reply"), null);
  } finally {
    globalThis.CustomEvent = originalCustomEvent;
    await h.close();
  }
});
