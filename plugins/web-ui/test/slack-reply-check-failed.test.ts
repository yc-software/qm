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
test("a failed Slack connection check offers the link callout instead of a composer that can only fail", async () => {
  const h = await harness({
    path: "/",
    api: (path) =>
      path.endsWith("/slack/reply-status")
        ? Response.json(
            { error: "slack_unavailable", message: "Could not verify your Slack connection. Please try again." },
            { status: 502 },
          )
        : undefined,
  });
  try {
    h.releaseSessions();
    await h.boot();
    h.releaseTranscript();
    await h.openSession(session);
    await until(() => !!document.querySelector("qm-slack-reply [role=alert]"));
    const reply = document.querySelector("qm-slack-reply")!;
    assert.equal(reply.querySelector("textarea"), null);
    assert.ok(reply.querySelector("qm-slack-account"));
    assert.match(reply.textContent!, /Link your Slack account/);
    assert.match(reply.textContent!, /Could not verify your Slack connection/);
  } finally {
    await h.close();
  }
});
