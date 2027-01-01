import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";

test("first render shows the saved cloud choice, including when unavailable, and follows the File menu", async (t) => {
  const env = await browserEnv({ fetch: async () => Response.json({ enabled: true }) });
  t.after(env.close);
  const saved = { recording: false, provider: "openai", availableProviders: ["local", "openai"] };
  let publish!: (state: typeof saved) => void;
  const chosen: string[] = [];
  const meetings = {
    state: async () => saved,
    setTranscriptionProvider: async (provider: string) => void chosen.push(provider),
    onState(cb: typeof publish) {
      publish = cb;
    },
  };
  Object.assign(window, { qmDesktop: { meetings } });
  const { render } = await env.vite.ssrLoadModule("lit");
  const { meetingsReady, meetingsPageParts } = await env.vite.ssrLoadModule("/src/meeting-note.ts");
  await meetingsReady();
  const main = document.querySelector("main")!;
  const redraw = () => render(meetingsPageParts({ redraw }).controls, main);
  const picker = () => main.querySelector("select")!;
  redraw();
  assert.equal(picker().value, "openai");
  publish({ ...saved, availableProviders: ["local"] });
  assert.equal(picker().value, "openai");
  assert.equal(main.querySelector("button")!.disabled, true);
  publish({ ...saved, provider: "local" });
  assert.equal(picker().value, "local");
  assert.equal(main.querySelector("button")!.disabled, false);
  const choose = (value: string) => {
    picker().value = value;
    picker().dispatchEvent(new window.Event("change"));
  };
  choose("openai");
  await new Promise(setImmediate);
  publish({ ...saved, provider: "openai", availableProviders: ["openai"] });
  choose("local");
  assert.deepEqual(chosen, ["openai"]);
  publish({ ...saved, recording: true });
  assert.equal(picker().disabled, true);
});
