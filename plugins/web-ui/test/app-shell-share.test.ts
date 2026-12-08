import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { appShellHtml } from "../../../src/deploy/app-shell.ts";

const PORTAL = "https://portal.example.com";

test("the app bar loads Share before the click and keeps it hidden until the dialog is drawn", async () => {
  const dom = new JSDOM(appShellHtml({ slug: "demo", portalUrl: PORTAL, path: "/" }), {
    url: "https://demo.apps.example.com",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const win = dom.window;
  win.fetch = (async () => ({
    ok: true,
    json: async () => ({
      version: 1,
      access: { level: "restricted", label: "Only you", detail: "Only you", canEdit: true },
    }),
  })) as unknown as typeof win.fetch;
  const doc = win.document;
  const dialog = doc.querySelector<HTMLDialogElement>("#share-dialog")!;
  dialog.showModal = function () {
    this.setAttribute("open", "");
  };
  dialog.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new win.Event("close"));
  };
  const share = doc.querySelector<HTMLIFrameElement>("#share")!;
  const asked: unknown[] = [];
  const frame = { postMessage: (data: { type: string }) => asked.push(data.type) };
  Object.defineProperty(share, "contentWindow", { get: () => frame });
  win.eval(doc.querySelector("script")!.textContent!);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const fromShare = (type: string) =>
    win.dispatchEvent(new win.MessageEvent("message", { origin: PORTAL, source: frame as never, data: { type } }));

  assert.match(share.src, /^https:\/\/portal\.example\.com\/app-share\?slug=demo/);
  fromShare("qm:app-share-warm");
  assert.deepEqual(asked, []);

  doc.querySelector<HTMLButtonElement>("#access")!.click();
  assert.equal(dialog.hasAttribute("open"), true);
  assert.equal(dialog.classList.contains("ready"), false);
  assert.deepEqual(asked, ["qm:app-share-open"]);
  fromShare("qm:app-share-ready");
  assert.equal(dialog.classList.contains("ready"), true);

  fromShare("qm:app-share-closed");
  assert.equal(dialog.hasAttribute("open"), false);
  assert.equal(dialog.classList.contains("ready"), false);
  assert.match(share.src, /app-share\?slug=demo/);
  dom.window.close();
});
