import { item } from "../item-fixture.ts";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { mountPage, tabText } from "./fixture.ts";

const SCOPE = "personal:alice@example.com";
const scopes = ({ url }: { url: URL }) =>
  url.searchParams.has("q")
    ? {
        labels: {},
        matches: [
          { scopeId: "channel:C1", label: "#eng" },
          { scopeId: SCOPE, label: "" },
        ],
        more: true,
      }
    : { labels: { "channel:C1": "#eng" } };

test("the org-wide landing lists newest sessions with scope tags, a scope filter and snapshot tab counts", async () => {
  const page = await mountPage("/settings/history", {
    "/scopes": scopes,
    "/sessions": {
      sessions: [
        { id: "s1", category: "conversation", scopeId: "channel:C1", firstMessage: "hello", lastMessage: "bye" },
      ],
      counts: { conversation: 12, cron: 3400, background: 7 },
    },
  });
  await page.settle();
  const list = page.requests.find((r) => r.path === "/sessions")!.url.searchParams;
  assert.deepEqual(
    [...list],
    [
      ["scope", "org:acme"],
      ["limit", "50"],
      ["category", "conversation"],
    ],
  );
  const doc = page.document;
  assert.equal(doc.querySelector(".pane-title"), null);
  assert.deepEqual(
    [...doc.querySelectorAll(".resource-tabs a")].map((a) => [tabText(a), a.getAttribute("href")]),
    [
      ["Conversations 12", "/settings/history"],
      ["Cron runs 3,400", "/settings/history?kind=cron"],
      ["Background 7", "/settings/history?kind=background"],
    ],
  );
  assert.equal(doc.querySelector(".dense-tag")!.textContent, "#eng");
  assert.equal(doc.querySelector(".dense-name")!.textContent, "hello");
  assert.equal(doc.querySelector<HTMLAnchorElement>(".dense-row")!.getAttribute("href"), "/settings/history/s/s1");
  assert.equal(doc.querySelector(".pager"), null);
  const scopeReads = () => page.requests.filter((r) => r.path === "/scopes").map((r) => r.url.search);
  assert.deepEqual(scopeReads(), ["?view=picker&scope=channel%3AC1"]);
  doc.querySelector<HTMLButtonElement>(".scope-filter .menu-button")!.click();
  await page.settle();
  assert.deepEqual(
    [...doc.querySelectorAll(".scope-filter :is(.menu-option, .loadout-empty)")].map((e) => e.textContent!.trim()),
    ["All scopes", "#eng", "Alice", "Type to narrow the list."],
  );
  const search = doc.querySelector<HTMLInputElement>(".scope-filter input")!;
  search.value = "ali";
  mock.timers.enable({ apis: ["setTimeout"] });
  search.dispatchEvent(new page.window.Event("input"));
  mock.timers.tick(250);
  mock.timers.reset();
  await page.settle();
  assert.equal(scopeReads().at(-1), "?view=picker&q=ali");
  [...doc.querySelectorAll<HTMLButtonElement>(".scope-filter .menu-option")].at(-1)!.click();
  await page.settle();
  assert.equal(page.location(), "/settings/history?scope=" + encodeURIComponent(SCOPE));
  assert.equal(
    page.requests
      .filter((r) => r.path === "/sessions")
      .at(-1)!
      .url.searchParams.get("scope"),
    SCOPE,
  );
  page.close();
});

test("cron drill-downs and pages keep scope, kind, cron and cursor", async () => {
  const page = await mountPage(`/settings/history/scopes/${encodeURIComponent(SCOPE)}?kind=cron&cron=c1&cursor=17~s9`, {
    "/scopes": scopes,
    "/sessions": {
      sessions: [
        {
          id: "f1",
          category: "background",
          origin: { kind: "cron", cron: { title: "Digest" } },
          result: "Done",
          lastMessage: "chatter",
        },
      ],
      nextCursor: "9~s2",
    },
  });
  await page.settle();
  const list = page.requests.find((r) => r.path === "/sessions")!.url.searchParams;
  assert.equal(list.get("scope"), SCOPE);
  assert.equal(list.get("category"), "background");
  assert.equal(list.get("origin"), "cron");
  assert.equal(list.get("cron"), "c1");
  assert.equal(list.get("cursor"), "17~s9");
  const doc = page.document;
  assert.equal(doc.querySelector(".pane-title")!.textContent, "Digest");
  assert.equal(doc.querySelector(".dense-name")!.textContent, "Done");
  assert.equal(doc.querySelector(".dense-preview")!.textContent, "chatter");
  const [newest, older] = [...doc.querySelectorAll<HTMLButtonElement>(".pager .page")];
  assert.equal(newest!.disabled, false);
  older!.click();
  await page.settle();
  assert.equal(page.location(), `/settings/history?scope=${encodeURIComponent(SCOPE)}&kind=cron&cron=c1&cursor=9%7Es2`);
  assert.equal(
    page.requests
      .filter((r) => r.path === "/sessions")
      .at(-1)!
      .url.searchParams.get("cursor"),
    "9~s2",
  );
  page.close();
});

test("a session opens its transcript with paired tools, deliveries and session errors", async () => {
  const page = await mountPage("/settings/history?session=sess-1", {
    "/scopes": scopes,
    "/sessions/sess-1": {
      session: { scopeId: "channel:C1", createdAt: Date.now() },
      hasMore: true,
      items: [
        item("UserMessage", { seq: 1, text: "hello", body: { name: "Alice" }, createdAt: 1 }),
        item("ToolCall", { seq: 2, tool: "execute", callId: "a", body: { command: "ls" }, createdAt: 2 }),
        { ...item("ToolResult", { seq: 3, callId: "a", body: { stdout: "x" }, createdAt: 3 }), truncated: true },
        item("AgentMessage", { seq: 4, text: "reply", createdAt: 5 }),
      ],
      deliveryEvents: [
        { type: "outbound_delivery", destination: { type: "slack", target: "C1" }, text: "reply", createdAt: 4 },
      ],
    },
    "/sessions/sess-1/items/3": { item: item("ToolResult", { seq: 3, callId: "a", body: { stdout: "xyz" } }) },
    "/errors": { errors: [{ message: "boom\nstack", category: "tool", ts: Date.now() }] },
  });
  await page.settle();
  const request = page.requests.find((r) => r.path === "/sessions/sess-1")!.url.searchParams;
  assert.equal(request.get("scope"), "org:acme");
  assert.equal(request.get("limit"), "500");
  assert.equal(page.requests.find((r) => r.path === "/errors")!.url.searchParams.get("sessionId"), "sess-1");
  const doc = page.document;
  assert.deepEqual(
    [...doc.querySelectorAll(".transcript-stream > .entry .entry-label")].map((e) => e.textContent),
    ["Alice", "execute", "Slack delivery", "Assistant"],
  );
  const tool = doc.querySelector<HTMLDetailsElement>(".tool-entry")!;
  assert.equal(tool.querySelectorAll("pre").length, 0);
  tool.open = true;
  tool.dispatchEvent(new page.window.Event("toggle"));
  assert.deepEqual(
    [...tool.querySelectorAll("pre")].map((pre) => JSON.parse(pre.textContent!)),
    [
      { tool: "execute", callId: "a", command: "ls" },
      { callId: "a", stdout: "x" },
    ],
  );
  tool.querySelector("button")!.click();
  await page.settle();
  assert.equal(JSON.parse(tool.querySelectorAll("pre")[1]!.textContent!).stdout, "xyz");
  assert.match(doc.querySelector(".error-strip")!.textContent!, /1 error logged in this session[\s\S]*boom/);
  assert.equal(doc.querySelector(".load-earlier")!.getAttribute("href"), "/settings/history/s/sess-1?limit=2000");
  assert.equal(doc.querySelector(".pane-subtitle")!.textContent!.startsWith("#eng"), true);
  page.close();
});

test("a developer reaches a person's sessions from Users and unlocks them with a reason", async () => {
  const dana = { isAdmin: true, role: "owner", developer: true, scopeId: "org:acme" };
  const roster = await mountPage(
    "/settings/users",
    {
      "GET /users": { users: [{ principalId: "alice@example.com" }, { principalId: "dana@example.com", admin: dana }] },
    },
    { fullAdmin: false, developer: true },
  );
  await roster.settle();
  const href = "/settings/history?scope=" + encodeURIComponent(SCOPE);
  assert.equal(roster.document.querySelector("td a")!.getAttribute("href"), href);
  assert.deepEqual(
    [...roster.document.querySelectorAll("td .subline")].map((cell) => cell.textContent),
    ["member", "developer"],
  );
  roster.close();

  let unlocked: unknown;
  const page = await mountPage(
    href,
    {
      "/sessions": () =>
        unlocked
          ? { sessions: [{ id: "s1", firstMessage: "hello" }] }
          : Response.json({ error: "locked" }, { status: 403 }),
      "POST /unlocks": ({ body }) => ((unlocked = body), {}),
    },
    { fullAdmin: false, developer: true },
  );
  await page.settle();
  assert.match(page.host.textContent!, /Alice's sessions are locked/);
  const form = page.document.querySelector("form")!;
  form.querySelector("input")!.value = "stuck cron";
  form.dispatchEvent(new page.window.Event("submit", { cancelable: true }));
  await page.settle();
  assert.deepEqual(unlocked, { scope: SCOPE, reason: "stuck cron" });
  assert.equal(page.document.querySelector("select"), null);
  assert.equal(
    page.document.querySelector(".dense-row")!.getAttribute("href"),
    "/settings/history/s/s1?scope=" + encodeURIComponent(SCOPE),
  );
  page.close();
});
