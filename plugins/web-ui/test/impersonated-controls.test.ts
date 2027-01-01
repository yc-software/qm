import assert from "node:assert/strict";
import test from "node:test";
import { harness, SESSION, settle } from "./deep-link-boot-fixture.ts";

for (const path of [`/s/${SESSION.id}`, "/settings/connections"])
  test(`impersonating draws a notice instead of refused controls at ${path}`, async () => {
    const me = { user: "tester", personalScope: "personal:tester", org: "test", impersonatedBy: "admin" };
    const writes: string[] = [];
    const h = await harness({
      path,
      listSessions: [{ ...SESSION, unread: true }],
      api: (asked, init) => {
        if ((init?.method ?? "GET") !== "GET") writes.push(asked);
        return asked === "/me" ? Response.json(me) : undefined;
      },
    });
    try {
      h.releaseSessions();
      await h.boot();
      await settle(() => document.querySelector(".readonly-banner") !== null);
      assert.ok(document.querySelector(".readonly-banner"));
      assert.equal(document.querySelector(".composer-wrap, .send-btn, qm-slack-account, qm-onboarding-welcome"), null);
      assert.ok(!h.requests.some((asked) => asked.startsWith("/api/composio")));
      assert.deepEqual(writes, []);
      assert.equal(document.querySelector(".session-archive-btn, .split-tab-archive"), null);
    } finally {
      await h.close();
    }
  });
