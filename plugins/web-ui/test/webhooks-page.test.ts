import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const webhooks = [
  {
    id: "w1",
    ownerScopeId: "personal:tester",
    owner: "tester",
    title: "Issue triage",
    action: "Triage each new issue.",
    verification: { scheme: "github", secret: "***" },
    enabled: true,
    createdAt: 1,
    lastFiredAt: 2,
    url: "https://core.test/v1/webhooks/incoming/w1",
  },
  {
    id: "w2",
    ownerScopeId: "personal:tester",
    owner: "tester",
    action: "Log failed payments.",
    verification: { scheme: "stripe", secret: "***" },
    enabled: false,
    createdAt: 3,
    url: "https://core.test/v1/webhooks/incoming/w2",
  },
];
const posts: Array<{ path: string; body: unknown }> = [];

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/webhooks" },
  fetch: (input, init) => {
    const path = String(input);
    if (init?.method === "POST") posts.push({ path, body: JSON.parse(String(init.body ?? "{}")) });
    if (path === "/api/contexts") return Promise.resolve(Response.json({ contexts: [] }));
    if (path === "/api/webhooks" && init?.method === "POST") {
      const created = { ...webhooks[1]!, id: "w3", action: "Summarize pushes.", enabled: true, url: webhooks[0]!.url };
      webhooks.push({ ...created, verification: { scheme: "github", secret: "***" } });
      return Promise.resolve(
        Response.json({
          webhook: { ...created, verification: { scheme: "github", secret: "s3cret" } },
          url: created.url,
        }),
      );
    }
    if (path === "/api/webhooks") return Promise.resolve(Response.json({ webhooks }));
    if (path.endsWith("/events")) return Promise.resolve(Response.json({ events: [] }));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("webhooks list by state, and a new one shows its URL and one-time secret on its own page", async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const { renderWebhooksPage } = await vite.ssrLoadModule("/src/webhooks.ts");
  appState.currentView = "webhooks";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  await renderWebhooksPage();
  assert.deepEqual(
    [...main.querySelectorAll(".cron-group")].map((group) => [
      group.querySelector(".cron-group-label")?.textContent?.trim(),
      ...[...group.querySelectorAll(".cron-row-title > span")].map((title) => title.textContent?.trim()),
    ]),
    [
      ["Listening1", "Issue triage"],
      ["Off1", "Log failed payments."],
    ],
  );

  main.querySelector<HTMLButtonElement>(".trigger-page-actions .btn.primary")!.click();
  const stripe = [...main.querySelectorAll<HTMLButtonElement>(".webhook-sender-tile")].find((tile) =>
    tile.textContent?.includes("Stripe"),
  )!;
  stripe.click();
  assert.equal(main.querySelector<HTMLInputElement>('input[name="secret"]')?.required, true);
  main.querySelector<HTMLButtonElement>(".webhook-sender-tile")!.click();
  assert.equal(main.querySelector('input[name="secret"]'), null);
  const action = main.querySelector<HTMLTextAreaElement>('textarea[name="action"]')!;
  action.value = "Summarize pushes.";
  action.dispatchEvent(new window.Event("input", { bubbles: true }));
  main.querySelector<HTMLFormElement>(".webhook-form")!.requestSubmit();
  await settle();
  assert.deepEqual(posts.at(-1), {
    path: "/api/webhooks",
    body: { action: "Summarize pushes.", verification: { scheme: "github" } },
  });
  assert.deepEqual(
    [...main.querySelectorAll(".webhook-connect .trigger-copy-value")].map((value) => value.textContent),
    ["https://core.test/v1/webhooks/incoming/w1", "s3cret"],
  );
  main.querySelector<HTMLButtonElement>(".webhook-connect .btn")!.click();
  assert.equal(main.querySelector(".webhook-connect"), null);
});
