import assert from "node:assert/strict";
import { test } from "node:test";
import { browserEnv } from "./browser-env.ts";

test("Slack install return reads the callback result once and strips its params", async () => {
  const env = await browserEnv({ dom: { url: "http://localhost/personas/p1?slack=connected&x=1" } });
  try {
    const { takeSlackInstallReturn } = await env.vite.ssrLoadModule("/src/slack-install-return.ts");

    assert.deepEqual(takeSlackInstallReturn(), {
      tone: "ok",
      message: "Connected to Slack. You can return to your QM conversation.",
    });
    assert.equal(location.pathname + location.search, "/personas/p1?x=1");
    assert.equal(takeSlackInstallReturn(), null);

    history.replaceState(null, "", "/settings/slack-settings?slack_error=workspace_not_enabled");
    assert.deepEqual(takeSlackInstallReturn(), {
      tone: "err",
      message: "QM can't be added to that Slack workspace. Choose your own company's workspace.",
    });
    assert.equal(location.search, "");

    history.replaceState(null, "", "/settings/slack-settings?slack=setup");
    assert.equal(takeSlackInstallReturn(), null);
    assert.equal(location.search, "?slack=setup");
  } finally {
    await env.close();
  }
});
