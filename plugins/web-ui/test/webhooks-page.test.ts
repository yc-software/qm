import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const webhook = {
  id: "w1",
  ownerScopeId: "personal:tester",
  owner: "tester",
  title: "Security triage",
  action: "s",
  verification: { scheme: "hmac-sha256", secret: "***" },
  filters: [
    { path: "action", in: ["opened", "reopened"] },
    { path: "customer.name", in: ["Doe, Jane", " padded "] },
  ],
  enabled: true,
  createdAt: 1,
  url: "https://qm.example/v1/webhooks/incoming/w1",
};

const updates: unknown[] = [];
const created: unknown[] = [];

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/webhooks" },
  fetch: (input, init) => {
    const path = String(input);
    if (path === "/api/webhooks/w1/update") {
      const patch = JSON.parse(String(init?.body)) as { action?: string; filters?: typeof webhook.filters };
      updates.push(patch);
      Object.assign(webhook, patch);
      return Promise.resolve(Response.json({ webhook }));
    }
    if (init?.method === "POST" && path === "/api/webhooks") {
      created.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json({ webhook, url: webhook.url }));
    }
    if (path === "/api/contexts") return Promise.resolve(Response.json({ contexts: [] }));
    if (path === "/api/webhooks") return Promise.resolve(Response.json({ webhooks: [webhook] }));
    if (path.endsWith("/events")) return Promise.resolve(Response.json({ events: [] }));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

test("a webhook's action and filters are edited in place, and an emptied filter box clears them", async () => {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const { openWebhookById, renderWebhooksPage } = await vite.ssrLoadModule("/src/webhooks.ts");
  appState.currentView = "webhooks";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  openWebhookById("w1");
  await renderWebhooksPage();

  const original = structuredClone(webhook.filters);
  const edit = async (label: string, value?: string) => {
    const row = [...main.querySelectorAll(".field")].find((f) =>
      f.querySelector("label")?.textContent?.trim().startsWith(label),
    )!;
    row.querySelector<HTMLButtonElement>(".link-button")!.click();
    const textarea = main.querySelector<HTMLTextAreaElement>(`textarea[name="${label.toLowerCase()}"]`)!;
    if (value !== undefined) textarea.value = value;
    textarea.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  await edit("Filters");
  await edit("Action", "Post a summary of each new finding.");
  await edit("Filters", "action: opened");
  await edit("Filters", "");

  assert.deepEqual(updates, [
    { filters: original },
    { action: "Post a summary of each new finding." },
    { filters: [{ path: "action", in: ["opened"] }] },
    { filters: [] },
  ]);
  assert.match(main.textContent ?? "", /None — every event fires\./);
});

test("choosing a verification scheme keeps the typed action, shows its guidance and creates with it", async () => {
  const main = document.querySelector("main")!;
  [...main.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("New webhook"))!.click();
  main.querySelector<HTMLTextAreaElement>('textarea[name="action"]')!.value = "Triage it.";
  main.querySelector<HTMLButtonElement>(".menu-button")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".menu-option")].find((o) => o.textContent?.includes("Slack"))!.click();
  assert.equal(main.querySelector(".menu-label")?.textContent, "Slack");
  assert.match(main.textContent ?? "", /Slack app signing secret/);
  main.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(created, [{ action: "Triage it.", verification: { scheme: "slack" } }]);
});
