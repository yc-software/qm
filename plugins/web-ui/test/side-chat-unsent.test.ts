import assert from "node:assert/strict";
import test from "node:test";
import { item } from "./item-fixture.ts";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";
import type { CoreSession } from "../src/core-bridge.ts";

test("asking about a passage creates no side chat until a question is sent", async () => {
  const source: CoreSession = {
    id: "source",
    threadRef: "web:tester:source",
    scopeId: "personal:tester",
    type: "dm",
    canContinue: true,
    createdAt: 0,
  };
  const items = [item("UserMessage", { seq: 0, createdAt: Date.now(), text: "Use a durable queue" })];
  const h = await harness({
    path: "/s/source",
    session: source,
    listSessions: [source],
    items,
    api(path) {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.endsWith("/side-chats")) return Response.json({ sessions: [] });
      return undefined;
    },
  });
  const outside = () => {
    for (const kind of ["pointerdown", "click"])
      document.querySelector(".message-row")!.dispatchEvent(new window.MouseEvent(kind, { bubbles: true }));
  };
  const input = () => document.querySelector<HTMLTextAreaElement>(".side-chat-panel .side-chat-draft textarea");
  const ask = async () => {
    const paragraph = document.querySelector(".message-row p")!;
    const range = document.createRange();
    range.setStart(paragraph.firstChild!, 4);
    range.setEnd(paragraph.firstChild!, 11);
    Object.defineProperty(range, "getBoundingClientRect", { value: () => ({ left: 100, top: 150 }) });
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new window.Event("selectionchange"));
    paragraph.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
    document.querySelector<HTMLButtonElement>(".side-chat-discuss")!.click();
    await settle(() => Boolean(input()));
  };
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => Boolean(document.querySelector(".message-row p")));
    await ask();
    outside();
    await settle(() => !input());
    assert.equal(input(), null, "an empty question closes on a click elsewhere");
    await ask();
    input()!.value = "Why durable?";
    input()!.dispatchEvent(new window.Event("input", { bubbles: true }));
    outside();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(input()?.value, "Why durable?", "a typed question survives a click elsewhere");
    input()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle(() => !input());
    assert.equal(input(), null);
    assert.equal(document.querySelector(".side-chat-card"), null);
    assert.ok(!h.requests.some((path) => path.endsWith("/fork")));
  } finally {
    await h.close();
  }
});
