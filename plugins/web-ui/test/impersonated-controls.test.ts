import assert from "node:assert/strict";
import test from "node:test";
import { item } from "./item-fixture.ts";
import { harness, runtimeConfig, SESSION, settle } from "./deep-link-boot-fixture.ts";

for (const connected of [true, false])
  test(`impersonating shows ${connected ? "what is connected" : "that nothing is connected"} without controls`, async () => {
    const writes: string[] = [];
    const h = await harness({
      path: "/settings/connections?connect=gmail",
      api: (asked, init) => {
        if ((init?.method ?? "GET") !== "GET") writes.push(asked);
        if (asked === "/me")
          return Response.json({
            user: "tester",
            personalScope: "personal:tester",
            org: "test",
            permissions: ["auto-pilot"],
            impersonatedBy: "admin",
          });
        if (asked.startsWith("/api/composio/slack"))
          return Response.json({ connected, workspaceInstalled: true, user: "ada", workspace: "Acme" });
        if (asked.startsWith("/api/composio/connections"))
          return Response.json({
            items: connected
              ? [
                  { id: "ca_1", toolkit: "gmail", displayName: "ada@example.com", missingScopes: [] },
                  { id: "ca_2", toolkit: "github", missingScopes: ["repo"] },
                ]
              : [],
            nextCursor: null,
          });
        return undefined;
      },
    });
    const pane = () => (document.querySelector(".settings-connections")?.textContent ?? "").split(/\s+/).join(" ");
    try {
      h.releaseSessions();
      await h.boot();
      const last = connected ? "Needs new permissions" : "No other connected apps to show.";
      await settle(() => pane().includes(last) && pane().includes("Slack"));
      const shown = connected ? ["ada · Acme", "ada@example.com", last] : ["Slack", "Not connected", last];
      for (const text of shown) assert.ok(pane().includes(text), `${text} in ${pane()}`);
      assert.equal(document.querySelector(".settings-connections :is(button, a, input)"), null);
      assert.deepEqual(writes, []);
      h.switchView("settings");
      history.replaceState(null, "", "/settings");
      window.dispatchEvent(new window.PopStateEvent("popstate"));
      await settle(() => document.querySelector(".settings-page-general, [id=approvals]") !== null);
      assert.ok(document.querySelector("[id=approvals]"));
      assert.equal(document.querySelector('qm-personal-tokens, [aria-label="Full autonomy"]'), null);
    } finally {
      await h.close();
    }
  });

test("impersonating leaves refused controls out of a chat", async () => {
  const path = `/s/${SESSION.id}`;
  const me = { user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy: "admin" };
  const writes: string[] = [];
  const h = await harness({
    path,
    listSessions: [
      { ...SESSION, unread: true },
      { ...SESSION, id: "other", threadRef: "web:tester:other", title: "Other chat" },
      { ...SESSION, id: "kid", threadRef: "kid", title: "Kid", parentSessionId: SESSION.id, working: true },
      {
        ...SESSION,
        id: "side",
        threadRef: "web:tester:side",
        title: "Side",
        forkedFrom: { sessionId: SESSION.id },
        sideChat: { entrySeq: 0, quote: "durable", occurrence: 0 },
      },
    ],
    items: [
      item("UserMessage", {
        seq: 0,
        createdAt: 1,
        text: "Use a durable queue",
        body: { name: "Ada", speakerId: "ada@example.com" },
      }),
    ],
    approvals: () => [{ requestId: "a-1", command: "git push", reason: "ask", subagent: "Kid", blocksInput: false }],
    api: (asked, init) => {
      if ((init?.method ?? "GET") !== "GET") writes.push(asked);
      if (asked === "/me") return Response.json(me);
      if (asked.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (asked.startsWith("/api/runs/active"))
        return Response.json({ runId: null, queued: [{ runId: "q-1", text: "Then deploy" }] });
      if (asked.endsWith("/members")) return Response.json({ chat: { members: [], canAdd: true, canRemove: true } });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => document.querySelector(".composer-approval-panel") !== null);
    assert.ok(document.querySelector(".composer-approval-panel"));
    assert.doesNotMatch(document.body.textContent ?? "", /while impersonating/);
    assert.equal(
      document.querySelector("textarea, .send-btn, .msg-fork, qm-slack-account, qm-onboarding-welcome"),
      null,
    );
    assert.ok(!h.requests.some((asked) => asked.startsWith("/api/composio")));
    assert.deepEqual(writes, []);
    assert.equal(document.querySelector(".session-archive-btn, .split-tab-archive"), null);
    const row = document.querySelector<HTMLElement>(".session-row a.session");
    row?.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    assert.equal(document.querySelector(".multi-select-bar"), null);
    assert.equal(document.querySelector('.members-button[aria-label*="add people"]'), null);
    await settle(() => document.querySelector(".ac-card") !== null);
    assert.equal(document.querySelector(".ac-card button"), null);
    const chat = h.visibleConversation();
    assert.equal(chat.composer.keyboardApproval(), null);
    chat.composer.state.error = "Could not load it.";
    chat.drawActiveChat();
    assert.equal(document.querySelector(".composer-error")?.textContent, "Could not load it.");
    await settle(() => document.querySelector(".queued-chip, .side-chat-marker") !== null);
    assert.match(document.querySelector(".chat-bottom-dock .subagent-row")?.textContent ?? "", /Kid/);
    assert.ok(document.querySelector(".message-stack.group-chat"));
    assert.match(document.querySelector(".queued-chip")?.textContent ?? "", /Then deploy/);
    assert.equal(document.querySelector(".subagent-row-action, .queued-chip button"), null);
    document.querySelector<HTMLButtonElement>(".side-chat-marker")!.click();
    await settle(() => document.querySelector(".side-chat-panel .composer-wrap") !== null);
    assert.ok(document.querySelector(".side-chat-panel .composer-wrap"));
    assert.equal(document.querySelector(".side-chat-panel textarea"), null);
    assert.equal(
      document.querySelector<HTMLButtonElement>('.side-chat-panel [aria-label="Open as session"]')?.disabled,
      true,
    );
    assert.deepEqual(writes, []);
    const hover = new window.MouseEvent("pointermove", { bubbles: true });
    Object.defineProperty(hover, "pointerType", { value: "mouse" });
    document.querySelector('.session-row a[href$="/other"]')?.dispatchEvent(hover);
    await settle(() => document.querySelector(".chat-peek-card") !== null);
    assert.ok(document.querySelector(".chat-peek-card"));
  } finally {
    await h.close();
  }
});

for (const impersonatedBy of ["admin", undefined])
  test(`the inbox ${impersonatedBy ? "is view-only while impersonating" : "keeps its controls for its owner"}`, async () => {
    const entry = {
      id: "i-1",
      loopId: "email",
      dedupeKey: "t-1",
      state: "held",
      source: "gmail",
      sourcePayload: {
        title: "Launch plan",
        from: "Ada",
        snippet: "Can you review?",
        images: ["https://x.test/a.png"],
      },
      proposal: { data: { body: "Will do." }, by: "agent", at: 1 },
      thread: [],
      updatedAt: 1,
    };
    const loop = { id: "email", name: "Email", source: "gmail", sources: ["gmail"], count: 1, syncCron: null };
    const writes: string[] = [];
    const h = await harness({
      path: "/inbox",
      api: (asked, init) => {
        if ((init?.method ?? "GET") !== "GET") writes.push(asked);
        if (asked === "/me")
          return Response.json({
            user: "tester",
            personalScope: "personal:tester",
            org: "test",
            permissions: ["inbox"],
            impersonatedBy,
          });
        if (asked.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
        if (asked.startsWith("/api/inbox?itemId=")) return Response.json({ item: entry, outputs: [] });
        if (asked.startsWith("/api/inbox?"))
          return Response.json({
            filter: new URL(asked, "http://localhost").searchParams.get("filter") ?? "human",
            selected: [loop],
            available: [{ ...loop, selected: true }],
            items: asked.includes("view=") ? [] : [entry],
            total: 1,
            nextCursor: null,
          });
        if (asked.startsWith("/api/loops/email/items/i-1")) return Response.json({ item: entry, outputs: [] });
        return undefined;
      },
    });
    const offered = (selector: string): number =>
      [...document.querySelectorAll<HTMLButtonElement>(selector)].filter((control) => !control.disabled).length;
    try {
      h.releaseSessions();
      await h.boot();
      await settle(() => document.querySelector(".inbox-item-row") !== null);
      assert.match(document.querySelector(".inbox-item-row")?.textContent ?? "", /Can you review\?/);
      const expected = impersonatedBy ? 0 : 1;
      for (const control of [".inbox-item-dismiss", ".inbox-add-loop", ".inbox-setup-action"])
        assert.equal(offered(control), expected, control);
      const filter = () => document.querySelector(".inbox-email-filter-control .menu-button")?.textContent ?? "";
      document.querySelector<HTMLButtonElement>(".inbox-email-filter-control .menu-option")!.click();
      await settle(() => filter().includes("Everything"));
      assert.equal(filter().includes("Everything"), Boolean(impersonatedBy));
      document.querySelector<HTMLButtonElement>(".inbox-item-row")!.click();
      await settle(() => document.querySelector(".inbox-draft-body") !== null);
      assert.equal(document.querySelector<HTMLTextAreaElement>(".inbox-draft-body")?.value, "Will do.");
      assert.equal(offered(".inbox-draft-body"), expected);
      assert.equal(offered(".inbox-suggest-chip.primary"), expected);
      assert.equal(document.querySelectorAll(".inbox-image").length, expected);
      if (impersonatedBy) assert.deepEqual(writes, []);
      assert.ok(!h.requests.some((asked) => asked.startsWith("/api/inbox/sent")));
    } finally {
      await h.close();
    }
  });

for (const impersonatedBy of ["admin", undefined])
  for (const [status, shown] of [
    ["connected", /Connected to Acme · App A1/],
    ["pending_install", /App created \(A1\)/],
    ["unconnected", impersonatedBy ? /Not connected\./ : /Give this bot its own Slack bot user/],
  ] as const)
    test(`a bot's ${status} Slack app is ${impersonatedBy ? "view-only while impersonating" : "managed by its owner"}`, async () => {
      const persona = {
        id: "p-1",
        name: "Ada",
        description: "",
        instructions: "",
        role: "owner",
        access: [],
        credentials: [],
      };
      const h = await harness({
        path: "/bots/p-1/manage",
        api: (asked) => {
          if (asked === "/me")
            return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy });
          if (asked === "/api/personas") return Response.json({ personas: [persona] });
          if (asked === "/api/personas/p-1/slack") return Response.json({ status, appId: "A1", teamName: "Acme" });
          if (asked === "/api/personas/p-1") return Response.json({ persona });
          return undefined;
        },
      });
      try {
        h.releaseSessions();
        await h.boot();
        const section = () => document.querySelector(".persona-slack-section");
        await settle(() => shown.test(section()?.textContent ?? ""));
        assert.match(section()?.textContent ?? "", shown);
        assert.equal(section()!.querySelector("button") === null, Boolean(impersonatedBy));
      } finally {
        await h.close();
      }
    });
