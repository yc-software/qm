import assert from "node:assert/strict";
import test from "node:test";
import type { CoreContext, CoreSession } from "../src/core-bridge.ts";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

const now = Date.now();
const row = (id: string, extra: Record<string, unknown>) =>
  ({ ...SESSION, id, threadRef: `web:tester:${id}`, type: "dm", title: id, createdAt: now, ...extra }) as CoreSession;
const inLaunch = { type: "channel", scopeId: "channel:C1", channelName: "launch" };
const main = row("main", { threadRef: "web:tester:main:personal", title: "Main chat" });
const draft = row("draft", { ...inLaunch, threadRef: "ch:C1:1", working: true, lastActivityAt: now });
const post = row("post", {
  ...inLaunch,
  threadRef: "ch:C1:2",
  personaId: "desk",
  awaitingInput: true,
  approvals: { pending: 1, latestAt: now },
  unread: true,
  lastActivityAt: now - 5000,
});
const huddle = row("huddle", { type: "group", scopeId: "group:web:tester:huddle", lastActivityAt: now - 1000 });
const check = row("check", { type: "group", scopeId: huddle.scopeId, parentSessionId: "huddle" });
const all = [main, draft, post, huddle, check];
const contexts: CoreContext[] = [
  { scopeId: "personal:tester", kind: "personal", name: null, sessionCount: 1, lastActivityAt: now },
  { scopeId: "channel:C1", kind: "channel", name: "launch", sessionCount: 2, lastActivityAt: now },
  { scopeId: "channel:C2", kind: "channel", name: "unused", sessionCount: 0, lastActivityAt: null },
];
const sweep = {
  id: "sweep",
  ownerScopeId: "channel:C1",
  owner: "tester",
  title: "Monday sweep",
  enabled: true,
  createdAt: now,
  schedule: { everyMs: 3_600_000 },
  nextFireAt: now + 3_600_000,
};
const desk = { id: "desk", name: "Launch Desk", role: "owner", description: "", crons: [sweep] };
const critic = { id: "critic", name: "Design Critic", role: "read", description: "", crons: [] };
const budget = row("budget", {
  type: "group",
  scopeId: "group:web:tester:budget",
  personaId: "desk",
  lastActivityAt: now - 2000,
});
const review = row("review", {
  ...inLaunch,
  threadRef: "ch:C1:3",
  personaId: "critic",
  awaitingInput: true,
  lastActivityAt: now - 9000,
});
const ask = { requestId: "ap1", sessionId: "post", command: "post --at mon", purpose: "Schedule the post" };
const plan = { id: "f1", name: "plan.md", mimetype: "text/markdown", sizeBytes: 9, createdAt: now, openable: true };

let held: Promise<void> | undefined;
let lateContexts: Promise<void> | undefined;

function multiplayer(session: CoreSession, path = "/", older = false, sent: string[] = [], botFirst = true) {
  const granted = [{ id: "critic", name: "Design Critic" }];
  return harness({
    path,
    permissions: botFirst ? ["bot-first"] : [],
    listSessions: all,
    contexts,
    session,
    api: (request, init) => {
      if (init?.method === "PUT" && request === "/api/personas/desk/access") {
        sent.push(String(init.body));
        granted.push({ id: desk.id, name: desk.name });
        return Response.json({});
      }
      if (request === "/api/contexts" && lateContexts) return lateContexts.then(() => Response.json({ contexts }));
      if (request === "/api/personas/desk") return Response.json({ persona: { ...desk, access: [] } });
      if (request === "/api/sessions/post/approvals") return Response.json({ approvals: [ask] });
      if (init?.method === "POST" && request === "/api/approvals/ap1") {
        sent.push(String(init.body));
        return Response.json({ status: "queued" });
      }
      const saved = init?.method === "POST" && all.find((candidate) => request === `/api/sessions/${candidate.id}`);
      if (saved) return Response.json({ session: { ...saved, ...JSON.parse(String(init.body)) } });
      const read = all.find((candidate) => request.startsWith(`/api/sessions/${candidate.id}?`));
      const asked = item("UserMessage", { seq: 1, text: "Check the flags.", author: "ada" });
      const stored = { ...read, awaitingInput: undefined, approvals: undefined, subagents: undefined };
      if (read)
        return Promise.resolve(held).then(() =>
          Response.json({ session: stored, items: read === check ? [asked] : [] }),
        );
      if (request === "/api/sessions/check/participants")
        return Response.json({ chat: { members: [{ principalId: "ada", displayName: "Ada Reyes" }] } });
      const paged = request.startsWith("/api/sessions?") ? new URL(request, "http://test").searchParams : null;
      if (paged?.get("posts"))
        return Response.json({
          sessions: [
            { ...draft, post: { opening: said("Draft the post.", "ben", "Ben Okafor"), replies: 0, repliers: [] } },
            {
              ...post,
              post: {
                opening: said("Schedule it for Monday.", "tester", "Tester"),
                reply: { text: "Ready to **schedule**.", at: now - 4000 },
                replies: 3,
                lastReplyAt: now - 4000,
                repliers: [{ id: "ben", name: "Ben Okafor" }],
              },
            },
          ],
          nextCursor: null,
        });
      if (paged?.get("shared")) return Response.json({ sessions: [budget], nextCursor: null });
      if (paged?.get("bot") === "overview" && paged.get("scope") === inLaunch.scopeId)
        return Response.json({ sessions: [review], nextCursor: null });
      if (older && paged && !paged.has("bot") && !paged.has("scope") && !paged.has("before"))
        return Response.json({ sessions: all.filter((chat) => !chat.parentSessionId), nextCursor: "1.older" });
      if (request === "/api/personas") return Response.json({ personas: [desk, critic] });
      if (request === "/api/crons") return Response.json({ crons: [sweep], visible: [] });
      if (request.startsWith("/api/scope-resources"))
        return Response.json({ bots: granted, files: [plan], crons: [sweep], webhooks: [], apps: [], skills: [] });
      if (request === "/api/memory")
        return Response.json({ facts: [{ id: "f", text: "Keep announcements short.", createdAt: now }] });
      return undefined;
    },
  });
}

const said = (text: string, speakerId: string, speaker: string) => ({ text, at: now - 6000, speakerId, speaker });
const texts = (selector: string) => [...document.querySelectorAll(selector)].map((el) => el.textContent?.trim());
const activityLabel = () => document.querySelector('#sidebar-top [data-view="activity"]')?.getAttribute("aria-label");

test("the bots column lists channels with their busy bots, and a channel opens as a timeline with its own details", async () => {
  const sent: string[] = [];
  const h = await multiplayer(draft, "/", true, sent);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const rail = document.querySelector<HTMLElement>("#bot-rail")!;
    const panel = document.querySelector<HTMLElement>("#bot-details")!;
    await settle(() => rail.querySelector('[aria-label="Channels"] .channel-row') !== null);
    const chats = () => texts('#bot-rail [aria-label="Direct messages"] .channel-row-name');
    await settle(() => chats().length === 2);
    assert.deepEqual(texts('#bot-rail [aria-label="Channels"] .channel-row-name'), ["launch"]);
    assert.deepEqual(chats(), ["huddle", "budget"]);
    const launch = rail.querySelector<HTMLButtonElement>('[aria-label^="Open channel launch"]')!;
    assert.equal(launch.getAttribute("aria-label"), "Open channel launch, 1 unread");
    assert.deepEqual([...launch.querySelectorAll(".bot-avatar")].map((el) => el.getAttribute("data-state")).sort(), [
      "waiting",
      "working",
    ]);
    launch.click();
    const authors = () => texts("#main .feed-post .feed-who > b");
    await settle(() => authors().includes("Design Critic") && authors().includes("Tester"));
    assert.deepEqual(authors(), ["Ben Okafor", "QM", "Tester", "Launch Desk", "Design Critic"]);
    assert.deepEqual(texts("#main .feed-post .feed-text"), [
      "Draft the post.",
      "Schedule it for Monday.",
      "Ready to schedule.",
      "review",
    ]);
    assert.deepEqual(texts("#main .feed-post .bot-turn-state"), ["Working for Ben", "Waiting on someone"]);
    assert.deepEqual(texts("#main .feed-thread > :not(.feed-thread-faces)"), ["3 replies", "Needs you · post"]);
    const input = () => document.querySelector<HTMLTextAreaElement>("#main textarea");
    await settle(() => input()?.placeholder === "Message #launch");
    await settle(() => texts("#bot-details .channel-line .tl").includes("Design Critic"));
    assert.equal(panel.querySelector(".bot-details-name")?.textContent, "launch");
    assert.equal(panel.querySelector(".bot-details-attention")?.textContent?.trim(), "1 thing needs you");
    assert.deepEqual(texts("#bot-details .channel-line .tl"), ["QM", "Launch Desk", "Design Critic"]);
    assert.deepEqual(texts("#bot-details .session-row[data-session-id] .tl"), ["post", "draft", "review"]);
    assert.deepEqual(
      [...panel.querySelectorAll(".awaiting-mark")].map((mark) =>
        mark.closest("[data-session-id]")?.getAttribute("data-session-id"),
      ),
      ["post"],
    );
    assert.deepEqual(texts("#bot-details .channel-line .channel-line-sub"), [
      "Working · draft",
      "Needs you · post",
      "Waiting on someone · review",
    ]);
    await settle(() => panel.textContent?.includes("Monday sweep") === true);
    assert.ok(launch.isConnected && rail.querySelector(".channel-row.active"));
    assert.equal(rail.querySelector(".bot-contact-head.active"), null);
    assert.deepEqual(texts("#main .channel-head-name"), ["launch"]);
    assert.ok(texts("#main .channel-chip").includes("3 bots"));
    [...document.querySelectorAll<HTMLButtonElement>("#main .feed-work .btn")]
      .find((button) => button.textContent?.includes("Open session"))!
      .click();
    await settle(() => texts("#main .thread-head-title").includes("draft"));
    assert.deepEqual(texts("#main .thread-head-crumb"), ["QM · for Ben · from launch"]);
    assert.deepEqual(
      [...document.querySelectorAll("#main .feed-post.active")].map((el) => el.getAttribute("data-session-id")),
      ["draft"],
    );
    assert.equal(panel.hidden, true);
    assert.equal(document.querySelector("#main .channel-tabs"), null);
    document.querySelector<HTMLButtonElement>("#main .thread-head-close")!.click();
    await settle(() => !panel.hidden);
    assert.deepEqual(texts("#main .thread-head-title"), []);
    const tab = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('#main .channel-tabs [role="tab"]')].find((el) =>
        el.textContent?.includes(label),
      )!;
    await settle(() => tab("Files") !== undefined);
    tab("Files").click();
    assert.deepEqual(texts("#main .channel-tab-panel .list-row-title"), ["plan.md"]);
    assert.equal(document.querySelector<HTMLElement>("#main .split-pane-chat")!.inert, true);
    tab("Chat").click();
    assert.equal(document.querySelector("#main .channel-tab-panel"), null);
    const add = () =>
      [...panel.querySelectorAll<HTMLButtonElement>("h3 button")].find((el) => el.textContent?.includes("Add a bot"));
    add()!.click();
    panel.querySelector<HTMLButtonElement>('[aria-label="Add Launch Desk"]')!.click();
    await settle(() => !add());
    assert.deepEqual(JSON.parse(sent[0]!), { access: [{ scopeId: "channel:C1", role: "read" }] });
    rail.querySelector<HTMLButtonElement>('[aria-label^="Open QM"]')!.click();
    await settle(() => panel.querySelector(".bot-main-chat.current") !== null);
    assert.equal(rail.querySelector(".channel-row.active"), null);
    assert.equal(document.querySelector("#main .pane-bot .pane-bot-name")?.textContent?.trim(), "QM");
    launch.click();
    await settle(() => authors().includes("Tester"));
    assert.equal(document.querySelector("#main .pane-bot"), null);
  } finally {
    await h.close();
  }
});

test("a channel has its own address that back, forward and a direct visit restore", async () => {
  const heads = () => texts("#main .channel-head-name");
  const threads = () => texts("#main .thread-head-title");
  const move = async (step: "back" | "forward", path: string) => {
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    history[step]();
    await popped;
    await settle(() => location.pathname === path);
  };
  let h = await multiplayer(draft);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const start = history.length;
    const launch = () => document.querySelector<HTMLButtonElement>('#bot-rail [aria-label^="Open channel launch"]');
    await settle(() => launch() !== null);
    launch()!.click();
    await settle(() => heads().includes("launch") && location.pathname === "/channel/C1");
    assert.equal(history.length, start + 1);
    await settle(() => document.querySelector("#main .feed-work .btn") !== null);
    [...document.querySelectorAll<HTMLButtonElement>("#main .feed-work .btn")]
      .find((button) => button.textContent?.includes("Open session"))!
      .click();
    await settle(() => threads().includes("draft") && location.pathname === "/s/draft");
    assert.equal(history.length, start + 2);
    document.querySelector<HTMLButtonElement>("#main .thread-head-close")!.click();
    await settle(() => threads().length === 0 && location.pathname === "/channel/C1");
    assert.equal(history.length, start + 3);
    await move("back", "/s/draft");
    await settle(() => threads().includes("draft"));
    await move("back", "/channel/C1");
    await settle(() => threads().length === 0);
    assert.deepEqual(heads(), ["launch"]);
    await move("back", "/");
    await settle(() => heads().length === 0);
    await move("forward", "/channel/C1");
    await settle(() => heads().includes("launch"));
    assert.equal(history.length, start + 3);
  } finally {
    await h.close();
  }
  h = await multiplayer(draft, "/s/post");
  history.pushState(null, "", "/channel/C1");
  let release = (): void => {};
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => heads().includes("launch"));
    assert.equal(location.pathname, "/channel/C1");
    assert.equal(document.querySelector("#main .conversation-error"), null);
    held = new Promise<void>((resolve) => (release = resolve));
    await move("back", "/s/post");
    await settle(() => threads().includes("Session"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(location.pathname, "/s/post");
    release();
    await settle(() => threads().includes("post"));
    assert.equal(location.pathname, "/s/post");
  } finally {
    release();
    held = undefined;
    await h.close();
  }
  h = await multiplayer(draft, "/s/post");
  let arrive = (): void => {};
  lateContexts = new Promise<void>((resolve) => (arrive = resolve));
  try {
    h.releaseSessions();
    const booted = h.boot();
    await settle(() => threads().includes("post"));
    arrive();
    await booted;
    await settle(() => document.querySelector("#main .feed-post") !== null);
    assert.notEqual(document.querySelector("#main .feed-post"), null);
    assert.equal(location.pathname, "/s/post");
  } finally {
    arrive();
    lateContexts = undefined;
    await h.close();
  }
  h = await multiplayer(draft, "/channel/GONE");
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => document.querySelector("#main .conversation-error") !== null);
    assert.deepEqual(heads(), []);
  } finally {
    await h.close();
  }
  h = await multiplayer(draft, "/channel/C1", false, [], false);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => location.pathname !== "/channel/C1");
    assert.deepEqual(heads(), []);
    assert.equal(document.querySelector("#main .conversation-error"), null);
  } finally {
    await h.close();
  }
});

test("a session started from a shared chat opens beside it", async () => {
  const waiting = { awaitingInput: true, approvals: { pending: 1, latestAt: now } };
  Object.assign(check, waiting);
  Object.assign(huddle, { subagents: { running: 0, waiting: 1, asking: 1 } });
  const h = await multiplayer(huddle);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const panel = document.querySelector<HTMLElement>("#bot-details")!;
    await h.openSession(huddle);
    const child = () => panel.querySelector<HTMLButtonElement>('[data-session-id="check"] .session');
    await settle(() => child() !== null);
    assert.equal(panel.querySelector(".bot-details-name")?.textContent, "huddle");
    assert.equal(panel.querySelector(".bot-details-attention")?.textContent?.trim(), "1 thing needs you");
    assert.equal(activityLabel(), "Activity, 2 waiting on you");
    child()!.click();
    await settle(() => texts("#main .thread-head-title").includes("check"));
    assert.deepEqual(texts("#main .channel-head-name"), ["huddle"]);
    assert.deepEqual(texts("#main .thread-head-crumb"), ["QM · from huddle"]);
    assert.equal(panel.hidden, true);
    await settle(() => texts("#main .feed-chat .speaker-label > span").includes("Ada Reyes"));
    document.querySelector<HTMLButtonElement>('#bot-rail [aria-label^="Open QM"]')!.click();
    await settle(() => panel.querySelector(".bot-main-chat.current") !== null);
    assert.deepEqual(texts("#main .thread-head-title"), []);
    assert.deepEqual(texts("#main .channel-head-name"), []);
  } finally {
    Object.assign(check, { awaitingInput: undefined, approvals: undefined });
    Object.assign(huddle, { subagents: undefined });
    await h.close();
  }
});

test("an approval in a session a shared chat started is listed once, under that session", async () => {
  Object.assign(check, { awaitingInput: true, approvals: { pending: 1, latestAt: now } });
  Object.assign(huddle, { subagents: { running: 0, waiting: 1, asking: 1 } });
  const h = await multiplayer(check, "/s/check", true);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => activityLabel() === "Activity, 2 waiting on you");
    document.querySelector<HTMLAnchorElement>('#sidebar-top [data-view="activity"]')!.click();
    const named = () => texts('#main [aria-label="Needs you"] .activity-line > span');
    await settle(() => named().some((line) => line.startsWith("check")));
    assert.deepEqual(
      named()
        .map((line) => line.split(" ")[0])
        .sort(),
      ["check", "post"],
    );
  } finally {
    Object.assign(check, { awaitingInput: undefined, approvals: undefined });
    Object.assign(huddle, { subagents: undefined });
    await h.close();
  }
});

test("Activity groups what needs the person, working bots, routines and today's memories by bot", async () => {
  const sent: string[] = [];
  const h = await multiplayer(draft, "/activity", true, sent);
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => texts("#main .list-group h2").length === 4);
    assert.deepEqual(texts("#main .list-group h2"), [
      "Needs you",
      "Bots working now",
      "Routines coming up",
      "Earlier today",
    ]);
    const lead = () => texts('#main [aria-label="Needs you"] .activity-line > b');
    await settle(() => lead()[0] === "Launch Desk needs approval");
    assert.deepEqual(texts('#main [aria-label="Needs you"] .activity-preview'), ["Schedule the post"]);
    assert.deepEqual(texts("#main .activity-card .activity-text > b"), ["QM"]);
    assert.deepEqual(texts('#main [aria-label="Routines coming up"] .activity-line > b'), ["Monday sweep"]);
    assert.equal(activityLabel(), "Activity, 1 waiting on you");
    const tab = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('#main [role="tab"]')].find((el) =>
        el.textContent?.includes(label),
      )!;
    const older = () => texts("#main .archived-toggle").includes("Show more conversations");
    assert.equal(older(), true);
    tab("Memory").click();
    assert.deepEqual(texts("#main .list-group h2"), ["Earlier today"]);
    assert.equal(older(), false);
    tab("All").click();
    document.querySelector<HTMLButtonElement>('#main [aria-label="Approve: Schedule the post"]')!.click();
    await settle(() => sent.length === 1);
    assert.deepEqual(JSON.parse(sent[0]!), { approved: true });
    document.querySelector<HTMLButtonElement>("#main .activity-card button")!.click();
    await settle(() => h.visibleConversation().state.sessionId === "draft");
    assert.equal(h.appState.currentView, "chats");
  } finally {
    await h.close();
  }
});

test("the contexts list shows each channel's bots and opens its details beside the list", async () => {
  const h = await multiplayer(draft, "/contexts");
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    const panel = document.querySelector<HTMLElement>("#bot-details")!;
    const shared = () =>
      [...document.querySelectorAll<HTMLButtonElement>("#main .context-row")].find(
        (el) => el.querySelector(".context-row-title")?.textContent === "launch",
      );
    await settle(() => shared()?.querySelector(".context-row-bots") != null);
    assert.equal(shared()!.querySelectorAll(".context-row-bots .bot-avatar").length, 2);
    shared()!.click();
    await settle(() => !panel.hidden && panel.querySelector(".bot-details-name")?.textContent === "launch");
    assert.equal(h.appState.currentView, "contexts");
    assert.equal(shared()!.getAttribute("aria-pressed"), "true");
    assert.deepEqual(texts("#main .pane-title"), ["Browse"]);
    assert.equal(texts("#bot-details h3").includes("Sessions"), false);
    await settle(() => texts("#bot-details .channel-people .tl").includes("Tester"));
    const titles = () => texts("#main .context-row-title");
    const listed = titles();
    assert.equal(listed.includes("Personal"), false);
    assert.deepEqual(texts("#main .browse-tabs [aria-current]"), [`Channels${listed.length}`]);
    const tab = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("#main .browse-tabs button")].find((el) =>
        el.textContent?.includes(label),
      )!;
    tab("Direct messages").click();
    assert.deepEqual(
      ["Personal", "huddle"].map((title) => titles().includes(title)),
      [true, true],
    );
    tab("Channels").click();
    assert.deepEqual(titles(), listed);
    shared()!.click();
    await settle(() => !panel.hidden);
    const columnShown = () => document.querySelector(".layout")!.classList.contains("bot-rail-shown");
    const toggle = document.querySelector<HTMLButtonElement>(".sidebar-collapse-toggle")!;
    assert.deepEqual([columnShown(), toggle.getAttribute("aria-label")], [false, "Show bots"]);
    toggle.click();
    assert.deepEqual([columnShown(), toggle.getAttribute("aria-label")], [true, "Hide bots"]);
    toggle.click();
    assert.equal(columnShown(), false);
    panel.querySelector<HTMLButtonElement>(".bot-main-chat")!.click();
    await settle(() => texts("#main .channel-head-name").includes("launch"));
    assert.equal(h.appState.currentView, "chats");
    assert.equal(columnShown(), true);
    assert.deepEqual(texts("#main .channel-head-name"), ["launch"]);
  } finally {
    await h.close();
  }
});
