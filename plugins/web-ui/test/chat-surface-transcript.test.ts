import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

test("a generic-chat reply keeps Search focus and retries with the original ID", async () => {
  const session = {
    ...SESSION,
    type: "dm" as const,
    createdAt: 1,
    threadRef: "partner-chat:7001:dm:301",
    surface: "partner-chat",
    canContinue: false,
  };
  const posts: Array<{ clientMessageId: string; text: string; sessionId: string }> = [];
  const items = [item("UserMessage", { seq: 1, text: "A chat message with a [link](https://example.com)" })];
  const firstReply = Promise.withResolvers<Response>();
  const h = await harness({
    genericChatWebReplies: true,
    api: (path, init) => {
      if (!path.endsWith("/generic-chat/reply")) return undefined;
      const reply = JSON.parse(String(init?.body));
      posts.push(reply);
      if (posts.length === 1) return firstReply.promise;
      if (reply.text === "Continue our conversation")
        items.push(item("UserMessage", { seq: 2, text: "Saved by the host" }));
      return Response.json({ sent: true });
    },
    path: `/s/${session.id}`,
    session,
    listSessions: [session],
    items,
  });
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
    await until(() => posts.length === 1);
    h.openChatSearch();
    await until(() => document.activeElement?.matches(".chat-search-input") === true);
    firstReply.resolve(Response.json({ message: "Could not send your message." }, { status: 502 }));
    await until(() => !!widget.querySelector('[role="alert"]'));
    assert.equal(field.value, "Continue our conversation");
    const searchInput = document.querySelector(".chat-search-input")!;
    assert.equal(document.activeElement, searchInput);
    searchInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const otherView = Object.assign(document.createElement("qm-generic-chat-reply"), {
      sessionId: session.id,
      user: "tester",
    });
    document.body.append(otherView);
    await until(() => !!otherView.querySelector("textarea"));
    const otherField = otherView.querySelector("textarea")!;
    otherField.value = "A second reply";
    otherField.dispatchEvent(new window.Event("input", { bubbles: true }));
    otherField.form!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => otherField.value === "");
    otherView.remove();
    widget.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await until(() => field.value === "");
    await until(() => !!document.querySelector(".message-stack")?.textContent?.includes("Saved by the host"));
    assert.equal(posts.length, 3);
    assert.notEqual(posts[0].clientMessageId, posts[1].clientMessageId);
    assert.deepEqual(posts[0], posts[2]);
    assert.equal(posts[0].sessionId, session.id);
    assert.equal(posts[0].text, "Continue our conversation");
    assert.equal(h.requests.includes("/api/turn"), false);
    assert.equal(document.querySelector(".readonly-chat a[href='https://example.com']")?.textContent, "link");
    assert.equal(document.querySelector("qm-slack-reply"), null);
  } finally {
    firstReply.resolve(Response.json({ sent: true }));
    await h.close();
  }
});
