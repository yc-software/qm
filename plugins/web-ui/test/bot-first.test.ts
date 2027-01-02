import assert from "node:assert/strict";
import test from "node:test";
import type { CoreSession } from "../src/core-bridge.ts";
import { browserEnv } from "./browser-env.ts";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";

test("bot-first shows each bot's last reply, lists the main chat's work with the bot's other sessions and folds live routines", async () => {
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
            { ...chat("main"), replyPreview: "**Latest** result" },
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
    const viewport = Object.assign(new env.dom.window.EventTarget(), { matches: false });
    Object.defineProperty(window, "matchMedia", { value: () => viewport });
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
        description: "Edits drafts",
        crons: [
          { id: "weekly", title: "Weekly check", enabled: true, schedule: { everyMs: 604800000 } },
          { id: "paused", title: "Paused check", enabled: false, schedule: { everyMs: 604800000 } },
        ],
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
    assert.ok(document.querySelector("#bot-rail .unread .bot-contact-bottom .unread-dot"));
    assert.equal(document.querySelector("#bot-rail .working-mark"), null);
    const panel = document.querySelector("#bot-details")!;
    const titles = (within: string) => [...panel.querySelectorAll(`${within} .tl`)].map((el) => el.textContent?.trim());
    assert.deepEqual(titles(".bot-details-section").sort(), ["draft", "review"]);
    assert.equal(document.querySelector("#bot-rail .bot-contact-preview"), null);
    panel.querySelector<HTMLButtonElement>(".archived-toggle")!.click();
    assert.deepEqual(titles(".archived-toggle ~ .session-row"), ["Weekly check"]);
    assert.ok(panel.querySelector(".bot-main-chat.current"));
    assert.deepEqual(batches, [["draft", "review"]]);
    await sidebar.refreshSessions();
    assert.ok(document.querySelector('#bot-rail .unread [aria-label="Open Editor, Working"]'));
    running = false;
    await sidebar.refreshSessions();
    assert.ok(document.querySelector('#bot-rail [aria-label="Open Editor, On watch"]'));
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
    document.querySelector<HTMLButtonElement>('.sidebar-toggle[aria-label="Hide bots"]')!.click();
    viewport.matches = true;
    viewport.dispatchEvent(Object.assign(new env.dom.window.Event("change"), { matches: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(document.querySelector(".mobile-menu-btn")?.ariaLabel, "Show sidebar");
  } finally {
    await env.close();
  }
});

test("the bot stays open while a session loads and after the session in view is archived", async () => {
  const main = { ...SESSION, id: "main", threadRef: "web:tester:main:personal", type: "dm", title: "Main chat" };
  const draft = { ...SESSION, id: "draft", threadRef: "web:tester:draft", type: "dm", title: "draft" };
  const h = await harness({
    path: "/",
    permissions: ["bot-first"],
    listSessions: [main, draft],
    session: draft as CoreSession,
    holdTranscript: true,
    api: (path, init) =>
      path === "/api/sessions/draft" && init?.method === "POST"
        ? Response.json({ session: { ...draft, archived: true } })
        : undefined,
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const panel = document.querySelector<HTMLElement>("#bot-details")!;
    await h.openSession(main as CoreSession);
    const loading = h.openSession(draft as CoreSession);
    await settle(() => h.sessionsState.openingKey === "draft");
    assert.equal(panel.hidden, false);
    assert.equal(document.querySelector("#main .split-pane-title-text")?.textContent?.trim(), "draft");
    assert.ok(document.querySelector("#main .pane-bot"));
    h.releaseTranscript();
    await loading;
    const archive = () => panel.querySelector<HTMLButtonElement>('[aria-label="Archive draft"]');
    await settle(() => !panel.hidden && archive() !== null);
    assert.equal(panel.querySelector(".bot-main-chat.current"), null);
    archive()!.click();
    await settle(() => panel.querySelector(".bot-main-chat.current") !== null);
    assert.equal(panel.hidden, false);
    assert.ok(panel.querySelector(".bot-main-chat.current"));
    assert.equal(h.visibleConversation().state.sessionId, "main");
    assert.equal(archive(), null);
  } finally {
    await h.close();
  }
});

test("the top bar centers the session's bot, which shows and hides its details, where the plus starts a session with it", async () => {
  const main = { ...SESSION, id: "main", threadRef: "web:tester:main:personal", type: "dm", title: "Main chat" };
  const draft = { ...SESSION, id: "draft", threadRef: "web:tester:draft", type: "dm", title: "draft", personaId: "ed" };
  const kid = { ...SESSION, id: "kid", threadRef: "web:tester:kid", type: "dm", title: "kid", parentSessionId: "main" };
  const fresh = { ...SESSION, id: "fresh", threadRef: "web:tester:fresh", type: "dm", title: "fresh" };
  const h = await harness({
    path: "/",
    permissions: ["bot-first"],
    listSessions: [main, draft, kid],
    session: draft as CoreSession,
    api: (path, init) => {
      if (path === "/api/sessions" && init?.method === "POST") {
        started.push(JSON.parse(String(init.body)).mainChatBot);
        const id = `fresh${started.length}`;
        return Response.json({ session: { ...fresh, id, threadRef: `web:tester:${id}` } });
      }
      if (path.endsWith("/persona")) return Response.json({ persona: worn.push([path, String(init?.body)]) && null });
      if (path === "/api/sessions/main/clear") return Response.json({ cleared: (cleared = true) });
      if (cleared && path.startsWith("/api/sessions/main?")) reloaded = true;
      return path === "/api/personas"
        ? Response.json({ personas: [{ id: "ed", name: "Editor", role: "owner", description: "", crons: [] }] })
        : undefined;
    },
  });
  let cleared = false;
  let reloaded = false;
  const started: unknown[] = [];
  const worn: unknown[] = [];
  const action = (label: string) => document.querySelector<HTMLButtonElement>(`#main [aria-label="${label}"]`);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const panel = document.querySelector<HTMLElement>("#bot-details")!;
    const centered = () => document.querySelector<HTMLButtonElement>("#main .pane-bot");
    await h.openSession(main as CoreSession);
    await settle(() => centered() !== null);
    assert.equal(document.querySelector("#main .split-pane-title-text"), null);
    assert.equal(action("Archive session"), null);
    action("Clear chat")!.click();
    await settle(() => reloaded);
    assert.equal(reloaded, true);
    assert.equal(centered()!.getAttribute("aria-expanded"), "true");
    centered()!.click();
    await settle(() => panel.hidden === true);
    assert.equal(panel.hidden, true);
    assert.equal(centered()!.getAttribute("aria-expanded"), "false");
    await h.openSession(kid as CoreSession);
    await settle(() => document.querySelector("#main .split-pane-title-text")?.textContent === "kid");
    assert.equal(document.querySelector("#main .split-pane-parent"), null);
    assert.deepEqual([action("Clear chat"), !action("Archive session")], [null, false]);
    await h.openSession(draft as CoreSession);
    await settle(() => centered()?.textContent?.trim() === "Editor");
    assert.equal(centered()?.textContent?.trim(), "Editor");
    assert.equal(document.querySelector("#main .session-persona-badge"), null);
    assert.equal(panel.hidden, true);
    centered()!.click();
    await settle(() => !panel.hidden);
    assert.equal(panel.querySelector(".bot-details-name")?.textContent?.trim(), "Editor");
    const plus = () => panel.querySelector<HTMLButtonElement>('[aria-label^="New session with"]')!;
    const current = (id: string) => panel.querySelector(`.session-row.active[data-session-id="${id}"]`);
    plus().click();
    assert.deepEqual([plus().disabled, panel.querySelector(".bot-main-chat.current")], [true, null]);
    await settle(() => current("fresh1") !== null);
    assert.ok(current("fresh1"));
    assert.equal(centered()?.textContent?.trim(), "Editor");
    await h.openSession(main as CoreSession);
    await settle(() => panel.querySelector(".bot-main-chat.current") !== null);
    plus().click();
    await settle(() => current("fresh2") !== null);
    assert.ok(current("fresh2"));
    assert.deepEqual(started, [undefined, undefined]);
    assert.deepEqual(worn, [["/api/sessions/fresh1/persona", '{"personaId":"ed"}']]);
  } finally {
    await h.close();
  }
});

test("a session dragged from a bot's panel onto another bot moves there, and onto the personal bot leaves its bot", async () => {
  const main = {
    ...SESSION,
    id: "main",
    threadRef: "web:tester:main:ed",
    type: "dm",
    title: "Main chat",
    personaId: "ed",
  };
  const draft = { ...SESSION, id: "draft", threadRef: "web:tester:draft", type: "dm", title: "draft", personaId: "ed" };
  const moves: unknown[] = [];
  const bots = [
    { id: "ed", name: "Editor", role: "owner", description: "", crons: [] },
    { id: "wr", name: "Writer", role: "owner", description: "", crons: [] },
  ];
  const h = await harness({
    path: "/",
    permissions: ["bot-first"],
    listSessions: [main, draft],
    session: draft as CoreSession,
    api: (path, init) => {
      if (path === "/api/personas") return Response.json({ personas: bots });
      if (init?.method !== "PUT" || !path.endsWith("/persona")) return undefined;
      moves.push([path, JSON.parse(String(init.body)).personaId]);
      return Response.json({ persona: null });
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await h.openSession(draft as CoreSession);
    const panel = document.querySelector<HTMLElement>("#bot-details")!;
    const shown = () => panel.querySelector(".bot-details-name")?.textContent?.trim();
    const row = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"] a.session`);
    const contacts = () => [...document.querySelectorAll<HTMLElement>("#bot-rail .bot-contact-head")];
    const contact = (name: string) => contacts().find((el) => el.querySelector(`[aria-label^="Open ${name},"]`))!;
    const transfer = { types: [] as string[], setData: (type: string) => transfer.types.push(type) };
    const fire = (el: Element, type: string) => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { dataTransfer: transfer });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await settle(() => shown() === "Editor" && row("draft") !== null);
    assert.equal(row("draft")!.getAttribute("draggable"), "true");
    fire(row("draft")!, "dragstart");
    assert.equal(fire(contact("Editor"), "dragover"), false);
    fire(document.querySelector("#bot-rail .archived-toggle")!, "dragenter");
    await settle(() => Boolean(contact("Writer")));
    assert.equal(fire(contact("Writer"), "dragover"), true);
    assert.ok(contact("Writer").classList.contains("session-drop-over"));
    fire(contact("Writer"), "drop");
    await settle(() => shown() === "Writer");
    assert.equal(shown(), "Writer");
    assert.equal(document.querySelector("#main .pane-bot")?.textContent?.trim(), "Writer");
    assert.ok(panel.querySelector('[data-session-id="draft"]'));
    assert.equal(document.querySelector(".session-drop-over"), null);
    fire(row("draft")!, "dragstart");
    fire(contacts()[0]!, "drop");
    await settle(() => moves.length === 2);
    assert.deepEqual(moves, [
      ["/api/sessions/draft/persona", "wr"],
      ["/api/sessions/draft/persona", null],
    ]);
    assert.notEqual(shown(), "Writer");
    assert.ok(panel.querySelector('[data-session-id="draft"]'));
  } finally {
    await h.close();
  }
});

test("hovering New session in the bots layout offers only Hidden chat and Fire and forget", async () => {
  const h = await harness({
    path: "/",
    listSessions: [],
    api: (path) =>
      path === "/me"
        ? Response.json({ user: "tester", personalScope: "personal:tester", org: "test", permissions: ["bot-first"] })
        : undefined,
  });
  try {
    h.releaseSessions();
    await h.boot();
    const nav = document.querySelector<HTMLElement>(".new-chat-nav")!;
    const menu = nav.querySelector<HTMLElement>(".menu-popover")!;
    const hover = (type: string) => nav.dispatchEvent(new window.PointerEvent(type, { pointerType: "mouse" }));
    hover("pointerenter");
    assert.equal(menu.hidden, false);
    const options = [...menu.querySelectorAll<HTMLButtonElement>("button")];
    assert.deepEqual(
      options.map((option) => option.textContent?.trim()),
      ["Hidden chat", "Fire and forget"],
    );
    hover("pointerleave");
    assert.equal(menu.hidden, true);
    hover("pointerenter");
    options[0]!.click();
    assert.equal(menu.hidden, true);
    await settle(() => /Not saved to history/.test(h.mainText()));
  } finally {
    await h.close();
  }
});
