import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle, SESSION } from "./deep-link-boot-fixture.ts";

const project = {
  id: "p1",
  name: "Launch",
  ownerId: "tester",
  memberIds: ["tester"],
  scopeId: "group:web-project-p1",
  members: [{ principalId: "tester", displayName: "Tester" }],
};
const tester = { principalId: "tester", displayName: "Tester", owner: true };
const josh = { principalId: "josh", scopeId: "personal:josh", displayName: "Josh Smith", type: "internal" };
const inProject = {
  id: "sess-project",
  threadRef: "web:tester:project",
  scopeId: project.scopeId,
  title: "Plan",
  type: "group" as const,
  createdAt: 1,
  canContinue: true,
};
const personal = { ...SESSION, type: "dm" as const, createdAt: 1 };
const started = { ...personal, id: "sess-new", threadRef: "web:tester:new", title: "" };

test("a colleague picked with @ is added to the chat when the message is sent", async (t) => {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const h = await harness({
    path: "/",
    session: personal,
    contexts: [
      { scopeId: SESSION.scopeId, kind: "personal", name: null, sessionCount: 1, lastActivityAt: null },
      { scopeId: project.scopeId, kind: "group", name: project.name, sessionCount: 1, lastActivityAt: null, project },
    ],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config"))
        return Response.json({
          ...runtimeConfig,
          scopeId: new URL(path, "http://localhost").searchParams.get("scopeId") ?? runtimeConfig.scopeId,
        });
      if (path.startsWith("/api/directory/resolve")) return Response.json({ matches: [josh] });
      const shared = path.endsWith("/participants");
      const members = init?.method === "POST" ? [tester, josh] : [tester];
      if (shared && path.includes(inProject.id))
        return Response.json({ chat: { scopeId: project.scopeId, members, canAdd: false, canRemove: false } });
      for (const session of [personal, started, inProject])
        if (path.startsWith(`/api/sessions/${session.id}`) && init?.method !== "POST" && !shared)
          return Response.json({ session, items: [], approvals: [] });
      if (init?.method === "POST" && !path.endsWith("/next-prompt")) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (!body.proactiveOpener) posts.push({ path, body });
      }
      if (shared)
        return Response.json({ chat: { scopeId: "group:web:tester:deep", members, canAdd: true, canRemove: true } });
      if (init?.method === "POST" && path === "/api/sessions") return Response.json({ session: started });
      return undefined;
    },
  });
  const input = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".composer-input")!;
  const strip = (): string | undefined => document.querySelector(".mention-add")?.textContent?.replace(/\s+/g, " ");
  const type = async (): Promise<void> => {
    await settle(() => Boolean(document.querySelector(".composer-input:not(:disabled)")));
    input().value = "@jo";
    input().setSelectionRange(3, 3);
    input().dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText" }));
  };
  const pick = async (): Promise<void> => {
    await type();
    await settle(() => Boolean(document.querySelector(".mention-completion [role=option]")));
    input().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(() => Boolean(strip()));
  };
  const sendAndSettle = async (): Promise<void> => {
    posts.length = 0;
    document.querySelector("form.composer-wrap")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle(() => {
      const { agent, pendingSend } = h.visibleConversation().state;
      const sent = posts.some((post) => post.path === "/api/turn");
      return sent && agent?.state.isStreaming === false && pendingSend === null;
    });
  };
  const sent = () => posts.map((post) => [post.path, post.body.threadRef ?? post.body]);
  try {
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();

    await t.test("in a private chat they join the same chat, unless declined", async () => {
      await h.openSession(personal);
      await settle(() => Boolean(document.querySelector(".members-button")));
      assert.match(document.querySelector(".members-button")?.getAttribute("aria-label") ?? "", /^1 member\./);
      await pick();
      assert.equal(input().value, "@Josh Smith ");
      assert.equal(
        strip()!.trim(),
        "Sending adds JS Josh Smith to this chat. They will be able to read the whole chat, including earlier messages.",
      );
      document.querySelector<HTMLButtonElement>('.mention-add [aria-label="Don\'t add Josh Smith"]')!.click();
      await settle(() => !strip());
      assert.equal(strip(), undefined);
      assert.equal(document.activeElement, input());

      await h.openSession(inProject);
      await h.openSession(personal);
      await pick();
      await sendAndSettle();
      assert.deepEqual(sent(), [
        ["/api/sessions/sess-deep/participants", { memberIds: ["josh"], audience: ["josh"] }],
        ["/api/turn", personal.threadRef],
      ]);
      assert.equal(posts.at(-1)!.body.text, "@Josh Smith");
      assert.equal(strip(), undefined);
      assert.match(document.querySelector(".members-button")!.getAttribute("aria-label")!, /^2 members/);
    });

    await t.test("a new chat is started with them in it", async () => {
      h.visibleConversation().newChat();
      await pick();
      await sendAndSettle();
      assert.deepEqual(sent(), [
        ["/api/sessions", { scopeId: "personal:tester" }],
        ["/api/sessions/sess-new/participants", { memberIds: ["josh"], audience: ["josh"] }],
        ["/api/turn", started.threadRef],
      ]);
    });

    await t.test("a project chat offers nobody: its people come from the project", async () => {
      await h.openSession(inProject);
      await settle(() => Boolean(document.querySelector(".members-button")));
      await type();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(document.querySelector(".mention-completion [role=option]"), null);
    });
  } finally {
    await h.close();
  }
});
