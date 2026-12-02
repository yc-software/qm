import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const puts: unknown[] = [];
const { vite, close } = await browserEnv({
  fetch: (_input, init) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      return Promise.resolve(
        Response.json({ policy: { orders: "", bots: body.bots, ambientEnabled: null, updatedAt: 2 } }),
      );
    }
    return Promise.resolve(
      Response.json({
        policy: {
          orders: "",
          bots: { B01BUILD: { name: "Build" } },
          otherBots: [{ id: "B02NEWS", name: "News" }],
          ambientEnabled: null,
          updatedAt: 1,
        },
      }),
    );
  },
});
after(close);

test("the bot list shows trigger and recently seen bots by name and ID, and saves the checked ones", async () => {
  const { render } = await vite.ssrLoadModule("lit");
  const { loadAmbientPolicy, ambientPolicySection } = await vite.ssrLoadModule("/src/ambient-policy.ts");
  const host = document.createElement("div");
  document.body.append(host);
  const draw = () => render(ambientPolicySection("channel:C"), host);
  await loadAmbientPolicy("channel:C", draw);
  const rows = [...host.querySelectorAll(".ambient-bot-row")];
  assert.deepEqual(
    rows.map((r) => [
      r.querySelector(".ambient-bot-name")!.textContent,
      r.querySelector(".ambient-bot-id")!.textContent,
      r.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked,
    ]),
    [
      ["Build", "B01BUILD", true],
      ["News", "B02NEWS", false],
    ],
  );
  const news = rows[1]!.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  news.checked = true;
  news.dispatchEvent(new window.Event("change"));
  draw();
  host.querySelector<HTMLButtonElement>(".ambient-policy-actions .btn.primary")!.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual((puts[0] as { bots: unknown }).bots, { B01BUILD: { name: "Build" }, B02NEWS: { name: "News" } });
});
