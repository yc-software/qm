import assert from "node:assert/strict";
import test from "node:test";
import { harness, settle } from "./deep-link-boot-fixture.ts";

test("the desktop account menu lists, switches and adds workspaces", async () => {
  const h = await harness({ path: "/" });
  const calls: string[] = [];
  const workspaces = {
    list: async () => [location.origin, "https://other.example"],
    switch: async (origin: string) => (calls.push(origin), {}),
    add: async () => void calls.push("add"),
  };
  Object.assign(window, { qmDesktop: { workspaces } });
  try {
    h.releaseSessions();
    await h.boot();
    for (const label of ["other.example", "Add workspace"]) {
      document.querySelector<HTMLButtonElement>(".user-pill")!.click();
      const item = () =>
        [...document.querySelectorAll<HTMLButtonElement>(".user-menu-popover button")].find(
          (button) => button.textContent?.trim() === label,
        );
      await settle(() => Boolean(item()));
      item()!.click();
    }
    assert.deepEqual(calls, ["https://other.example", "add"]);
  } finally {
    Reflect.deleteProperty(window, "qmDesktop");
    await h.close();
  }
});
