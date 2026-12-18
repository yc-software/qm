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
test("a failed Slack connection check shows only the link callout instead of a composer that can only fail", async () => {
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
    await until(() => !!document.querySelector("qm-slack-reply .welcome-slack:not(.pending)"));
    const reply = document.querySelector("qm-slack-reply")!;
    assert.equal(reply.querySelector("textarea"), null);
    assert.match(reply.textContent!, /Connect your Slack account to reply/);
    assert.equal(reply.querySelector("[role=alert]"), null);
    assert.equal(reply.querySelectorAll("button").length, 1);
  } finally {
    await h.close();
  }
});
