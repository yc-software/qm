import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";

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

test("fire and forget shows Sent at once, and a failed send brings the draft back", async () => {
  const pending: Array<(response: Response) => void> = [];
  const h = await harness({
    path: "/",
    permissions: ["fire_and_forget"],
    listSessions: [],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path !== "/api/turn") return undefined;
      if (!(JSON.parse(String(init?.body)) as { fireAndForget?: boolean }).fireAndForget) {
        return Response.json({ error: "stopped by the test" }, { status: 500 });
      }
      return new Promise<Response>((resolve) => pending.push(resolve));
    },
  });
  const quickFire = (text: string): void => {
    const row = document.querySelector<HTMLButtonElement>(".new-chat-nav .navrow")!;
    row.dispatchEvent(new window.MouseEvent("click", { bubbles: true, metaKey: true }));
    const input = document.querySelector<HTMLTextAreaElement>(".quick-fire textarea")!;
    input.value = text;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  try {
    h.releaseSessions();
    await h.boot();

    quickFire("ship the fix");
    assert.equal(document.querySelector(".fire-sent")?.textContent?.trim(), "Sent");
    assert.equal(document.querySelector(".quick-fire"), null);
    await settle(() => pending.length === 1);
    pending.shift()!(Response.json({ status: "queued", runId: "run-1" }));

    document.querySelectorAll(".fire-sent").forEach((chip) => chip.remove());
    quickFire("this one fails");
    assert.notEqual(document.querySelector(".fire-sent"), null);
    await settle(() => pending.length === 1);
    pending.shift()!(Response.json({ error: "down" }, { status: 500 }));
    await settle(() => document.querySelector<HTMLTextAreaElement>(".quick-fire textarea")?.value === "this one fails");
    assert.equal(document.querySelector(".fire-sent"), null);
  } finally {
    await h.close();
  }
});
