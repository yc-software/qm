import { item } from "./item-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";
import type { CoreSession } from "../src/core-bridge.ts";

test("a restored load cannot overwrite a newer open of the same session", async () => {
  const session: CoreSession = { ...SESSION, type: "dm", createdAt: 1, threadRef: "dm:sample" };
  const h = await harness({
    path: "/",
    session,
    holdTranscript: true,
    savedCanvas: [{ sessionId: session.id, threadRef: session.threadRef }, { threadRef: "web:tester:other" }],
  });
  try {
    h.releaseSessions();
    await h.boot();
    await until(() => h.requests.some((p) => p.startsWith(`/api/sessions/${session.id}?`)));
    await h.openSession(
      session,
      Promise.resolve({
        session,
        items: [item("AgentMessage", { seq: 2, createdAt: 2, text: "Newer response" })],
      }),
    );
    h.releaseTranscript();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.match(h.mainText(), /Newer response/);
    assert.doesNotMatch(h.mainText(), /No readable messages/);
  } finally {
    await h.close();
  }
});
