import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";

test("a native Slack authorization that could not be linked explains why instead of offering the link again", async () => {
  const h = await harness({ path: "/settings/connections?connector=slack&status=connected&slackLink=wrong_workspace" });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) =>
    String(input) === "/api/composio/slack"
      ? Response.json({ connected: false, nativeOAuth: true, workspaceInstalled: true })
      : previousFetch(input, init);
  try {
    h.releaseSessions();
    await h.boot();
    const card = document.querySelector("qm-slack-account")!;
    for (let i = 0; i < 100 && !card.querySelector("[role=alert]"); i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.match(
      card.querySelector("[role=alert]")?.textContent ?? "",
      /not linked\. Connect the Slack workspace where your company uses QM/,
    );
    assert.equal(new URLSearchParams(location.search).has("slackLink"), false);
  } finally {
    globalThis.fetch = previousFetch;
    document.querySelector("#app")?.replaceChildren();
    await h.close();
  }
});
