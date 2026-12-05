import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const row = {
  id: "s1",
  name: "deploy",
  description: "Ship it",
  scope: "group",
  scopeId: "group:ops",
  source: "native",
  status: "published",
  editable: true,
};
const puts: unknown[] = [];

const { vite, close } = await browserEnv({
  fetch: (input, init) => {
    if (init?.method === "PUT") {
      puts.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json({ skill: { id: "s1" } }));
    }
    if (String(input).includes("/api/skills/s1"))
      return Promise.resolve(Response.json({ skill: { ...row, body: "Old" } }));
    return Promise.resolve(Response.json({}));
  },
});
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("a shared edit publishes only the exact text that was confirmed", async () => {
  const { render } = await vite.ssrLoadModule("lit");
  const { showSkillPage, skillPageTpl } = await vite.ssrLoadModule("/src/skill-page.ts");
  const host = document.createElement("div");
  document.body.append(host);
  const deps = {
    redraw: () => render(skillPageTpl(deps), host),
    back() {},
    open() {},
    use() {},
    reload: async () => {},
    find: () => undefined,
    archive() {},
    restore() {},
    variants: () => [],
    homes: () => [],
    busy: () => false,
  };
  showSkillPage(row, deps);
  await settle();
  host.querySelector<HTMLButtonElement>(".skill-edit-trigger")!.click();
  deps.redraw();
  const type = (text: string) => {
    const sheet = host.querySelector<HTMLTextAreaElement>(".skill-sheet-input")!;
    sheet.value = text;
    sheet.dispatchEvent(new window.Event("input"));
  };
  const save = host.querySelector<HTMLButtonElement>(".skill-save")!;
  type("Confirmed");
  save.click();
  assert.ok(save.textContent!.includes("Publish to"));
  type("Changed after confirming");
  save.click();
  await settle();
  assert.deepEqual(puts, []);
  assert.ok(save.textContent!.includes("Publish to"));
  save.click();
  await settle();
  assert.deepEqual(puts, [{ description: "Ship it", body: "Changed after confirming" }]);
});
