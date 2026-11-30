import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";

test("Cmd-click New session arms a fire-and-forget chat and Cmd+Enter fires an ordinary one", async () => {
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
  const newChat = async (metaKey: boolean): Promise<void> => {
    const button = document.querySelector<HTMLButtonElement>(".new-chat-nav .navrow")!;
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, metaKey }));
    await settle(() => document.querySelector(".send-btn") !== null);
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

    const newChatRow = (): string | null | undefined =>
      document.querySelector(".new-chat-nav .navrow")?.getAttribute("aria-label");
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
    assert.equal(newChatRow(), "Fire and forget");
    window.dispatchEvent(new window.KeyboardEvent("keyup", { key: "Meta" }));
    assert.notEqual(newChatRow(), "Fire and forget");

    await newChat(true);
    assert.equal(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    await send("ship the fix", false);

    await newChat(false);
    assert.notEqual(document.querySelector(".send-btn")?.getAttribute("aria-label"), "Fire and forget");
    await send("ship the other fix", true);

    await newChat(false);
    await send("just chatting", false);
    assert.deepEqual(
      { armed: fired["ship the fix"], cmdEnter: fired["ship the other fix"], plain: fired["just chatting"] },
      { armed: true, cmdEnter: true, plain: false },
    );
  } finally {
    await h.close();
  }
});
