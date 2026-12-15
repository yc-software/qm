import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";

test("bot-first lists work alongside existing sessions, not their helpers, then routines", async () => {
  const chat = (id: string, parentSessionId?: string) => ({
    id,
    parentSessionId,
    type: "dm",
    scopeId: "personal:tester",
    threadRef: `web:tester:${id}`,
    createdAt: Date.now(),
    title: id,
    personaId: "editor",
    surface: "web",
  });
  const crew = [chat("review", "main"), chat("helper", "review")];
  const env = await browserEnv({
    fetch: async (input) => {
      const path = String(input);
      if (path.startsWith("/api/ui-state?key=bot-first-threads")) return Response.json({ value: { editor: "main" } });
      if (path === "/api/sessions/main/children") return Response.json({ sessions: crew });
      if (path.startsWith("/api/sessions/main?")) return Response.json({ items: [] });
      return Response.json({ contexts: [], sessions: [], meetings: [] });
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
    sidebar.sessionsState.list = [chat("main"), chat("draft"), ...crew];
    sidebar.sessionsState.openingKey = "main";
    sidebar.renderList();
    await new Promise((resolve) => setTimeout(resolve, 0));
    sidebar.renderList();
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
  } finally {
    await env.close();
  }
});
