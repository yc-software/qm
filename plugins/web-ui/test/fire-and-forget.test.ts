import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";

test("Cmd-click New session fires from a popover and Cmd+Enter fires an ordinary chat", async () => {
  const fired: Record<string, boolean> = {};
  const h = await harness({
    path: "/",
    listSessions: [],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== "/api/turn") return undefined;
      const turn = JSON.parse(String(init?.body)) as { text: string; fireAndForget?: boolean };
      fired[turn.text] = turn.fireAndForget === true;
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
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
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

    await quickFire("ship the fix");

    await newChat();
    assert.notEqual(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    await send("ship the other fix", true);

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
