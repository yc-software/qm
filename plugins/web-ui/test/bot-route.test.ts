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
  const route = createBotRoute(draw, () => false);
  const pick = (name: string): void => {
    host.querySelector<HTMLButtonElement>(".route-bot")!.click();
    assert.equal(host.querySelector<HTMLElement>(".route-menu")!.hidden, false);
    [...host.querySelectorAll<HTMLButtonElement>(".route-menu .slash-option")]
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

test("the bot menu is driven from the keyboard: typing narrows it, arrows move, Enter picks, Escape leaves", async () => {
  const { createBotRoute } = await vite.ssrLoadModule("/src/bot-route.ts");
  const { personasState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const { render } = await vite.ssrLoadModule("lit");
  personasState.list = ["Atlas", "Cron Doctor", "Cron Watcher"].map((name, i) => ({
    id: `k${i}`,
    name,
    description: "",
  }));
  const { document, KeyboardEvent, InputEvent } = dom.window;
  const host = document.createElement("form");
  host.className = "composer-wrap";
  const composer = document.createElement("textarea");
  composer.className = "composer-input";
  const elsewhere = document.createElement("textarea");
  document.body.append(elsewhere, host);
  const draw = (): void => render([composer, route.button()], host);
  const route = createBotRoute(draw, () => false);
  draw();
  const filter = host.querySelector<HTMLInputElement>(".route-filter input")!;
  const menu = host.querySelector<HTMLElement>(".route-menu")!;
  const press = (key: string): boolean =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const options = (): string[] => [...menu.querySelectorAll(".slash-option")].map((o) => o.textContent!.trim());

  elsewhere.focus();
  host.querySelector<HTMLButtonElement>(".route-bot")!.click();
  assert.equal(document.activeElement, filter, "opening the menu puts the cursor in its filter");
  filter.value = "cron";
  filter.dispatchEvent(new InputEvent("input", { bubbles: true }));
  assert.deepEqual(options(), ["Cron Doctor", "Cron Watcher"]);
  press("ArrowDown");
  assert.equal(menu.querySelector(".slash-option.active")?.textContent?.trim(), "Cron Watcher");
  assert.equal(press("Enter"), false, "Enter picks the bot instead of submitting the composer");
  assert.deepEqual([route.target()?.name, menu.hidden, document.activeElement], ["Cron Watcher", true, composer]);

  elsewhere.focus();
  host.querySelector<HTMLButtonElement>(".route-bot")!.click();
  assert.deepEqual([filter.value, options().length], ["", 4], "reopening starts from the whole list");
  assert.equal(menu.querySelector(".slash-option.active")?.textContent?.trim(), "Cron Watcher");
  filter.value = "zzz";
  filter.dispatchEvent(new InputEvent("input", { bubbles: true }));
  press("Enter");
  assert.match(menu.textContent ?? "", /No bots match “zzz”/);
  press("Escape");
  assert.deepEqual([route.target()?.name, menu.hidden, document.activeElement], ["Cron Watcher", true, composer]);
  host.querySelector<HTMLButtonElement>(".route-bot")!.focus();
  press("ArrowDown");
  press("Escape");
  assert.equal(
    document.activeElement,
    host.querySelector(".route-bot"),
    "Escape returns to the button it was opened from",
  );
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  assert.equal(filter.dispatchEvent(enter), false, "Enter in the filter of a closed menu still cannot submit");
});
