import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

const session = {
  id: "slack-chat",
  threadRef: "ch:C123:123.456",
  surface: "slack",
  scopeId: "channel:C123",
  type: "channel" as const,
  createdAt: Date.now(),
  title: "Slack discussion",
};
test("unavailable Slack linking shows one explanation and recovers to a reconnect prompt when configured", async () => {
  let configured = false;
  const h = await harness({
    path: "/",
    api: (path) => {
      if (!path.endsWith("/slack/reply-status")) return undefined;
      if (configured) return Response.json({ connected: false, error: "slack_reconnect_required" });
      return Response.json({ error: "composio_unavailable", message: "App connections unavailable" }, { status: 403 });
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();
    await h.openSession(session);
    await until(() => !!document.querySelector("qm-slack-reply [role=alert]"));
    const reply = document.querySelector("qm-slack-reply")!;
    assert.equal(reply.querySelector("qm-slack-account"), null);
    assert.equal(reply.querySelectorAll("[role=alert]").length, 1);
    assert.match(reply.textContent!, /Slack linking isn’t configured/);
    configured = true;
    (reply.querySelector("button") as HTMLButtonElement).click();
    await until(() => !!reply.querySelector(".welcome-slack"));
    assert.match(reply.textContent!, /Reconnect your Slack account.*stopped working/);
    assert.equal(reply.querySelector("[role=alert]"), null);
  } finally {
    await h.close();
  }
});
