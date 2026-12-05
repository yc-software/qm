import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { testViteServer } from "./vite-server.ts";

test("dismiss toast undoes the correct item and failed dismissals do not offer undo", async () => {
  const domErrors: Error[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => domErrors.push(error));
  const dom = new JSDOM('<!doctype html><div id="app"></div><main id="main"></main>', {
    url: "http://localhost/web-ui/",
    virtualConsole,
  });
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  for (const key of ["window", "document", "location", "history", "localStorage", "navigator", "HTMLElement", "Node"])
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom.window : dom.window[key as keyof typeof dom.window],
    });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: dom.window.Event });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: dom.window.getComputedStyle.bind(dom.window),
  });
  const originalFetch = globalThis.fetch;
  const vite = await testViteServer();
  try {
    await vite.ssrLoadModule("/src/shell.ts");
    const { setItemStatus, toInboxItem, inboxState, resetInboxState, askAgent } =
      await vite.ssrLoadModule("/src/inbox.ts");
    const entry = {
      id: "item-1",
      loopId: "loop-1",
      state: "held",
      source: "gmail",
      sourcePayload: { title: "Example", from: "Sam", snippet: "Hello" },
      thread: [],
    };
    const outputs = [{ id: "out-1", title: "Reply", shipAction: "send_email", state: "draft" }];
    const item = { ...toInboxItem(entry), outputs };
    inboxState.items = [item];
    const actions: string[] = [];
    globalThis.fetch = async (_url, options) => {
      const { kind } = JSON.parse(String(options?.body));
      actions.push(kind);
      return Response.json({ item: { ...entry, state: kind === "dismiss" ? "dismissed" : "held" }, outputs });
    };
    assert.equal(await setItemStatus(item, "dismissed"), true);
    assert.deepEqual(inboxState.items[0].outputs, outputs);
    const toast = document.querySelector(".action-toast")!;
    assert.match(toast.textContent!, /Dismissed from inbox/);
    const undo = toast.querySelector<HTMLButtonElement>("button")!;
    undo.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(actions, ["dismiss", "reopen"]);
    assert.equal(inboxState.items[0].status, "open");
    assert.deepEqual(inboxState.items[0].outputs, outputs);
    assert.equal(document.querySelector(".action-toast"), null);
    const revised = [{ ...outputs[0], title: "Shorter reply" }];
    globalThis.fetch = async () => Response.json({ item: entry, outputs: revised });
    assert.equal(await askAgent({ ...inboxState.items[0], detailLoaded: true }, "Shorten it"), true);
    assert.deepEqual(inboxState.items[0].outputs, revised);
    globalThis.fetch = async () => {
      throw new Error("Offline");
    };
    assert.equal(await setItemStatus(item, "dismissed"), false);
    assert.equal(document.querySelector(".action-toast"), null);
    assert.equal(inboxState.items[0].status, "open");
    resetInboxState();
    assert.deepEqual(domErrors, []);
  } finally {
    globalThis.fetch = originalFetch;
    await vite.close();
    dom.window.close();
  }
});
