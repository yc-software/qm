import assert from "node:assert/strict";
import test from "node:test";
import { mountPage } from "./fixture.ts";

const DATA = {
  window: { from: "2026-09-01", to: "2026-09-04", bucket: "day" },
  org: { costUsd: 6, calls: 3 },
  series: [{ day: "2026-09-02", live: { costUsd: 4 }, background: { sources: { cron: { costUsd: 2 } } } }],
  people: [
    {
      userId: "u-alex",
      principalId: "alex@example.com",
      costUsd: 4,
      live: { costUsd: 4 },
      tokens: 10,
      cacheHitRatio: null,
    },
    { userId: null, principalId: "U0OLD", costUsd: 0, live: { costUsd: 0 }, tokens: 0, cacheHitRatio: null },
  ],
  scopes: [],
  crons: [{ cronId: "cr1", scopeId: "personal:alex@example.com", costUsd: 2, info: { title: "Digest" } }],
  models: [],
  providers: [
    { provider: "openai", billing: "personal_account", costUsd: 5 },
    { provider: null, billing: null, costUsd: 1 },
  ],
};

test("spend: custom window query, chart, rows linking to user and cron runs, and custom range apply", async () => {
  const page = await mountPage("/settings/spend?from=2026-09-01&to=2026-09-04", { "GET /spend": DATA });
  await page.settle();
  const query = page.requests.find((r) => r.path === "/spend")!.url.search;
  assert.equal(query, "?from=2026-09-01&to=2026-09-04&bucket=day");
  assert.equal(page.document.querySelectorAll(".spend-column").length, 3);
  const hrefs = [...page.document.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  assert.ok(hrefs.includes("/settings/user?user=u-alex"));
  assert.ok(hrefs.includes("/settings/user?user=U0OLD"), "spend from someone with no user row links by sign-in");
  assert.ok(hrefs.includes("/settings/history?scope=personal%3Aalex%40example.com&kind=cron&cron=cr1"));
  assert.ok(hrefs.includes("/settings/spend?range=7d"));
  assert.match(page.host.textContent!, /OpenAI\s*Personal account\s*\$5\.00/);
  assert.match(page.host.textContent!, /Unknown\s*Unknown\s*\$1\.00/);
  const [first, last] = page.document.querySelectorAll<HTMLInputElement>(".spend-custom input");
  first!.value = "2026-09-10";
  last!.value = "2026-09-05";
  page.document.querySelector(".spend-custom")!.dispatchEvent(new page.window.Event("submit", { cancelable: true }));
  await page.settle();
  assert.equal(page.location(), "/settings/spend?from=2026-09-05&to=2026-09-11");
  page.close();
});

test("spend as owner hides user-detail and history drill-down links", async () => {
  const page = await mountPage("/settings/spend", { "GET /spend": DATA }, { fullAdmin: false });
  await page.settle();
  assert.equal(page.host.querySelector('a[href*="/settings/user"]'), null);
  assert.equal(page.host.querySelector('a[href*="/settings/history"]'), null);
  assert.ok(page.host.textContent?.includes("alex@example.com"));
});
