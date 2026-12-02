import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, SESSION, settle } from "./deep-link-boot-fixture.ts";

test("Cmd-click New session fires from a popover and Cmd+Enter fires without leaving the new chat", async () => {
  const fired: Record<string, boolean> = {};
  const h = await harness({
    path: "/",
    permissions: ["fire_and_forget"],
    listSessions: [],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== "/api/turn") return undefined;
      const turn = JSON.parse(String(init?.body)) as { text: string; fireAndForget?: boolean };
      fired[turn.text] = turn.fireAndForget === true;
      if (turn.text === "this one fails") return Response.json({ error: "down" }, { status: 500 });
      if (turn.fireAndForget) return Response.json({ status: "queued", runId: "run-1" });
      return Response.json({ error: "stopped by the test" }, { status: 500 });
    },
  });
  const newChatRow = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>(".new-chat-nav .navrow")!;
  const newChat = async (): Promise<void> => {
    newChatRow().dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle(() => document.querySelector(".send-btn") !== null);
  };
  const quickFire = async (text: string): Promise<void> => {
    newChatRow().dispatchEvent(new window.MouseEvent("click", { bubbles: true, metaKey: true }));
    const input = document.querySelector<HTMLTextAreaElement>(".quick-fire textarea")!;
    input.value = text;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    assert.equal(document.querySelector(".quick-fire"), null);
    assert.equal(document.querySelector(".fire-sent")?.textContent?.trim(), "Sent");
    await settle(() => text in fired);
  };
  const send = async (text: string, metaKey: boolean): Promise<void> => {
    const input = h.visibleConversation().state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = text;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, metaKey }),
    );
    await settle(() => text in fired);
  };
  try {
    h.releaseSessions();
    await h.boot();

    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    assert.equal(newChatRow().getAttribute("aria-label"), "Fire and forget");
    window.dispatchEvent(new window.KeyboardEvent("keyup", { key: "Meta" }));
    await quickFire("ship the fix");
    await quickFire("this one fails");
    await settle(() => document.querySelector(".quick-fire") !== null);
    assert.equal(document.querySelector<HTMLTextAreaElement>(".quick-fire textarea")?.value, "this one fails");
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    await newChat();
    assert.notEqual(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    document.querySelectorAll(".fire-sent").forEach((chip) => chip.remove());
    await send("ship the other fix", true);
    await settle(() => document.querySelector(".fire-sent") !== null);
    assert.doesNotMatch(h.mainText(), /ship the other fix/);

    await newChat();
    await send("just chatting", false);
    assert.deepEqual(
      { popover: fired["ship the fix"], cmdEnter: fired["ship the other fix"], plain: fired["just chatting"] },
      { popover: true, cmdEnter: true, plain: false },
    );
  } finally {
    await h.close();
  }
});

test("without the fire_and_forget permission, Cmd does nothing special and the menu has no entry", async () => {
  const h = await harness({ path: "/", listSessions: [] });
  try {
    h.releaseSessions();
    await h.boot();
    const row = document.querySelector<HTMLButtonElement>(".new-chat-nav .navrow")!;
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    assert.notEqual(row.getAttribute("aria-label"), "Fire and forget");
    row.dispatchEvent(new window.MouseEvent("click", { bubbles: true, metaKey: true }));
    assert.equal(document.querySelector(".quick-fire"), null);
    assert.doesNotMatch(document.querySelector(".new-chat-nav .menu-popover")!.textContent!, /Fire and forget/);
  } finally {
    await h.close();
  }
});

test("Cmd+Enter in a chat that already has messages hands it off and archives it", async () => {
  const session = { ...SESSION, threadRef: `web:tester:${crypto.randomUUID()}`, type: "dm" as const, createdAt: 1 };
  const posts: Record<string, { threadRef?: string; fireAndForget?: boolean; archived?: boolean }> = {};
  const h = await harness({
    path: `/s/${session.id}`,
    session,
    permissions: ["fire_and_forget"],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (init?.method !== "POST" || ![`/api/turn`, `/api/sessions/${session.id}`].includes(path)) return undefined;
      posts[path] = JSON.parse(String(init.body));
      return Response.json(path === "/api/turn" ? { status: "queued" } : { session });
    },
  });
  try {
    await h.boot();
    await settle(() => document.querySelector(".send-btn") !== null);
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    assert.equal(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    const input = h.visibleConversation().state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "ship it";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, metaKey: true }));
    await settle(() => `/api/sessions/${session.id}` in posts);
    assert.deepEqual(posts["/api/turn"], { ...posts["/api/turn"], threadRef: session.threadRef, fireAndForget: true });
    assert.equal(posts[`/api/sessions/${session.id}`]?.archived, true);
    assert.equal(h.visibleConversation().state.sessionId, null, "the person is left on a fresh chat");
  } finally {
    await h.close();
  }
});
