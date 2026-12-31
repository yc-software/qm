import assert from "node:assert/strict";
import test from "node:test";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";

for (const path of [`/s/${SESSION.id}`, "/settings/connections"])
  test(`impersonating draws a notice instead of refused controls at ${path}`, async () => {
    const me = { user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy: "admin" };
    const h = await harness({
      path,
      listSessions: [SESSION],
      api: (asked) => (asked === "/me" ? Response.json(me) : undefined),
    });
    try {
      h.releaseSessions();
      await h.boot();
      await settle(() => document.querySelector(".readonly-banner") !== null);
      assert.ok(document.querySelector(".readonly-banner"));
      assert.equal(document.querySelector(".composer-wrap, .send-btn, qm-slack-account, qm-onboarding-welcome"), null);
      assert.ok(!h.requests.some((asked) => asked.startsWith("/api/composio")));
    } finally {
      await h.close();
    }
  });
