import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";

const project = {
  id: "p1",
  name: "Launch",
  ownerId: "tester",
  memberIds: ["tester"],
  scopeId: "group:web-project-p1",
  members: [{ principalId: "tester", displayName: "Tester" }],
};
const josh = { principalId: "josh", scopeId: "personal:josh", displayName: "Josh Smith", type: "internal" };
const session = {
  id: "sess-project",
  threadRef: "web:tester:project",
  scopeId: project.scopeId,
  title: "Plan",
  type: "group" as const,
  createdAt: 1,
  canContinue: true,
};

test("a colleague picked with @ joins the project when the message is sent, unless declined", async () => {
  const added: unknown[] = [];
  const h = await harness({
    path: "/",
    session,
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
      if (path !== "/api/projects/p1/members") return undefined;
      added.push(JSON.parse(String(init?.body)));
      return Response.json({
        project: { ...project, memberIds: ["tester", "josh"], members: [...project.members, josh] },
      });
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();
    await h.openSession(session);
    await settle(() => Boolean(document.querySelector(".composer-input:not(:disabled)")));
    const input = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>(".composer-input")!;
    const pick = async (): Promise<void> => {
      input().value = "@jo";
      input().setSelectionRange(3, 3);
      input().dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText" }));
      await settle(() => Boolean(document.querySelector(".mention-completion [role=option]")));
      input().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await settle(() => Boolean(document.querySelector(".mention-add")));
    };
    await pick();
    assert.equal(input().value, "@Josh Smith ");
    assert.match(
      document.querySelector(".mention-add")!.textContent!.replace(/\s+/g, " "),
      /Sending adds JS Josh Smith to Launch\. They'll see all of its chats\./,
    );
    document.querySelector<HTMLButtonElement>('.mention-add [aria-label="Don\'t add Josh Smith"]')!.click();
    await settle(() => !document.querySelector(".mention-add"));
    assert.equal(document.querySelector(".mention-add"), null);
    assert.equal(input().value, "@Josh Smith ");

    await h.openSession({ ...session, id: "", threadRef: "web:tester:other" });
    await h.openSession(session);
    await settle(() => Boolean(document.querySelector(".composer-input:not(:disabled)")));
    await pick();
    document.querySelector("form.composer-wrap")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settle(() => added.length === 1);
    assert.deepEqual(added, [{ memberId: "josh" }]);
    await settle(() => !document.querySelector(".mention-add"));
    assert.equal(document.querySelector(".mention-add"), null);
  } finally {
    await h.close();
  }
});
