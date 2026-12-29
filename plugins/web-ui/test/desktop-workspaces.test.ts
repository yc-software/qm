import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";

test("in the desktop app your name opens the app's own workspace menu, whose Sign Out signs this page out", async () => {
  const h = await harness({ path: "/" });
  const points: unknown[] = [];
  Object.assign(window, { qmDesktop: { accountMenu: async (point: unknown) => void points.push(point) } });
  try {
    h.releaseSessions();
    await h.boot();
    document.querySelector<HTMLButtonElement>(".user-pill")!.click();
    assert.equal(points.length, 1);
    assert.deepEqual(Object.keys(points[0] as object), ["x", "y"]);
    assert.equal(document.querySelector(".user-menu-popover"), null, "the page draws no menu of its own");
    window.dispatchEvent(new CustomEvent("qm:sign-out"));
    while (!h.requests.includes("/signout")) await new Promise((resolve) => setTimeout(resolve, 5));
  } finally {
    Reflect.deleteProperty(window, "qmDesktop");
    await h.close();
  }
});
