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
const shared = { ...project, id: "p9", name: SESSION.title, scopeId: "group:web-project-p9" };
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
const fork = { ...inProject, id: "sess-fork", threadRef: "web:tester:fork", scopeId: shared.scopeId };

test("a colleague picked with @ is added to the chat when the message is sent", async (t) => {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const h = await harness({
    path: "/",
    session: inProject,
    contexts: [
      { scopeId: project.scopeId, kind: "group", name: project.name, sessionCount: 1, lastActivityAt: null, project },
    ],
    api: (path, init) => {
      if (path.startsWith("/api/runtime-config"))
        return Response.json({
          ...runtimeConfig,
          scopeId: new URL(path, "http://localhost").searchParams.get("scopeId") ?? runtimeConfig.scopeId,
        });
      if (path.startsWith("/api/directory/resolve")) return Response.json({ matches: [josh] });
      for (const session of [personal, fork])
        if (path.startsWith(`/api/sessions/${session.id}`) && init?.method !== "POST")
          return Response.json({ session, items: [], approvals: [] });
      if (init?.method !== "POST" || path.endsWith("/next-prompt")) return undefined;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (!body.proactiveOpener) posts.push({ path, body });
      if (path === "/api/projects/p1/members")
        return Response.json({
          project: { ...project, memberIds: ["tester", "josh"], members: [...project.members, josh] },
        });
      if (path === "/api/projects" || path === "/api/projects/p9/members") return Response.json({ project: shared });
      if (path === "/api/sessions/sess-deep/fork") return Response.json({ session: fork, items: [] });
      return undefined;
    },
  });
  const input = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".composer-input")!;
  const strip = (): string | undefined => document.querySelector(".mention-add")?.textContent?.replace(/\s+/g, " ");
  const pick = async (): Promise<void> => {
    await settle(() => Boolean(document.querySelector(".composer-input:not(:disabled)")));
    input().value = "@jo";
    input().setSelectionRange(3, 3);
    input().dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText" }));
    await settle(() => Boolean(document.querySelector(".mention-completion [role=option]")));
    input().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(() => Boolean(strip()));
  };
  const sendAndSettle = async (): Promise<void> => {
    const turns = posts.filter((post) => post.path === "/api/turn").length;
    document.querySelector("form.composer-wrap")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle(() => {
      const { agent, pendingSend } = h.visibleConversation().state;
      const sent = posts.filter((post) => post.path === "/api/turn").length > turns;
      return sent && agent?.state.isStreaming === false && pendingSend === null;
    });
  };
  try {
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();

    await t.test("in a project chat they join the project, unless declined", async () => {
      await h.openSession(inProject);
      await pick();
      assert.equal(input().value, "@Josh Smith ");
      assert.equal(strip()!.trim(), "Sending adds JS Josh Smith to Launch. They'll see all of its chats.");
      document.querySelector<HTMLButtonElement>('.mention-add [aria-label="Don\'t add Josh Smith"]')!.click();
      await settle(() => !strip());
      assert.equal(strip(), undefined);
      assert.equal(input().value, "@Josh Smith ");
      assert.equal(document.activeElement, input());

      await h.openSession({ ...inProject, id: "", threadRef: "web:tester:other" });
      await h.openSession(inProject);
      await pick();
      posts.length = 0;
      await sendAndSettle();
      assert.deepEqual(
        posts.map((post) => [post.path, post.body.threadRef ?? post.body]),
        [
          ["/api/projects/p1/members", { memberId: "josh" }],
          ["/api/turn", inProject.threadRef],
        ],
      );
      assert.equal(strip(), undefined);
    });

    await t.test("in a private chat the message is sent in a shared copy", async () => {
      await h.openSession(personal);
      await pick();
      assert.equal(
        strip()!.trim(),
        "Sending adds JS Josh Smith to a copy of this chat in a new shared project. Your original stays private.",
      );
      posts.length = 0;
      await sendAndSettle();
      assert.deepEqual(
        posts.map((post) => [post.path, post.body.threadRef ?? post.body]),
        [
          ["/api/projects", { name: SESSION.title }],
          ["/api/projects/p9/members", { memberId: "josh" }],
          ["/api/sessions/sess-deep/fork", { projectId: "p9" }],
          ["/api/turn", fork.threadRef],
        ],
      );
      assert.equal(posts.at(-1)!.body.text, "@Josh Smith");
      assert.equal(input().value, "");
    });
  } finally {
    await h.close();
  }
});
