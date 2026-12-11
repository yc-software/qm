import assert from "node:assert/strict";
import test, { after } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { browserEnv } from "./browser-env.ts";

const asked: string[] = [];
const saved: unknown[] = [];
const { vite, dom, close } = await browserEnv({
  fetch: (input, init) => {
    const path = String(input);
    if (path === "/api/personas/route") {
      asked.push((JSON.parse(String(init?.body)) as { draft: string }).draft);
      return Promise.resolve(Response.json({ personaId: "p1" }));
    }
    if (path === "/api/ui-state" && init?.method === "PUT") saved.push(JSON.parse(String(init.body)));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

test("the bot picker is always shown: a typing pause suggests a bot, X declines it, and the menu picks one by hand", async () => {
  const { createBotRoute } = await vite.ssrLoadModule("/src/bot-route.ts");
  const { personasState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const { botRouting } = await vite.ssrLoadModule("/src/core-bridge.ts");
  const { html, render } = await vite.ssrLoadModule("lit");
  personasState.list = [{ id: "p1", name: "Atlas", description: "Books travel", icon: { kind: "emoji", value: "🧭" } }];
  const host = dom.window.document.createElement("div");
  const draw = (): void => render(html`${route.button()}${route.notice()}`, host);
  const route = createBotRoute(
    draw,
    () => false,
    () => {},
  );
  const pick = (name: string): void => {
    host.querySelector<HTMLButtonElement>(".route-bot")!.click();
    assert.equal(host.querySelector<HTMLElement>(".route-menu")!.hidden, false);
    [...host.querySelectorAll<HTMLButtonElement>(".route-menu .menu-option")]
      .find((option) => option.textContent?.includes(name))!
      .click();
    assert.equal(host.querySelector<HTMLElement>(".route-menu")!.hidden, true);
  };
  dom.window.document.body.append(host);
  draw();
  assert.ok(host.querySelector(".route-bot"), "the picker is there before any bot is suggested");

  route.consider("book a fl", true);
  route.consider("book a flight", true);
  assert.equal(route.target(), null, "nothing is nominated before the model answers");
  await pause(500);
  assert.deepEqual(asked, ["book a flight"], "one call, for the draft as it stood at the pause");
  assert.equal(route.target()?.name, "Atlas");

  assert.equal(route.consider("book a flight", false), true, "an ineligible composer drops the nomination");
  assert.equal(route.target(), null);
  route.consider("book a flight", true);
  await pause(500);
  assert.equal(route.target()?.name, "Atlas");

  host.querySelector<HTMLButtonElement>(".route-bot-x")!.click();
  assert.equal(route.target(), null);
  assert.match(host.textContent ?? "", /Not sending to Atlas\./);
  route.consider("book a flight to nyc", true);
  await pause(500);
  assert.equal(asked.length, 2, "a declined message is not asked about again");

  host.querySelector<HTMLButtonElement>(".route-note button")!.click();
  assert.equal(botRouting(), false);
  assert.deepEqual(
    saved.map((s) => ({ key: (s as { key: string }).key, value: (s as { value: boolean }).value })),
    [{ key: "bot-routing", value: false }],
  );
  assert.match(host.textContent ?? "", /Bot suggestions are off/);

  pick("Atlas");
  assert.equal(route.target()?.name, "Atlas");
  assert.match(host.querySelector(".route-note")?.textContent ?? "", /^Sending to Atlas\.$/);
  route.consider("book a flight to nyc tomorrow", true);
  await pause(500);
  assert.equal(asked.length, 2, "a bot picked by hand is not second-guessed");
  assert.equal(route.target()?.name, "Atlas");
  const failedSend = (): void => {
    const choice = route.choice();
    route.reset();
    route.restore(choice);
    draw();
  };
  failedSend();
  assert.equal(route.target()?.name, "Atlas", "a failed send keeps the bot it was going to");
  route.reset();
  route.consider("fly me to rome", true);
  await pause(500);
  const asks = asked.length;
  failedSend();
  route.consider("fly me to rome", true);
  await pause(500);
  assert.equal(asked.length, asks, "a restored suggestion is not asked for again");
  assert.match(host.textContent ?? "", /Click X/, "a failed send keeps a suggestion a suggestion");

  pick("No bot");
  const stale = route.choice();
  route.reset();
  pick("Atlas");
  route.restore(stale);
  assert.equal(route.target()?.name, "Atlas", "a late failure never overrides a newer choice");
});

test("the bot menu leads with recently used bots, ranks matches as you type, and Enter sends to the top one", async () => {
  const { createBotRoute } = await vite.ssrLoadModule("/src/bot-route.ts");
  const { personasState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const { sessionsState } = await vite.ssrLoadModule("/src/sessions.ts");
  const { render } = await vite.ssrLoadModule("lit");
  const icon = { kind: "emoji", value: "🧭" };
  personasState.list = ["Atlas", "Ledger", "Scout", "Travel Desk"].map((name) => ({ id: name, name, icon }));
  sessionsState.list = [
    { id: "a", createdAt: 1, lastActivityAt: 30, personaId: "Scout" },
    { id: "b", createdAt: 1, lastActivityAt: 10, personaId: "Ledger" },
    { id: "c", createdAt: 40 },
    { id: "d", createdAt: 1, lastActivityAt: 50, personaId: "deleted" },
    { id: "e", createdAt: 20, personaId: "Ledger" },
  ];
  const host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  let drafted = 0;
  const route = createBotRoute(
    () => render(route.button(), host),
    () => false,
    () => drafted++,
  );
  render(route.button(), host);
  const shown = () => [...host.querySelectorAll(".route-menu .menu-option-label")].map((label) => label.textContent);
  const type = (text: string): void => {
    const input = host.querySelector<HTMLInputElement>(".route-menu input")!;
    assert.equal(dom.window.document.activeElement, input, "the open menu has the cursor in its search");
    input.value = text;
    input.dispatchEvent(new dom.window.Event("input"));
  };

  host.querySelector<HTMLButtonElement>(".route-bot")!.click();
  const heads = () => [...host.querySelectorAll(".route-menu-head")].map((head) => head.textContent);
  assert.deepEqual(shown(), ["Scout", "Ledger", "Atlas", "Travel Desk", "No bot"]);
  assert.deepEqual(heads(), ["Send to", "Recent", "Other bots"]);
  assert.match(host.querySelector(".chat-search-kbd")!.closest(".menu-option")!.textContent!, /Scout/);
  type("t");
  assert.deepEqual(shown(), ["Travel Desk", "Scout", "Atlas"], "word starts first, then the latest used");
  type("LED");
  assert.deepEqual(shown(), ["Ledger"]);
  type("zz");
  assert.match(host.textContent ?? "", /No bots found/);
  type("at");
  const enter = { key: "Enter", bubbles: true, cancelable: true };
  const search = host.querySelector(".route-menu input")!;
  search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { ...enter, isComposing: true }));
  assert.equal(route.target(), null, "an IME confirming its text does not pick a bot");
  search.dispatchEvent(new dom.window.KeyboardEvent("keydown", enter));
  assert.equal(route.target()?.name, "Atlas");
  assert.equal(drafted, 1, "a pick puts the cursor back in the message");

  host.querySelector<HTMLButtonElement>(".route-bot")!.click();
  assert.deepEqual(shown(), ["Scout", "Ledger", "Atlas", "Travel Desk", "No bot"], "reopening starts a fresh search");
});
