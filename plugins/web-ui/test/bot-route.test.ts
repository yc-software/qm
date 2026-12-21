import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const { vite, dom, close } = await browserEnv();
after(close);

test("a new chat has no bot until one is picked by hand", async () => {
  const { createBotRoute } = await vite.ssrLoadModule("/src/bot-route.ts");
  const { personasState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const { html, render } = await vite.ssrLoadModule("lit");
  personasState.list = [{ id: "p1", name: "Atlas", description: "Books travel", icon: { kind: "emoji", value: "🧭" } }];
  const host = dom.window.document.createElement("div");
  const draw = (): void => render(html`${route.button()}${route.notice()}`, host);
  const route = createBotRoute(draw, () => false);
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
  assert.equal(route.target(), null);
  pick("Atlas");
  assert.equal(route.target()?.name, "Atlas");
  assert.match(host.querySelector(".route-note")?.textContent ?? "", /^Sending to Atlas\.$/);
  const failedSend = (): void => {
    const choice = route.choice();
    route.reset();
    route.restore(choice);
    draw();
  };
  failedSend();
  assert.equal(route.target()?.name, "Atlas", "a failed send keeps the bot it was going to");
  host.querySelector<HTMLButtonElement>(".route-bot-x")!.click();
  assert.equal(route.target(), null);

  pick("No bot");
  const stale = route.choice();
  route.reset();
  pick("Atlas");
  route.restore(stale);
  assert.equal(route.target()?.name, "Atlas", "a late failure never overrides a newer choice");
});
