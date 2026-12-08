import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, SESSION, settle } from "./deep-link-boot-fixture.ts";

test("Cmd-click New session and the menu entry fire, while Cmd+Enter in a new chat sends normally", async () => {
  const fired: Record<string, boolean> = {};
  const h = await harness({
    path: "/",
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
    assert.equal(document.querySelector(".fire-sent")?.textContent?.trim(), "Sent as fire and forget");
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
    window.dispatchEvent(new window.MouseEvent("pointermove"));
    assert.notEqual(newChatRow().getAttribute("aria-label"), "Fire and forget");
    await quickFire("ship the fix");
    await quickFire("this one fails");
    await settle(() => document.querySelector(".quick-fire") !== null);
    assert.equal(document.querySelector<HTMLTextAreaElement>(".quick-fire textarea")?.value, "this one fails");
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    [...document.querySelectorAll<HTMLButtonElement>(".new-chat-nav .menu-option")]
      .find((option) => option.textContent?.trim() === "Fire and forget")!
      .click();
    await settle(() => document.querySelector(".send-btn")?.getAttribute("aria-label") === "Fire and forget");
    document.querySelectorAll(".fire-sent").forEach((chip) => chip.remove());
    await send("ship the other fix", false);
    await settle(() => document.querySelector(".fire-sent") !== null);
    assert.doesNotMatch(h.mainText(), /ship the other fix/);

    await newChat();
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    assert.notEqual(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    await send("just chatting", true);
    window.dispatchEvent(new window.KeyboardEvent("keyup", { key: "Meta" }));
    assert.deepEqual(
      { popover: fired["ship the fix"], menu: fired["ship the other fix"], cmdEnter: fired["just chatting"] },
      { popover: true, menu: true, cmdEnter: false },
    );
  } finally {
    await h.close();
  }
});

test("while impersonating, Cmd does nothing special and the menu has no entry", async () => {
  const h = await harness({
    path: "/",
    listSessions: [],
    api: (path) =>
      path === "/me"
        ? Response.json({ user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy: "admin" })
        : undefined,
  });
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

test("Cmd+Enter in a chat that already has messages sends a normal turn and stays in the chat", async () => {
  const session = { ...SESSION, type: "dm" as const, surface: "web", createdAt: 1 };
  let turn: { threadRef?: string; fireAndForget?: boolean } = {};
  const h = await harness({
    path: `/s/${session.id}`,
    session,
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== "/api/turn") return undefined;
      turn = JSON.parse(String(init?.body));
      return Response.json({ status: "queued" });
    },
  });
  try {
    await h.boot();
    await settle(() => document.querySelector(".send-btn") !== null);
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    assert.notEqual(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    const input = h.visibleConversation().state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "ship it";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, metaKey: true }));
    await settle(() => turn.threadRef !== undefined);
    assert.deepEqual([turn.threadRef, turn.fireAndForget], [session.threadRef, undefined]);
    assert.equal(h.visibleConversation().state.sessionId, session.id);
  } finally {
    await h.close();
  }
});
