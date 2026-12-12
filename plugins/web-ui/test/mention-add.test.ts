import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle, SESSION } from "./deep-link-boot-fixture.ts";

const groupScope = "group:G1";
const tester = { principalId: "tester", displayName: "Tester", owner: true };
const josh = { principalId: "josh", scopeId: "personal:josh", displayName: "Josh Smith", type: "internal" };
const maya = {
  principalId: "maya@acme.example",
  scopeId: "personal:maya",
  displayName: "Maya Ortiz",
  type: "internal",
};
const inGroup = {
  id: "sess-group",
  threadRef: "web:tester:group",
  scopeId: groupScope,
  title: "Plan",
  type: "group" as const,
  createdAt: 1,
  canContinue: true,
};
const personal = { ...SESSION, type: "dm" as const, createdAt: 1 };
const started = { ...personal, id: "sess-new", threadRef: "web:tester:new", title: "" };

test("a colleague picked with @ is added to the chat when the message is sent", async (t) => {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  let starting = Promise.resolve();
  const h = await harness({
    path: "/",
    session: personal,
    contexts: [
      { scopeId: SESSION.scopeId, kind: "personal", name: null, sessionCount: 1, lastActivityAt: null },
      {
        scopeId: groupScope,
        kind: "group",
        name: "Launch",
        sessionCount: 1,
        lastActivityAt: null,
        groupMembers: [{ principalId: "alex", displayName: "Alex" }],
      },
    ],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config"))
        return Response.json({
          ...runtimeConfig,
          scopeId: new URL(path, "http://localhost").searchParams.get("scopeId") ?? runtimeConfig.scopeId,
        });
      if (path.startsWith("/api/directory/resolve")) return Response.json({ matches: [josh] });
      if (path.startsWith("/api/directory/suggested")) return Response.json({ matches: [maya] });
      const shared = path.endsWith("/participants");
      const members = init?.method === "POST" ? [tester, josh] : [tester];
      if (shared && path.includes(inGroup.id))
        return Response.json({ chat: { scopeId: groupScope, members, canAdd: false, canRemove: false } });
      for (const session of [personal, started, inGroup])
        if (path.startsWith(`/api/sessions/${session.id}`) && init?.method !== "POST" && !shared)
          return Response.json({ session, items: [], approvals: [] });
      if (init?.method === "POST" && !path.endsWith("/next-prompt")) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (!body.proactiveOpener) posts.push({ path, body });
      }
      if (shared)
        return Response.json({ chat: { scopeId: "group:web:tester:deep", members, canAdd: true, canRemove: true } });
      if (init?.method === "POST" && path === "/api/sessions")
        return starting.then(() => Response.json({ session: started }));
      return undefined;
    },
  });
  const input = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".composer-input")!;
  const dialog = (): HTMLDialogElement | null => document.querySelector<HTMLDialogElement>(".mention-add-dialog");
  const asks = (): string | undefined => dialog()?.textContent?.replace(/\s+/g, " ").trim();
  const options = (): string[] =>
    [...document.querySelectorAll(".mention-completion [role=option]")].map((option) =>
      [".completion-label", ".completion-detail", ".completion-end"]
        .map((part) => option.querySelector(part)?.textContent?.trim() ?? "")
        .join(" | "),
    );
  const type = async (text = "@jo"): Promise<void> => {
    await settle(() => Boolean(document.querySelector(".composer-input:not(:disabled)")));
    input().value = text;
    input().setSelectionRange(text.length, text.length);
    input().dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText" }));
  };
  const pick = async (text?: string): Promise<void> => {
    await type(text);
    await settle(() => options().length > 0);
    input().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  const submit = async (): Promise<void> => {
    posts.length = 0;
    document.querySelector("form.composer-wrap")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle(() => Boolean(dialog()));
  };
  const answer = async (label: string): Promise<void> => {
    [...dialog()!.querySelectorAll("button")].find((button) => button.textContent!.trim() === label)!.click();
    await settle(() => {
      const { agent, pendingSend } = h.visibleConversation().state;
      const sent = posts.some((post) => post.path === "/api/turn");
      return sent && agent?.state.isStreaming === false && pendingSend === null;
    });
  };
  const sent = () => posts.map((post) => [post.path, post.body.threadRef ?? post.body]);
  try {
    const Dialog = document.defaultView!.HTMLDialogElement.prototype;
    Dialog.showModal = function () {
      this.open = true;
    };
    Dialog.close = function () {
      this.open = false;
    };
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();

    await t.test("a bare @ offers the people they talk with most, and Enter picks the first", async () => {
      await h.openSession(personal);
      await settle(() => Boolean(document.querySelector(".members-button")));
      await type("@");
      await settle(() => options().length > 0);
      assert.deepEqual(options(), ["Maya Ortiz | maya | Enter"]);
      await type("@jo");
      await settle(() => options()[0]?.includes("Josh"));
      assert.deepEqual(options(), ["Josh Smith |  | Enter"]);
      await pick("@");
      assert.equal(input().value, "@Maya Ortiz ");
    });

    await t.test("sending asks before adding them: Escape backs out, and they can be left out", async () => {
      await h.openSession(inGroup);
      await h.openSession(personal);
      await settle(() => Boolean(document.querySelector(".members-button")));
      assert.match(document.querySelector(".members-button")?.getAttribute("aria-label") ?? "", /^1 member\./);
      await pick();
      assert.equal(input().value, "@Josh Smith ");
      assert.ok(input().classList.contains("mentioning"));
      assert.equal(document.querySelector(".composer-mention-layer .composer-mention")?.textContent, "@Josh Smith");
      await submit();
      assert.equal(
        asks(),
        "Add Josh Smith to this chat? They will be able to read the whole chat, including earlier messages. Send without adding Add and send",
      );
      assert.equal(document.activeElement?.textContent?.trim(), "Add and send");
      dialog()!.dispatchEvent(new window.Event("cancel", { cancelable: true }));
      assert.equal(dialog(), null);
      assert.deepEqual(sent(), []);
      assert.equal(input().value, "@Josh Smith ");
      assert.equal(document.activeElement, input());

      await submit();
      await answer("Send without adding");
      assert.deepEqual(sent(), [["/api/turn", personal.threadRef]]);
      assert.match(document.querySelector(".members-button")!.getAttribute("aria-label")!, /^1 member\./);
    });

    await t.test("in a private chat they join the same chat", async () => {
      await h.openSession(inGroup);
      await h.openSession(personal);
      await pick();
      await submit();
      await answer("Add and send");
      assert.deepEqual(sent(), [
        ["/api/sessions/sess-deep/participants", { memberIds: ["josh"], audience: ["josh"] }],
        ["/api/turn", personal.threadRef],
      ]);
      assert.equal(posts.at(-1)!.body.text, "<@josh|Josh Smith>");
      assert.equal(dialog(), null);
      assert.match(document.querySelector(".members-button")!.getAttribute("aria-label")!, /^2 members/);
    });

    await t.test("a new chat is started with them in it", async () => {
      h.visibleConversation().newChat();
      await pick();
      await submit();
      assert.match(asks()!, /^Add Josh Smith to this chat\? They will be able to read and reply in this chat\./);
      await answer("Add and send");
      assert.deepEqual(sent(), [
        ["/api/sessions", { scopeId: "personal:tester" }],
        ["/api/sessions/sess-new/participants", { memberIds: ["josh"], audience: ["josh"] }],
        ["/api/turn", started.threadRef],
      ]);
    });

    await t.test("a chat started late leaves what was typed in the next new chat alone", async () => {
      h.visibleConversation().newChat();
      await pick();
      await submit();
      let start!: () => void;
      starting = new Promise((resolve) => (start = resolve));
      const sent = answer("Add and send");
      await settle(() => posts.length > 0);
      h.visibleConversation().newChat();
      await type("Second idea");
      start();
      await sent;
      h.visibleConversation().newChat();
      assert.equal(input().value, "Second idea");
    });

    await t.test("a fixed group chat offers nobody: its people come from the group", async () => {
      await h.openSession(inGroup);
      await settle(() => Boolean(document.querySelector(".members-button")));
      await type();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(document.querySelector(".mention-completion [role=option]"), null);
    });
  } finally {
    await h.close();
  }
});
