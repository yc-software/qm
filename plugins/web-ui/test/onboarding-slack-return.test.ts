import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";

test("Slack onboarding shows the install outcome on the page it returned to", async () => {
  const h = await harness({ path: "/onboard", welcome: true });
  const previousFetch = globalThis.fetch;
  let configured = false;
  globalThis.fetch = async (input, init) =>
    String(input) === "/api/admin/slack-installation"
      ? Response.json({ configured, installAvailable: true })
      : previousFetch(input, init);
  try {
    h.releaseSessions();
    await h.boot();
    for (const [query, connected, shown] of [
      ["slack_error=workspace_not_enabled", false, /Choose your own company's workspace\./],
      ["slack=connected", true, /QM added to Slack.*Your team can now work with QM in Slack\./s],
    ] as const) {
      configured = connected;
      history.replaceState(null, "", `/onboard?${query}`);
      const element = document.createElement("qm-onboarding-slack");
      let installed = 0;
      element.addEventListener("slack-installed", () => installed++);
      document.body.append(element);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.match(element.textContent ?? "", shown);
      assert.equal(location.pathname + location.search, "/onboard");
      assert.equal(installed, 0);
      element.remove();
    }
  } finally {
    globalThis.fetch = previousFetch;
    await h.close();
  }
});
