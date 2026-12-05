import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { browserEnv } from "./browser-env.ts";

type Session = { id: string; threadRef: string; scopeId: string; title: string; parentSessionId?: string };
const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  threadRef: `web:tester:${id}`,
  scopeId: "personal:tester",
  title: `Title ${id}`,
  ...extra,
});
let known: Session[] = [];
const env = await browserEnv({
  fetch: async (input) => {
    const path = String(input);
    if (path.startsWith("/api/runtime-config"))
      return Response.json({
        scopeId: "personal:tester",
        models: [],
        modelCatalog: {},
        effective: { modelId: "m" },
      });
    if (path.endsWith("/approvals")) return Response.json({ approvals: [] });
    if (path.startsWith("/api/sessions?")) return Response.json({ sessions: known });
    const id = path.match(/^\/api\/sessions\/([^/?]+)/)?.[1];
    if (id) return Response.json({ session: known.find((s) => s.id === id), items: [] });
    return Response.json({ contexts: [], items: [], crons: [] });
  },
});
after(env.close);

let shell: Record<string, any>;
let sessions: Record<string, any>;
let split: Record<string, any>;
let drag: Record<string, any>;
let header: Record<string, any>;

beforeEach(async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  env.dom.window.history.replaceState(null, "", "/");
  env.vite.moduleGraph.invalidateAll();
  shell = await env.vite.ssrLoadModule("/src/shell.ts");
  sessions = await env.vite.ssrLoadModule("/src/sessions.ts");
  split = await env.vite.ssrLoadModule("/src/split.ts");
  drag = await env.vite.ssrLoadModule("/src/split-drag.ts");
  header = await env.vite.ssrLoadModule("/src/split-header.ts");
  shell.appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  shell.appState.currentView = "chats";
  shell.appState.mainEl = document.querySelector("main");
});

const url = () => `${location.pathname}${location.search}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function canvas(...open: Session[]): Promise<void> {
  known = [...known, ...open.filter((s) => !known.includes(s))];
  sessions.sessionsState.list = known;
  split.mountRestoredCanvas();
  await sessions.openSession(open[0]);
  for (const next of open.slice(1)) {
    drag.beginSessionDrag(next);
    document.querySelector(".zone-right")!.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    await settle();
  }
}

const labels = () =>
  [...document.querySelectorAll(".split-pane-actions [aria-label]")].map((el) => el.getAttribute("aria-label"));
const closePane = async (index: number) => {
  document.querySelectorAll<HTMLButtonElement>('.split-pane-actions [aria-label="Close pane"]')[index]!.click();
  await settle();
};

test("pane header updates scan session metadata linearly and retain parent-title invalidation", async () => {
  let reads = 0;
  known = Array.from({ length: 128 }, (_, index) => {
    const row = session(`session-${index}`, index === 126 ? { parentSessionId: "session-0" } : {});
    let id = row.id;
    return Object.defineProperty(row, "id", {
      enumerable: true,
      get() {
        reads++;
        return id;
      },
      set(value: string) {
        id = value;
      },
    });
  });
  await canvas(known[126]!, known[127]!);
  assert.equal(document.querySelector(".split-pane-parent")?.textContent?.trim(), "Title session-0");
  reads = 0;
  sessions.sessionsState.list.find((row: Session) => row.id === "session-0").title = "Renamed parent";
  header.notifyPanesChanged();
  assert.ok(reads <= known.length * 2 * 8, `Header update visited ${reads} session IDs`);
  assert.equal(document.querySelector(".split-pane-parent")?.textContent?.trim(), "Renamed parent");
});

test("single-pane navigation follows the pane identity without depending on the session list", async () => {
  known = [];
  await canvas(session("first"));
  assert.equal(url(), "/s/first");
  history.replaceState(null, "", "/s/first?seq=120");
  shell.syncUrlFromState();
  assert.equal(url(), "/s/first?seq=120");
  shell.syncUrlFromState("stale-override");
  assert.equal(url(), "/s/first?seq=120");
  await canvas(session("first"), session("second"));
  assert.equal(url(), "/");
  await closePane(0);
  assert.equal(url(), "/s/second");
  shell.appState.currentView = "files";
  shell.syncUrlFromState();
  assert.equal(url(), "/files");
  shell.appState.currentView = "chats";
  split.exitSplitIfActive();
  shell.syncUrlFromState("phone-session");
  assert.equal(url(), "/s/phone-session");
});

test("background canvas updates preserve non-chat detail routes", async () => {
  known = [];
  await canvas(session("first"));
  for (const view of ["crons", "webhooks", "inbox", "skills", "contexts"]) {
    shell.appState.currentView = view;
    history.replaceState(null, "", `/${view}/detail`);
    sessions.sessionsState.list[0].title = `Renamed for ${view}`;
    header.notifyPanesChanged();
    split.openBackgroundInCanvas(session(`background-${view}`));
    await settle();
    assert.equal(url(), `/${view}/detail`, `${view} detail URL must stay intact`);
  }
  shell.appState.currentView = "chats";
  sessions.sessionsState.list[0].title = "Back in chats";
  header.notifyPanesChanged();
  const single = split.singlePaneSessionId();
  assert.equal(url(), single ? `/s/${single}` : "/");
});

test("one header serves a single chat and a split, adding pane controls once there is a split", async () => {
  known = [];
  await canvas(session("first"));
  const actions = () => [...document.querySelectorAll(".split-pane-actions .session-tool")].map((el) => el.ariaLabel);
  const folded = () =>
    [...document.querySelectorAll('.split-pane-actions [role="menuitem"]')].map((el) => el.textContent?.trim());
  const sessionActions = ["Share conversation", "Archive session"];
  const tools = ["Crons", "Apps", "Files", "Skills", "Memory", "Your keychain"];
  assert.deepEqual(actions(), [...tools, ...sessionActions]);
  assert.deepEqual(folded(), [...sessionActions, ...tools], "the folded menu offers the same actions");
  const hoverTitle = () => {
    const title = document.querySelector<HTMLElement>(".split-pane-title")!;
    title.dispatchEvent(new MouseEvent("mouseenter"));
    return title.hasAttribute("data-qm-tooltip-anchor");
  };
  assert.equal(hoverTitle(), false, "single-pane titles do not repeat the title as a tooltip");
  assert.ok(labels().includes("Split pane"), "a single chat can be split from its header");
  assert.deepEqual(
    labels().filter((label) => ["Expand pane", "Close pane"].includes(label!)),
    [],
  );
  await canvas(session("first"), session("second"));
  assert.equal(hoverTitle(), false, "split titles suppress their tooltip");
  assert.equal(actions().length, 16, "each pane keeps its own actions");
  for (const label of ["Split pane", "More", "Expand pane", "Close pane"]) assert.ok(labels().includes(label), label);
  document.querySelector<HTMLButtonElement>('.split-pane-actions [aria-label="Split pane"]')!.click();
  await settle();
  assert.equal(document.querySelectorAll(".dv-groupview").length, 3, "the header splits its pane");
  await closePane(2);
  await closePane(1);
  assert.equal(hoverTitle(), false, "closing the split keeps the title without a tooltip");
  assert.deepEqual(actions(), [...tools, ...sessionActions]);
  assert.equal(document.querySelectorAll('.split-pane-actions [aria-label="Close pane"]').length, 0);
});
