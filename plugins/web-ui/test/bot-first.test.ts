import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";

test("bot-first lists work alongside existing sessions, not their helpers, then routines", async () => {
  const chat = (id: string, parentSessionId?: string) => ({
    id,
    parentSessionId,
    type: "dm",
    scopeId: "personal:tester",
    threadRef: id === "main" ? "web:tester:main:editor" : `web:tester:${id}`,
    createdAt: Date.now(),
    canContinue: true,
    title: id,
    personaId: "editor",
    surface: "web",
  });
  const crew = [chat("review", "main"), chat("helper", "review")];
  let running = true;
  const batches: string[][] = [];
  const env = await browserEnv({
    fetch: async (input) => {
      const path = String(input);
      if (path.startsWith("/api/sessions/tails?")) {
        batches.push(new URL(path, "http://localhost").searchParams.getAll("id").sort());
        return Response.json({ previews: batches.at(-1)!.map((id) => ({ id, preview: [] })) });
      }
      if (path === "/api/sessions/draft" || path === "/api/sessions/review")
        return Response.json({ session: { ...chat(path.split("/").at(-1)!), archived: true } });
      if (path.startsWith("/api/sessions?") && new URL(path, "http://localhost").searchParams.get("bot") === "overview")
        return Response.json({
          sessions: [
            { ...chat("main"), mainChatPreview: "**Latest** result" },
            ...(running ? [{ ...chat("old"), createdAt: 1, working: true, unread: true }] : []),
          ],
          nextCursor: null,
        });
      if (path.startsWith("/api/sessions?") && !path.includes("bot="))
        return Response.json({ sessions: [chat("draft")], nextCursor: "more" });
      if (path === "/api/sessions/main/children") return Response.json({ sessions: crew });
      if (path.startsWith("/api/sessions/main?")) return Response.json({ items: [] });
      if (path.startsWith("/api/runtime-config")) return Response.json(null);
      return Response.json({ contexts: [], sessions: [], meetings: [], approvals: [] });
    },
  });
  try {
    const shell = await env.vite.ssrLoadModule("/src/shell.ts");
    const sidebar = await env.vite.ssrLoadModule("/src/sessions.ts");
    const { personasState } = await env.vite.ssrLoadModule("/src/shell-state.ts");
    shell.appState.me = { user: "tester", personalScope: "personal:tester", org: "acme", permissions: ["bot-first"] };
    shell.mountShell();
    personasState.list = [
      {
        id: "editor",
        name: "Editor",
        role: "owner",
        crons: [{ id: "weekly", title: "Weekly check", enabled: false, schedule: { everyMs: 604800000 } }],
      },
    ];
    sidebar.sessionsState.list = [
      { ...chat("main"), subagents: { running: 1, waiting: 0 } },
      { ...chat("draft"), unread: true },
      ...crew,
    ];
    sidebar.sessionsState.openingKey = "main";
    sidebar.renderList();
    await new Promise((resolve) => setTimeout(resolve, 0));
    sidebar.renderList();
    assert.ok(document.querySelector('#bot-rail .unread [aria-label="Open Editor, Working"]'));
    const panel = document.querySelector("#bot-details")!;
    assert.deepEqual(
      [...panel.querySelectorAll("h3")].map((el) => el.textContent),
      ["Sessions", "Routines"],
    );
    assert.deepEqual([...panel.querySelectorAll(".tl")].map((el) => el.textContent?.trim()).sort(), [
      "Weekly check",
      "draft",
      "review",
    ]);
    assert.ok(panel.querySelector(".bot-main-chat.current"));
    assert.deepEqual(batches, [["draft", "review"]]);
    await sidebar.refreshSessions();
    assert.ok(document.querySelector('#bot-rail .unread [aria-label="Open Editor, Working"]'));
    running = false;
    await sidebar.refreshSessions();
    assert.ok(document.querySelector('#bot-rail [aria-label="Open Editor, Idle"]'));
    assert.equal(document.querySelector("#bot-rail .active.unread"), null);
    assert.equal(
      document.querySelector("#bot-rail .active .bot-contact-preview")?.textContent?.trim(),
      "Latest result",
    );
    sidebar.sessionsState.openingKey = "draft";
    sidebar.renderList();
    panel.querySelector<HTMLButtonElement>('[aria-label="Archive review"]')!.click();
    assert.equal(panel.querySelector(".bot-main-chat.current"), null);
    panel.querySelector<HTMLButtonElement>('[aria-label="Archive draft"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(panel.hasAttribute("hidden"), false);
    assert.ok(panel.querySelector(".bot-main-chat.current"));
  } finally {
    await env.close();
  }
});
