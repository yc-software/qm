import { test } from "node:test";
import assert from "node:assert/strict";
import { isActiveGrant, isExpiredCredential, KeychainOperations } from "../src/keychain-state.ts";

test("reset invalidates identity-bound loads and clears in-flight operations", () => {
  const operations = new KeychainOperations();
  const load = ++operations.load;
  const epoch = operations.epoch;
  operations.mutationInFlight = true;
  operations.dropInFlight = true;

  operations.reset();

  assert.notEqual(operations.load, load);
  assert.notEqual(operations.epoch, epoch);
  assert.equal(operations.mutationInFlight, false);
  assert.equal(operations.dropInFlight, false);
});

test("expired credentials and grants are inactive", () => {
  const now = 10_000;
  const env = { id: "env", kind: "env", expiresAt: now + 1 };
  assert.equal(isActiveGrant({ credentialId: env.id, status: "active", expiresAt: now - 1 }, env, now), false);
  assert.equal(isActiveGrant({ credentialId: env.id, status: "active", expiresAt: now + 1 }, env, now), true);
  assert.equal(isActiveGrant({ credentialId: "missing", status: "active" }, undefined, now), false);

  const expiredEnv = { id: "expired-env", kind: "env", expiresAt: now - 1 };
  const legacyFile = { id: "legacy-file", kind: "file", expiresAt: now - 1 };
  const connector = { id: "connector", kind: "connector", expiresAt: now - 1 };
  assert.equal(isExpiredCredential(expiredEnv, now), true);
  assert.equal(isExpiredCredential(legacyFile, now), false);
  assert.equal(isExpiredCredential(connector, now), false);
  assert.equal(isActiveGrant({ credentialId: expiredEnv.id, status: "active" }, expiredEnv, now), false);
  assert.equal(isActiveGrant({ credentialId: legacyFile.id, status: "active" }, legacyFile, now), true);
  assert.equal(isActiveGrant({ credentialId: connector.id, status: "active" }, connector, now), true);
});

test("an inline credential card decides through the keychain approval route, not the command route", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ ask: { status: "approved" } });
  }) as typeof fetch;
  try {
    const { resolveApproval } = await import("../src/core-bridge.ts");
    assert.deepEqual(await resolveApproval({ requestId: "keychain:a1", approved: true, scope: "always" }), {
      status: "settled",
    });
    await resolveApproval({ requestId: "keychain:a2", approved: true, scope: "once" });
    await resolveApproval({ requestId: "keychain:a3", approved: false });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(
    calls.map((c) => [c.url.replace(/^.*(\/api\/)/, "$1"), (c.body as { decision: string }).decision]),
    [
      ["/api/keychain/approvals/a1", "standing"],
      ["/api/keychain/approvals/a2", "once"],
      ["/api/keychain/approvals/a3", "deny"],
    ],
  );
});
