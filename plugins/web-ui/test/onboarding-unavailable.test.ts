import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

test("unavailable connections produce one setup message and recover together", async () => {
  const h = await harness({ path: "/", welcome: true });
  const previousFetch = globalThis.fetch;
  let unavailable = true;
  globalThis.fetch = async (input, init) => {
    if (unavailable && String(input).includes("/api/composio/"))
      return Response.json(
        { message: "App connections aren’t available for your account yet. Ask your administrator to enable them." },
        { status: 403 },
      );
    return previousFetch(input, init);
  };
  try {
    h.releaseSessions();
    await h.boot();
    await until(() => h.mainText().includes("App connections aren’t available"));
    assert.equal(h.mainText().split("App connections aren’t available").length - 1, 1);
    assert.doesNotMatch(h.mainText(), /Could not check connected apps|Link your Slack account/);
    unavailable = false;
    const retry = [...document.querySelectorAll<HTMLButtonElement>(".welcome-load button")][0];
    assert.ok(retry);
    retry.click();
    await until(() => h.mainText().includes("Link your Slack account"));
    assert.doesNotMatch(h.mainText(), /App connections aren’t available|Could not check connected apps/);
  } finally {
    globalThis.fetch = previousFetch;
    await h.close();
  }
});
