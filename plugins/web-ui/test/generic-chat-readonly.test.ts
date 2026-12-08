import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";

test("a generic-chat conversation is read-only when web replies are disabled", async () => {
  const session = {
    ...SESSION,
    type: "dm" as const,
    createdAt: 1,
    threadRef: "partner-chat:7001:dm:301",
    surface: "partner-chat",
    canContinue: false,
  };
  const h = await harness({ path: `/s/${session.id}`, session, listSessions: [session] });
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => !!document.querySelector(".readonly-banner"));
    assert.match(document.querySelector(".readonly-banner")?.textContent ?? "", /Reply in Community chat/);
    assert.equal(document.querySelector("qm-generic-chat-reply"), null);
  } finally {
    await h.close();
  }
});
