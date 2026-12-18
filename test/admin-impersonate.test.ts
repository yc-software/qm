import "./support/auto-fake-sprites.ts";
import { testTenant } from "./support/test-tenant.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestServer as start } from "./support/test-server.ts";

const ALICE = "admin-alice@default-org";
const NOBODY = "user-uma@default-org";

const startImp = (base: string, actor: string, target: string) =>
  fetch(`${base}/v1/admin/impersonate`, {
    method: "POST",
    headers: { "x-admin-actor": actor, "content-type": "application/json" },
    body: JSON.stringify({ target }),
  });
const stopImp = (base: string, actor: string, target: string) =>
  fetch(`${base}/v1/admin/impersonate/stop`, {
    method: "POST",
    headers: { "x-admin-actor": actor, "content-type": "application/json" },
    body: JSON.stringify({ target }),
  });

test("an org admin can start impersonating a user; audited", async () => {
  const s = start();
  try {
    assert.equal((await startImp(s.base, ALICE, "U-target")).status, 404, "an unknown target is refused");
    await s.built.directory.replace([{ principalId: "U-target", displayName: "Tess", type: "internal" }]);
    const r = await startImp(s.base, ALICE, "U-target");
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.target, "U-target");
    assert.ok(
      (await s.built.auditLog.events(testTenant)).some(
        (e) => e.action === "impersonate.start" && e.resource === "U-target" && e.principalId === "admin-alice",
      ),
      "the start is recorded in the durable audit log",
    );
  } finally {
    await s.close();
  }
});

test("a non-admin cannot impersonate (403) — gated by the live grant store", async () => {
  const s = start();
  try {
    assert.equal((await startImp(s.base, NOBODY, "U-target")).status, 403);
    assert.equal((await stopImp(s.base, NOBODY, "U-target")).status, 403);
  } finally {
    await s.close();
  }
});

test("an admin cannot impersonate themselves (400)", async () => {
  const s = start();
  try {
    assert.equal((await startImp(s.base, ALICE, "admin-alice")).status, 400);
  } finally {
    await s.close();
  }
});

test("an empty target is rejected (400)", async () => {
  const s = start();
  try {
    assert.equal((await startImp(s.base, ALICE, "")).status, 400);
  } finally {
    await s.close();
  }
});

test("stopping impersonation is audited", async () => {
  const s = start();
  try {
    const r = await stopImp(s.base, ALICE, "U-target");
    assert.equal(r.status, 200);
    assert.ok(
      (await s.built.auditLog.events(testTenant)).some(
        (e) => e.action === "impersonate.stop" && e.resource === "U-target",
      ),
      "the stop is recorded in the durable audit log",
    );
  } finally {
    await s.close();
  }
});
