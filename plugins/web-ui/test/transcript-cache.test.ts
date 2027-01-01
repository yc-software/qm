import { item } from "./item-fixture.ts";
import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { browserEnv } from "./browser-env.ts";
import { isUserMessage } from "../src/items.ts";
import { transcriptChanged } from "../src/transcript-cache.ts";
import type { TranscriptPage } from "../src/core-bridge.ts";

const entry = (seq: number, text: string) =>
  item(seq % 2 ? "AgentMessage" : "UserMessage", { seq, createdAt: 1_700_000_000_000 + seq, text });
const page = (...seqs: number[]): TranscriptPage => ({ items: seqs.map((seq) => entry(seq, `message ${seq}`)) });

const pin = (id: string) => ({ id, addedBy: "tester", createdAt: 1 });

const transcripts = new Map<string, ReturnType<typeof entry>[]>();
const approvals = new Map<string, Array<{ requestId: string; command: string; reason: string }>>();
const requests: string[] = [];
let holdTail: Promise<void> | undefined;
const failing = new Set<string>();
const env = await browserEnv({
  fetch: async (input) => {
    const url = new URL(String(input), "http://localhost");
    const path = `${url.pathname}${url.search}`;
    requests.push(path);
    if (failing.has(path)) return Response.json({ error: "boom" }, { status: 500 });
    if (url.pathname === "/api/sessions/tails")
      return Response.json({
        previews: url.searchParams
          .getAll("id")
          .map((id) => ({ id, preview: transcripts.get(id)?.slice(-2), hasEarlier: true })),
      });
    if (url.pathname === "/api/runtime-config")
      return Response.json({
        scopeId: "personal:tester",
        models: [],
        modelCatalog: {},
        effective: { modelId: "m" },
      });
    const approvalsFor = url.pathname.match(/^\/api\/sessions\/([^/]+)\/approvals$/)?.[1];
    if (approvalsFor) return Response.json({ approvals: approvals.get(decodeURIComponent(approvalsFor)) ?? [] });
    if (url.pathname === "/api/sessions")
      return Response.json({ sessions: [...transcripts.keys()].map((id) => session(id)) });
    const id = url.pathname.match(/^\/api\/sessions\/([^/]+)$/)?.[1];
    if (id) {
      const all = transcripts.get(decodeURIComponent(id)) ?? [];
      const since = Number(url.searchParams.get("sinceSeq") ?? 0);
      const before = Number(url.searchParams.get("beforeSeq") ?? Infinity);
      const turns = Number(url.searchParams.get("tailTurns") ?? Infinity);
      if (holdTail && before === Infinity) await holdTail;
      const available = all.filter((e) => e.seq < before);
      const start = available.filter(isUserMessage).at(-turns)?.seq ?? 0;
      const items = available.filter((e) => e.seq >= Math.max(since, start));
      return Response.json({ items, earlierItems: available.length - items.length });
    }
    return Response.json({ contexts: [], items: [], crons: [] });
  },
});
after(env.close);

let cache: Record<string, any>;
let sessions: Record<string, any>;
let shell: Record<string, any>;
let conversations: Record<string, any>;

beforeEach(async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  env.dom.window.history.replaceState(null, "", "/");
  env.vite.moduleGraph.invalidateAll();
  shell = await env.vite.ssrLoadModule("/src/shell.ts");
  sessions = await env.vite.ssrLoadModule("/src/sessions.ts");
  cache = await env.vite.ssrLoadModule("/src/transcript-cache.ts");
  conversations = await env.vite.ssrLoadModule("/src/conversations.ts");
  shell.appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  shell.appState.currentView = "chats";
  shell.appState.mainEl = document.querySelector("main");
  requests.length = 0;
  holdTail = undefined;
  transcripts.clear();
  approvals.clear();
  failing.clear();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
function session(id: string, canContinue = true) {
  return {
    id,
    threadRef: `web:tester:${id}`,
    scopeId: "personal:tester",
    title: `Title ${id}`,
    canContinue,
  };
}
const mounted = () =>
  JSON.stringify(
    conversations.allConversations().find((conv: any) => conv.state.host?.isConnected)?.state.agent?.state.messages ??
      [],
  );

test("the cache evicts the least recently used session past its capacity", () => {
  cache.storeTranscript("a", page(0));
  for (let i = 1; i <= 200; i++) {
    cache.storeTranscript(`f${i}`, page(i));
    assert.ok(cache.cachedTranscript("a"), "a read refreshes recency");
  }
  assert.equal(cache.cachedTranscript("f1"), undefined, "the cache is bounded");
  for (let i = 201; i <= 400; i++) cache.storeTranscript(`f${i}`, page(i));
  assert.equal(cache.cachedTranscript("a"), undefined, "an unread entry ages out");
});

test("the cache also bounds the characters it holds", () => {
  const big = (seq: number) => ({ items: [entry(seq, "x".repeat(4_000_000))] });
  for (let i = 0; i < 5; i++) cache.storeTranscript(`big${i}`, big(i));
  assert.equal(cache.cachedTranscript("big0"), undefined);
  assert.ok(cache.cachedTranscript("big4"));
});

test("a page changes when it brings a new entry, pins, goal or runtime", () => {
  const base = { ...page(1, 2, 3), pins: [pin("p")] } as TranscriptPage;
  assert.equal(transcriptChanged(base, { ...page(1, 2, 3), pins: [pin("p")] } as TranscriptPage), false);
  assert.equal(transcriptChanged(base, page(2, 3)), true, "pins dropped");
  assert.equal(transcriptChanged(page(1, 2, 3), page(2, 3)), false, "a trimmed tail");
  assert.equal(transcriptChanged(base, { ...page(2, 3, 4), pins: [pin("p")] } as TranscriptPage), true);
  assert.equal(
    transcriptChanged(base, { ...page(1, 2, 3), pins: [pin("p")], goal: { objective: "x" } } as TranscriptPage),
    true,
  );
});

async function visitThenLeave(id: string, canContinue = true) {
  transcripts.set("other", [entry(0, "other chat")]);
  await sessions.openSession(session(id, canContinue));
  await sessions.openSession(session("other"));
  await settle();
  requests.length = 0;
}

test("the latest rows paint before older cached history without losing the full transcript", async () => {
  shell.appState.me.permissions = ["bot-first"];
  const history = page(0, 1, 2, 3, 4, 5);
  transcripts.set("long", history.items);
  const tail = page(2, 3, 4, 5);
  cache.storeTranscript("long", tail);
  cache.replaceCachedWindow("long", tail, history);
  await sessions.openSession(session("long"));
  const stack = () => document.querySelector(".message-stack")!.textContent!;
  assert.match(stack(), /message 5/);
  assert.doesNotMatch(stack(), /message 0/);
  assert.match(mounted(), /message 0/);
  const earlier = () => document.querySelector<HTMLButtonElement>(".earlier-messages-btn")!.click();
  earlier();
  await settle();
  assert.match(stack(), /message 2/);
  assert.doesNotMatch(stack(), /message 0/);
  earlier();
  await settle();
  assert.match(stack(), /message 0[\s\S]*message 5/);
});

test("a switch loads the current and previous turns, then pages back on demand", async () => {
  transcripts.set("a", page(0, 1, 2, 3, 4, 5, 6).items);
  await sessions.openSession(session("a"));
  assert.doesNotMatch(mounted(), /message 3/);
  assert.match(mounted(), /message 4.*message 5.*message 6/);
  document.querySelector<HTMLButtonElement>(".earlier-messages-btn")!.click();
  await settle();
  assert.ok(requests.includes("/api/sessions/a?tailTurns=25&beforeSeq=4"));
  assert.match(mounted(), /message 0.*message 3.*message 4.*message 6/);
});

test("a message link opens its target without making later switches replay that history", async () => {
  const { openSessionAtMessage } = await env.vite.ssrLoadModule("/src/open-message.ts");
  transcripts.set("a", page(0, 1, 2, 3, 4, 5, 6, 7).items);
  transcripts.set("other", [entry(0, "other chat")]);
  await openSessionAtMessage("a", 0, async () => session("a"));
  assert.match(mounted(), /message 0.*message 7/);
  await sessions.openSession(session("other"));
  await sessions.openSession(session("a"));
  assert.doesNotMatch(mounted(), /message 3/);
  assert.match(mounted(), /message 4.*message 7/);
  document.querySelector<HTMLButtonElement>(".earlier-messages-btn")!.click();
  await settle();
  assert.match(mounted(), /message 0.*message 7/);
});

test("a short cached view fills from the refreshed tail without losing the newest reply", async () => {
  transcripts.set("a", page(0, 1, 2, 3, 4, 5, 6, 7).items);
  await visitThenLeave("a");
  transcripts.get("a")!.push(...page(8, 9).items);
  const held = Promise.withResolvers<void>();
  holdTail = held.promise;
  await sessions.openSession(session("a"));
  const scroller = document.querySelector(".chat-scroll")!;
  Object.defineProperties(scroller, {
    clientHeight: { value: 300 },
    scrollHeight: { get: () => scroller.querySelectorAll(".user-row").length * 100 },
  });
  await settle();
  assert.match(mounted(), /message 7/);
  assert.ok(!requests.some((path) => path.includes("beforeSeq=")));
  held.resolve();
  await settle();
  assert.deepEqual(
    requests.filter((path) => path.includes("beforeSeq=")),
    ["/api/sessions/a?tailTurns=2&beforeSeq=6"],
  );
  assert.match(mounted(), /message 2.*message 5.*message 6.*message 9/);
  await sessions.openSession(session("other"));
  transcripts.get("a")!.push(...page(10, 11).items);
  requests.length = 0;
  await sessions.openSession(session("a"));
  assert.match(mounted(), /message 2.*message 9/, "the next switch reuses the filled viewport");
  await settle();
  assert.match(mounted(), /message 4.*message 7.*message 8.*message 11/);
  assert.doesNotMatch(mounted(), /message 2/);
  assert.ok(!requests.some((path) => path.includes("beforeSeq=")));
});

test("revisiting a session mounts from cache at once, then refreshes the tail in the background", async () => {
  transcripts.set("a", [entry(0, "first question"), entry(1, "first answer")]);
  await visitThenLeave("a");
  transcripts.get("a")!.push(entry(2, "follow up question"), entry(3, "fresh answer"));

  const opening = sessions.openSession(session("a"));
  assert.equal(document.querySelector(".chat-loading"), null, "no loading pane on a cache hit");
  assert.match(mounted(), /first answer/);
  assert.doesNotMatch(mounted(), /fresh answer/);
  await opening;
  await settle();

  assert.deepEqual(
    requests.filter((path) => path.startsWith("/api/sessions/a?")),
    ["/api/sessions/a?tailTurns=2"],
  );
  assert.match(mounted(), /fresh answer/);
  assert.match(mounted(), /first answer/);
  assert.deepEqual(
    cache.cachedTranscript("a").items.map((e: { seq: number }) => e.seq),
    [0, 1, 2, 3],
  );
});

test("an unchanged session is not redrawn and keeps its cached page", async () => {
  transcripts.set("a", [entry(0, "first question"), entry(1, "first answer")]);
  await visitThenLeave("a");
  const before = cache.cachedTranscript("a");
  await sessions.openSession(session("a"));
  await settle();
  assert.equal(cache.cachedTranscript("a"), before);
  assert.match(mounted(), /first answer/);
});

test("a pending approval lands on the refreshed transcript of a revisited chat", async () => {
  transcripts.set("a", [entry(0, "first question"), entry(1, "first answer")]);
  await visitThenLeave("a");
  transcripts.get("a")!.push(entry(2, "run it"), entry(3, "running"));
  approvals.set("a", [{ requestId: "ap1", command: "rm -rf build", reason: "needs approval" }]);

  await sessions.openSession(session("a"));
  await settle();
  await settle();

  assert.match(mounted(), /running/);
  assert.equal(mounted().split("ap1").length - 1, 1, "attached exactly once");
});

test("a read-only session mounts from cache and remounts with the refreshed tail", async () => {
  transcripts.set(
    "ro",
    Array.from({ length: 10 }, (_, i) => entry(i, `archived ${i}`)),
  );
  await visitThenLeave("ro", false);
  transcripts.get("ro")!.push(entry(10, "late arrival"));

  const opening = sessions.openSession(session("ro", false));
  assert.equal(document.querySelector(".chat-loading"), null);
  assert.ok(document.querySelector(".readonly-chat"));
  await opening;
  await settle();
  assert.match(document.body.textContent ?? "", /late arrival/);
  assert.deepEqual(
    cache.cachedTranscript("ro").items.map((e: { seq: number }) => e.seq),
    [8, 9, 10],
  );
});

test("a failed refresh keeps the cached view and drops the cache entry", async () => {
  transcripts.set("a", [entry(0, "first question"), entry(1, "first answer")]);
  await visitThenLeave("a");
  failing.add("/api/sessions/a?tailTurns=2");

  await sessions.openSession(session("a"));
  assert.match(mounted(), /first answer/);
  await settle();

  assert.match(mounted(), /first answer/);
  assert.equal(cache.cachedTranscript("a"), undefined, "retry opens cold");
});

test("the first click paints the warmed turn synchronously then reconciles newer replies", async () => {
  transcripts.set("a", [entry(0, "start"), entry(1, "one"), entry(2, "next"), entry(3, "two")]);
  await cache.warmTranscripts(["a"]);
  transcripts.get("a")!.push(entry(4, "new question"), entry(5, "three"));
  const opening = sessions.openSession(session("a"));
  assert.match(mounted(), /two/);
  assert.doesNotMatch(mounted(), /new question/);
  await opening;
  await settle();
  assert.match(mounted(), /next.*two.*new question.*three/);
});

test("signing out clears the cache", async () => {
  transcripts.set("a", [entry(0, "first question"), entry(1, "first answer")]);
  await visitThenLeave("a");
  assert.ok(cache.cachedTranscript("a"));
  transcripts.set("late", [entry(0, "prior account")]);
  const warm = cache.warmTranscripts(["late"]);
  shell.renderAuthGate({ kind: "portal" });
  await warm;
  assert.equal(cache.cachedTranscript("late"), undefined);
  assert.equal(cache.cachedTranscript("a"), undefined);
});

test("a burst of nudges for a cached chat refreshes its tail once, a second later", async () => {
  transcripts.set("a", [entry(0, "first question"), entry(1, "first answer")]);
  await visitThenLeave("a");
  transcripts.get("a")!.push(entry(2, "from another device"), entry(3, "reply"));

  cache.refreshCachedTranscript("a");
  cache.refreshCachedTranscript("a");
  cache.refreshCachedTranscript("never-opened");
  await settle();
  const fetched = () => requests.filter((path) => path.startsWith("/api/sessions/"));
  assert.deepEqual(fetched(), [], "debounced");
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await settle();

  assert.deepEqual(fetched(), ["/api/sessions/a?tailTurns=2"]);
  assert.deepEqual(
    cache.cachedTranscript("a").items.map((e: { seq: number }) => e.seq),
    [0, 1, 2, 3],
  );
});

test("a refresh fetches only entries after the loaded window and keeps that window", async () => {
  transcripts.set(
    "a",
    [0, 1, 2, 3, 4, 5, 6, 7].map((seq) => entry(seq, `message ${seq}`)),
  );
  await sessions.openSession(session("a"));
  await settle();
  transcripts.get("a")!.push({ ...entry(8, "late reply"), replacesSeq: 7 });
  requests.length = 0;
  const conv = conversations.allConversations().find((c: any) => c.state.host?.isConnected);
  conv.onDelivery(conv.state.threadRef);
  await settle();
  assert.deepEqual(
    requests.filter((path) => path.startsWith("/api/sessions/a?")),
    ["/api/sessions/a?sinceSeq=8"],
  );
  assert.match(mounted(), /message 4[\s\S]*late reply/);
  assert.equal(mounted().includes("message 7"), false);
  assert.equal(conv.state.transcriptAnchorSeq, 4);
});
