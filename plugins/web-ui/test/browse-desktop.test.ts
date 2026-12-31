import assert from "node:assert/strict";
import test from "node:test";
import { browserEnv } from "./browser-env.ts";

test("Browse can be cancelled and offers the desktop download only outside the app", async () => {
  const env = await browserEnv({ html: '<div id="app"></div>', dom: { url: "http://localhost/" } });
  const { openBrowse, destinations } = await env.vite.ssrLoadModule("/src/browse.ts");
  const opened: unknown[][] = [];
  window.open = (...args: unknown[]) => (opened.push(args), null);
  openBrowse();
  const cancel = document.querySelector<HTMLButtonElement>(".browse-palette button");
  assert.ok(cancel);
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  assert.ok(cancel.dispatchEvent(enter));
  cancel.click();
  assert.equal(document.querySelector(".browse-overlay"), null);
  openBrowse();
  const tile = [...document.querySelectorAll<HTMLAnchorElement>(".browse-tile")].at(-1)!;
  assert.ok(tile.textContent?.includes("Desktop app"));
  tile.click();
  assert.deepEqual(opened, [["/api/desktop/download", "_blank", "noopener,noreferrer"]]);
  assert.equal(document.querySelector(".browse-overlay"), null);
  Object.assign(window, { qmDesktop: {} });
  assert.ok(!destinations().some((d: { label: string }) => d.label === "Desktop app"));
  Reflect.deleteProperty(window, "qmDesktop");
  await env.close();
});
