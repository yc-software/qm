import assert from "node:assert/strict";
import test from "node:test";
import type { CoreSession } from "../src/core-bridge.ts";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

const other = { ...SESSION, id: "sess-other", threadRef: "web:tester:other", title: "Other" };

for (const query of [
  new URLSearchParams({ threadRef: SESSION.threadRef }),
  new URLSearchParams({ surfaceThreadRef: "missing", fallbackThreadRef: SESSION.threadRef, surfaceMessageId: "8" }),
]) {
  test(`the thread link ${query} opens its accessible session`, async (t) => {
    const h = await harness({ path: `/s?${query}`, listSessions: [SESSION] });
    t.after(() => h.close());
    await h.boot();
    assert.equal(h.visibleConversation().state.sessionId, SESSION.id);
    assert.equal(location.pathname, `/s/${SESSION.id}`);
    assert.equal(
      h.requests.filter((path) => path.includes("surfaceMessageId=8")).length,
      query.has("surfaceMessageId") ? 2 : 0,
    );
  });
}

test("a share link paints its conversation from the transcript, without waiting for the session list", async () => {
  const h = await harness({ path: "/s/sess-deep" });
  try {
    await h.boot();
    assert.equal(h.sessionsState.loaded, false, "the sidebar list must still be in flight");
    assert.equal(h.visibleConversation().state.sessionId, SESSION.id, "the linked chat is already mounted");
    assert.deepEqual(
      h.sessionsState.list.map((s) => s.id),
      [SESSION.id],
      "the row the transcript carried seeds the list, so the header has its title",
    );
    assert.match(h.mainText(), /Deep linked chat/);
    assert.equal(
      h.requests.filter((p) => p.startsWith("/api/sessions?")).length,
      1,
      "boot must not stampede the expensive list route",
    );
    assert.equal(
      h.requests.filter((p) => p === `/api/sessions/${SESSION.id}?tailTurns=25`).length,
      1,
      "the pane reuses the prefetched transcript",
    );
    const transcript = h.requests.indexOf(`/api/sessions/${SESSION.id}?tailTurns=25`);
    assert.ok(transcript >= 0, "the transcript is fetched with the tail window");
    assert.ok(transcript < h.requests.indexOf("/me"), "and is in flight before /me is even asked");
    const approvals = h.requests.indexOf(`/api/sessions/${SESSION.id}/approvals`);
    assert.ok(approvals >= 0, "the pending approvals the mount needs are fetched too");
    assert.ok(approvals < h.requests.indexOf("/me"), "…in the same first round trip, not a serial one after it");
    assert.ok(
      h.requests.indexOf("/api/runtime-config") < h.requests.indexOf("/me"),
      "runtime-config rides the same round trip rather than queueing behind /me",
    );
  } finally {
    await h.close();
  }
});

test("a share link whose transcript 404s falls back to the session list", async () => {
  const h = await harness({ path: "/s/sess-deep", transcriptStatus: 404 });
  try {
    const booted = h.boot();
    h.releaseSessions();
    await booted;
    assert.equal(h.sessionsState.loaded, true, "the fallback waits for the list");
    assert.equal(h.visibleConversation().state.sessionId, null, "no conversation is mounted");
    assert.match(h.mainText(), /Conversation not found/);
    assert.match(h.mainText(), /404/);
    assert.match(h.mainText(), /Back to chats/);
    assert.equal(location.pathname, "/s/sess-deep");
    assert.equal(document.querySelector("textarea"), null);
    assert.equal(document.activeElement?.id, "conversation-error-title");
  } finally {
    await h.close();
  }
});

test("a share link whose transcript fetch flakes still opens from the session list", async () => {
  const h = await harness({
    path: "/s/sess-deep",
    transcriptStatus: 503,
    transcriptFailures: 1,
    listSessions: [SESSION],
  });
  try {
    const booted = h.boot();
    h.releaseSessions();
    await booted;
    assert.equal(h.visibleConversation().state.sessionId, SESSION.id);
  } finally {
    await h.close();
  }
});

test("a session list that wins the race keeps its own decorated rows", async () => {
  const listed = { ...SESSION, working: true, unread: true };
  let marks = 0;
  const api = (path: string) =>
    path === `/api/sessions/${SESSION.id}` && ++marks === 1 ? new Response(null, { status: 500 }) : undefined;
  const h = await harness({ path: "/s/sess-deep", holdTranscript: true, listSessions: [other, listed], api });
  try {
    const booted = h.boot();
    h.releaseSessions();
    await h.sessionsReady();
    h.releaseTranscript();
    await booted;
    assert.deepEqual(
      h.sessionsState.list.map((s) => s.id),
      [other.id, SESSION.id],
      "the list the server sent keeps its order — the transcript's copy must not jump the queue",
    );
    assert.equal(
      (h.sessionsState.list.find((s) => s.id === SESSION.id) as { working?: boolean }).working,
      true,
      "…nor strip the decorations only the list route computes",
    );
    assert.equal(h.visibleConversation().state.sessionId, SESSION.id);
    await settle(() => marks > 1);
    assert.equal(marks, 1);
  } finally {
    await h.close();
  }
});

test("a list that omits the open conversation does not drop its row", async () => {
  const h = await harness({ path: "/s/sess-deep", listSessions: [other] });
  try {
    await h.boot();
    h.releaseSessions();
    await h.sessionsReady();
    assert.equal(h.visibleConversation().state.sessionId, SESSION.id);
    assert.ok(
      h.sessionsState.list.some((s) => s.id === SESSION.id),
      "the conversation the user is reading must keep its sidebar row",
    );
  } finally {
    await h.close();
  }
});

test("a list landing mid-open still keeps the row of the conversation being opened", async () => {
  const h = await harness({ path: "/", holdTranscript: true, listSessions: [other] });
  try {
    void h.boot();
    h.sessionsState.list = [SESSION, ...h.sessionsState.list];
    const opened = h.openSession(SESSION as CoreSession);
    while (!h.sessionsState.openingKey) await new Promise((resolve) => setTimeout(resolve, 0));
    h.releaseSessions();
    await h.sessionsReady();
    h.releaseTranscript();
    await opened;
    assert.ok(
      h.sessionsState.list.some((s) => s.id === SESSION.id),
      "the row must survive a refresh that lands between the open starting and the mount finishing",
    );
  } finally {
    await h.close();
  }
});

test("a bare entry still mints a new chat once the list lands", async () => {
  const h = await harness({ path: "/" });
  try {
    const booted = h.boot();
    h.releaseSessions();
    await booted;
    assert.equal(h.sessionsState.loaded, true);
    assert.equal(h.appState.currentView, "chats");
    assert.equal(h.visibleConversation().state.sessionId, null);
    assert.ok(h.visibleConversation().state.threadRef, "a fresh chat is mounted");
  } finally {
    await h.close();
  }
});

test("an explicit view opens without the sidebar list or remote canvas", async () => {
  const h = await harness({ path: "/crons", holdRemoteSplit: true });
  const booted = h.boot();
  try {
    await until(() => h.appState.currentView === "crons", "the crons view opens");
    assert.equal(h.sessionsState.loaded, false);
    assert.equal(h.requests.filter((p) => p.startsWith(`/api/sessions/${SESSION.id}`)).length, 0);
  } finally {
    h.releaseRemoteSplit();
    h.releaseSessions();
    await booted;
    await h.close();
  }
});

test("the sidebar request overlaps runtime settings and paints if it finishes first", async () => {
  const h = await harness({ path: "/settings", holdRuntimeConfig: true, listSessions: [SESSION] });
  const booted = h.boot();
  try {
    await until(
      () => h.requests.some((p) => p.startsWith("/api/sessions?")),
      "the list must start while runtime settings are pending",
    );
    h.releaseSessions();
    await h.sessionsReady();
    h.releaseRuntimeConfig();
    await booted;
    assert.equal(h.appState.currentView, "settings");
    assert.ok(document.querySelector(`[data-session-id="${SESSION.id}"]`));
  } finally {
    h.releaseRuntimeConfig();
    h.releaseSessions();
    await booted;
    await h.close();
  }
});

test("returning from Settings waits for the saved remote canvas before creating a pane", async () => {
  const h = await harness({
    path: "/settings",
    holdRemoteSplit: true,
    listSessions: [SESSION],
    remoteCanvas: {
      v: 1,
      active: true,
      root: {
        kind: "split",
        a: { kind: "leaf", sessionId: SESSION.id, threadRef: SESSION.threadRef },
        b: { kind: "leaf" },
      },
    },
  });
  try {
    await h.boot();
    assert.equal(h.appState.currentView, "settings");
    h.releaseSessions();
    await h.sessionsReady();
    h.switchView("chats");
    assert.equal(document.querySelectorAll(".split-pane-content").length, 0);
    assert.equal(localStorage.getItem("web-ui:split-canvas:v1"), null);
    h.releaseRemoteSplit();
    await until(
      () => document.querySelectorAll(".split-pane-content").length === 2,
      "the saved canvas opens two panes",
    );
    assert.equal(h.appState.currentView, "chats");
    await until(() => h.mainText().includes("Deep linked chat"), h.mainText);
  } finally {
    await h.close();
  }
});

test("a delayed legacy canvas waits for its session lookup and respects later navigation", async () => {
  const h = await harness({
    path: "/settings",
    holdRemoteSplit: true,
    listSessions: [SESSION],
    remoteCanvas: {
      v: 1,
      active: true,
      root: {
        kind: "split",
        a: { kind: "leaf", threadRef: SESSION.threadRef },
        b: { kind: "leaf" },
      },
    },
  });
  try {
    await h.boot();
    h.switchView("chats");
    assert.equal(document.querySelector(".settings-page"), null);
    h.switchView("settings");
    assert.ok(document.querySelector(".settings-page"));
    h.switchView("chats");
    assert.equal(document.querySelector(".settings-page"), null);
    assert.match(h.mainText(), /Loading conversations/);
    h.releaseRemoteSplit();
    await until(() => Boolean(localStorage.getItem("web-ui:split-canvas:v1")), "the legacy canvas is saved");
    assert.equal(document.querySelectorAll(".split-pane-content").length, 0);
    h.switchView("settings");
    h.releaseSessions();
    await h.sessionsReady();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.appState.currentView, "settings");
    assert.ok(document.querySelector(".settings-page"));
    assert.equal(document.querySelectorAll(".split-pane-content").length, 0);
    h.switchView("chats");
    assert.equal(document.querySelectorAll(".split-pane-content").length, 2);
    await until(() => h.mainText().includes("Deep linked chat"), h.mainText);
  } finally {
    await h.close();
  }
});

test("a server failure shows a retry page rather than a missing conversation", async () => {
  const h = await harness({ path: "/s/sess-deep", transcriptStatus: 503 });
  try {
    const booted = h.boot();
    h.releaseSessions();
    await booted;
    assert.match(h.mainText(), /Couldn't load conversation/);
    assert.match(h.mainText(), /Try again/);
    assert.doesNotMatch(h.mainText(), /404/);
    assert.equal(location.pathname, "/s/sess-deep");
  } finally {
    await h.close();
  }
});

test("a missing share link keeps its error page instead of restoring the saved canvas", async () => {
  const h = await harness({ path: "/s/sess-deep", transcriptStatus: 404, savedCanvas: true });
  try {
    const booted = h.boot();
    h.releaseSessions();
    await booted;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(h.mainText(), /Conversation not found/);
    assert.equal(location.pathname, "/s/sess-deep");
    assert.equal(document.querySelector(".dockview-theme-light"), null);
    assert.equal(document.querySelector("textarea"), null);
  } finally {
    await h.close();
  }
});

test("saved empty welcome stays an empty chat and doesn't show another starter heading", async () => {
  const h = await harness({ path: "/s/sess-deep", welcome: true });
  try {
    await h.boot();
    await until(() => h.mainText().includes("Connect your accounts"), h.mainText);
    assert.ok(document.querySelector(".empty-chat qm-onboarding-welcome"));
    assert.equal(document.querySelector(".chat-cta"), null);
  } finally {
    await h.close();
  }
});

test("a failed connection refresh removes previously verified badges", async () => {
  const h = await harness({ path: "/s/sess-deep", welcome: true });
  try {
    h.setConnections([{ id: "ca_test", toolkit: "gmail" }]);
    await h.boot();
    await until(() => /Gmail\s*Connected/.test(h.mainText()), h.mainText);
    h.setConnections([], 503);
    window.dispatchEvent(new Event("focus"));
    await until(() => h.mainText().includes("Could not check connected apps"), h.mainText);
    assert.doesNotMatch(h.mainText(), /Gmail\s*Connected/);
  } finally {
    await h.close();
  }
});

test("a message link loads older history and highlights the addressed row", async () => {
  const h = await harness({ path: "/s/sess-deep?seq=10", messageLink: true });
  try {
    await h.boot();
    await until(() => Boolean(document.querySelector(".linked-message")), "the addressed row is highlighted");
    assert.ok(h.requests.some((p) => p.includes("beforeSeq=80")));
    assert.equal(document.querySelector(".linked-message")?.getAttribute("data-entry-seqs"), "10");
    assert.equal(document.querySelector(".linked-message")?.getAttribute("data-scrolled"), "true");
  } finally {
    await h.close();
  }
});

async function openSearchHit(hit: Record<string, unknown>) {
  const h = await harness({
    path: "/",
    messageLink: true,
    api: (path) => {
      if (path.startsWith("/api/resources/search?")) return Response.json({ hits: [], failed: [] });
      if (!path.startsWith("/api/search?")) return undefined;
      return Response.json({ hits: [{ sessionId: "sess-deep", snippet: "Linked QA message", createdAt: 1, ...hit }] });
    },
  });
  const booted = h.boot();
  h.releaseSessions();
  await booted;
  h.openChatSearch();
  const input = document.querySelector<HTMLInputElement>(".chat-search-input")!;
  input.value = "linked";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await until(
    () =>
      Boolean(document.querySelector(".chat-search-row.chat")) &&
      !document.querySelector(".chat-search-results")!.textContent!.includes("Searching"),
    "the hit is listed",
  );
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await until(() => h.visibleConversation().state.sessionId === "sess-deep", "the hit's chat opens");
  return h;
}

test("opening a search hit loads older history and highlights the matched message", async () => {
  const h = await openSearchHit({ seq: 10, entryType: "user" });
  try {
    await until(() => Boolean(document.querySelector(".linked-message")), "the matched row is highlighted");
    assert.ok(h.requests.some((p) => p.includes("beforeSeq=80")));
    assert.equal(document.querySelector(".linked-message")?.getAttribute("data-entry-seqs"), "10");
    assert.equal(document.querySelector(".linked-message")?.getAttribute("data-scrolled"), "true");
  } finally {
    await h.close();
  }
});

test("opening a title-only search hit opens the chat at its latest messages", async () => {
  const h = await openSearchHit({ seq: 0, entryType: "title" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!h.requests.some((p) => p.includes("beforeSeq=")));
    assert.equal(document.querySelector(".linked-message"), null);
  } finally {
    await h.close();
  }
});

const markdownFile = (path: string): Response | undefined => {
  if (path === "/api/files/doc1")
    return Response.json({
      id: "doc1",
      name: "housing index.md",
      mimetype: "text/markdown",
      openable: true,
      createdAt: Date.UTC(2025, 2, 3),
    });
  if (path.startsWith("/api/files/doc1/content")) return new Response("# Housing index");
  if (path === "/api/files/zip1") return Response.json({ id: "zip1", name: "report.zip", mimetype: "application/zip" });
  return undefined;
};
const stubShowModal = (): void => {
  document.defaultView!.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
};
const viewerShows = async (): Promise<string | undefined> => {
  const shown = () => document.querySelector<HTMLElement & { content?: string }>(".file-viewer qm-markdown")?.content;
  await until(() => Boolean(shown()), "the file viewer shows the file");
  return shown();
};

test("a file link clicked in a chat previews the file over that chat", async () => {
  const h = await harness({ path: "/s/sess-deep", api: markdownFile });
  stubShowModal();
  const windows: unknown[] = [];
  const opened = { opener: document.defaultView };
  document.defaultView!.open = (url) => (windows.push(url), opened as Window);
  const click = (file: string): boolean => {
    const link = Object.assign(document.createElement("a"), { href: `/files/${file}`, target: "_blank" });
    document.body.append(link);
    return !link.dispatchEvent(new document.defaultView!.MouseEvent("click", { bubbles: true, cancelable: true }));
  };
  try {
    await h.boot();
    assert.equal(click("doc1"), true, "the link must not open the app in another window");
    assert.equal(await viewerShows(), "# Housing index");
    assert.equal(click("zip1"), true);
    await settle(() => windows.length > 0);
    assert.deepEqual(windows, ["/api/files/zip1/content/report.zip"], "a file with no preview opens on its own");
    assert.equal(opened.opener, null);
    assert.equal(h.visibleConversation().state.sessionId, SESSION.id);
  } finally {
    await h.close();
  }
});

const keychainApi = (p: string) => {
  if (p === "/api/connectors")
    return Response.json({
      providers: {
        google: { connected: true, available: true },
        doordash: { needsReconnect: true, available: true },
        notion: { available: true },
      },
    });
  if (p === "/api/keychain/overview") return Response.json({ credentials: [{ id: "c1", service: "Stripe" }] });
};

for (const path of ["/keychain/doordash", "/keychain#doordash"])
  test(`${path} opens that account's page once the keychain loads`, async () => {
    const h = await harness({ path, api: keychainApi });
    try {
      await h.boot();
      await settle(() => Boolean(document.querySelector(".kc-detail")));
      assert.match(document.querySelector(".kc-detail h1")?.textContent ?? "", /doordash\s*Reconnect needed/);
      assert.equal(location.pathname, "/keychain/doordash");
    } finally {
      await h.close();
    }
  });

test("/keychain#notion scrolls to and flashes an account without a page", async () => {
  const h = await harness({ path: "/keychain#notion", api: keychainApi });
  try {
    await h.boot();
    await settle(() => Boolean(document.querySelector(".kc-flash")));
    const row = document.querySelector('[data-kc-item="notion"]');
    assert.ok(row?.classList.contains("kc-flash"));
    assert.equal(row?.getAttribute("data-scrolled"), "true");
  } finally {
    await h.close();
  }
});

for (const [path, view, pathname] of [
  ["/projects/group/web-project-p1", "chats", "/"],
  ["/contexts?scope=group:web-project-p1", "contexts", "/contexts"],
] as const)
  test(`${path} uses ordinary navigation without redirecting to bots`, async () => {
    const h = await harness({
      path,
      contexts: [{ scopeId: "personal:tester", kind: "personal", name: null, sessionCount: 0, lastActivityAt: null }],
    });
    try {
      h.releaseSessions();
      await h.boot();
      assert.equal(h.appState.currentView, view);
      assert.equal(location.pathname, pathname);
      assert.equal(
        h.requests.some((req) => req.startsWith("/api/personas/")),
        false,
      );
    } finally {
      await h.close();
    }
  });

test("/memory with no facts shows the shared empty message outside the fact list", async () => {
  const h = await harness({
    path: "/memory",
    api: (path) => (path === "/api/memory" ? Response.json({ facts: [] }) : undefined),
  });
  try {
    await h.boot();
    await settle(() => document.querySelector(".empty.compact") !== null);
    assert.equal(
      document.querySelector(".empty.compact")?.textContent?.trim(),
      "The agent hasn’t noted any facts yet.",
    );
    assert.equal(document.querySelector(".memory-facts"), null);
  } finally {
    await h.close();
  }
});

test("/memory/:fact filters to the linked fact and keeps the link across a reload", async () => {
  const facts = [
    { id: "7", text: "Prefers oolong tea", createdAt: 1 },
    { id: "8", text: "Works in ET", createdAt: 1 },
  ];
  const h = await harness({
    path: "/memory/7",
    api: (path) => (path === "/api/memory" ? Response.json({ facts }) : undefined),
  });
  try {
    await h.boot();
    await settle(() => document.querySelectorAll(".memory-fact").length === 1);
    assert.match(h.mainText(), /Prefers oolong tea/);
    assert.equal(location.pathname, "/memory/7");
  } finally {
    await h.close();
  }
});
