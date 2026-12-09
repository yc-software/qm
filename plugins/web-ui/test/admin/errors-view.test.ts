import assert from "node:assert/strict";
import test from "node:test";
import { mountPage } from "./fixture.ts";

const scopes = { scopes: [{ scopeId: "personal:alice", label: "Alice" }] };

test("errors escape diagnostics, link scopes and sessions, and page through offsets", async () => {
  const message = "<img src=x onerror=alert(1)>\nfull diagnostic";
  const f = await mountPage("/settings/errors", {
    "/scopes": scopes,
    "/errors": ({ url }) => ({
      errors: [{ ts: 1, category: "turn", code: "failed", message, scopeLabel: "personal:alice", sessionId: "s1" }],
      total: 120,
      limit: 50,
      offset: Number(url.searchParams.get("offset")),
    }),
  });
  await f.settle();
  assert.equal(f.host.querySelector("tbody img"), null);
  assert.equal(f.host.querySelector(".error-full")!.textContent, message);
  assert.deepEqual(
    [...f.host.querySelectorAll("th")].map((e) => e.textContent),
    ["Category", "Code", "Message", "Scope", "Session", "Time"],
  );
  const links = [...f.host.querySelectorAll<HTMLAnchorElement>("tbody a")].map((a) => a.getAttribute("href"));
  assert.deepEqual(links, [
    "/settings/errors?scope=personal%3Aalice",
    "/settings/history?scope=personal%3Aalice&session=s1",
  ]);
  assert.equal(f.host.querySelector("tbody a")!.textContent, "Alice");
  f.host.querySelectorAll<HTMLButtonElement>(".pager .page")[1]!.click();
  await f.settle();
  assert.equal(f.requests.at(-1)!.url.search, "?scope=org%3Aacme&limit=50&offset=50");
  f.close();
});

test("scoped errors hide the scope column and audit and egress render their rows", async () => {
  const f = await mountPage("/settings/errors?scope=personal:alice", {
    "/scopes": scopes,
    "/errors": { errors: [] },
    "/audit": { events: [{ principalId: "admin", action: "delete", resource: "skill", ts: 1 }] },
    "/egress": {
      records: [{ host: "example.com", allowed: false, source: "broker", slug: "gh" }],
      total: 1,
      denied: 1,
    },
  });
  await f.settle();
  assert.equal(f.host.querySelector(".empty")!.textContent, "No errors recorded for this scope.");
  assert.equal(f.host.querySelector<HTMLSelectElement>("select")!.value, "personal:alice");
  f.window.history.pushState(null, "", "/settings/audit");
  await f.mount();
  await f.settle();
  assert.equal(f.host.querySelector(".flag-err")!.textContent, "delete");
  f.window.history.pushState(null, "", "/settings/egress");
  await f.mount();
  await f.settle();
  assert.match(f.host.querySelector(".pane-subtitle")!.textContent!, /1 call · 1 denied request/);
  assert.ok(f.host.textContent!.includes("cred:gh"));
  f.close();
});

test("log data starts alongside scope labels and revisits fetch fresh data", async () => {
  let release!: (value: object) => void;
  const f = await mountPage("/settings/users", {
    "/users": { users: [], grants: [], externalUsers: [] },
    "/scopes": () => new Promise((resolve) => (release = resolve)),
    "/errors": { errors: [{ code: "failure", message: "diagnostic", ts: 1 }] },
  });
  f.window.history.pushState(null, "", "/settings/errors");
  const mounting = f.mount();
  await f.settle();
  assert.deepEqual(
    f.requests.filter((r) => r.path === "/errors" || r.path === "/scopes").map((r) => r.path),
    ["/errors", "/scopes"],
  );
  release({ scopes: [] });
  await mounting;
  await f.settle();
  assert.match(f.host.textContent!, /diagnostic/);
  await f.mount();
  assert.equal(f.requests.filter((r) => r.path === "/errors").length, 2);
  f.close();
});

test("egress holds skeleton rows under the real log columns until the records arrive", async () => {
  let arrive!: (value: object) => void;
  const f = await mountPage("/settings/audit", {
    "/scopes": scopes,
    "/audit": { events: [] },
    "/egress": () => new Promise((resolve) => (arrive = resolve)),
  });
  f.window.history.pushState(null, "", "/settings/egress");
  const mounted = f.mount();
  await f.settle();
  const headers = () => [...f.host.querySelectorAll("th")].map((e) => e.textContent);
  const columns = ["Host", "Status", "Source", "Scope", "Principal", "Detail", "Time"];
  assert.equal(f.host.querySelector("[role='status']")!.textContent, "Loading egress…");
  assert.deepEqual(headers(), columns);
  assert.equal(f.host.querySelectorAll("tbody tr").length, 12);
  arrive({ records: [{ host: "api.example.com", allowed: true, status: "ok", ts: 1 }], total: 1 });
  await mounted;
  await f.settle();
  assert.equal(f.host.querySelector("[aria-hidden='true'] table"), null);
  assert.deepEqual(headers(), columns);
  assert.equal(f.host.querySelector("tbody td")!.textContent, "api.example.com");
  f.close();
});
