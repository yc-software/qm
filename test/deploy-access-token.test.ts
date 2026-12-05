import { test } from "node:test";
import assert from "node:assert/strict";
import { mintDeployGitAccess, verifyDeployGitAccess } from "../src/deploy/access-token.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";

const secret = "edge-secret";

test("a git-access token carries and validates its permission", async () => {
  for (const permission of ["read", "write"] as const) {
    const tok = await mintDeployGitAccess(secret, { deploymentId: "d1", permission, exp: 10_000 });
    const got = await verifyDeployGitAccess(secret, tok, 5_000);
    assert.equal(got?.deploymentId, "d1");
    assert.equal(got?.permission, permission);
  }
});

test("a git-access token with a missing/invalid permission is rejected", async () => {
  const noPerm = await mintDeployGitAccess(secret, { deploymentId: "d1" } as never);
  assert.equal(await verifyDeployGitAccess(secret, noPerm, 5_000), null);
  const badPerm = await mintDeployGitAccess(secret, { deploymentId: "d1", permission: "admin" } as never);
  assert.equal(await verifyDeployGitAccess(secret, badPerm, 5_000), null);
});

test("git-access tokens minted before the authorization-bound format are invalidated", async () => {
  const legacy = await mintSignedPayload({ deploymentId: "d1", permission: "write", exp: 10_000 }, secret);
  assert.equal(await verifyDeployGitAccess(secret, legacy, 5_000), null);
});
test("room-binding claims round-trip and malformed combinations fail closed", async () => {
  const base = { deploymentId: "d1", permission: "read" as const, exp: 10_000 };
  const room = {
    principalId: "B1",
    scopeId: "channel:C1",
    scopeVersion: "v1",
    botActor: true as const,
    attestedRoomActor: true as const,
  };
  const check = (tok: Promise<string>) => tok.then((t) => verifyDeployGitAccess(secret, t, 5_000));
  assert.deepEqual(await check(mintDeployGitAccess(secret, { ...base, ...room })), { ...base, ...room, version: 2 });
  const bad: Array<Record<string, unknown>> = [
    { principalId: "" },
    { scopeId: "channel:C1" },
    { principalId: "U1", scopeId: "personal:U1" },
    { principalId: "U1", scopeId: "org:default-org" },
    { principalId: "U1", scopeId: "channel:" },
    { principalId: "U1", scopeVersion: "v1" },
    { botActor: true },
    { principalId: "B1", scopeId: "channel:C1", attestedRoomActor: true },
    { principalId: "B1", botActor: true, attestedRoomActor: true },
    { principalId: "U1", exp: Number.NaN },
  ];
  for (const extra of bad)
    assert.equal(await check(mintSignedPayload({ ...base, ...extra, version: 2 }, secret)), null);
  assert.equal(await check(mintSignedPayload({ ...base, principalId: "U1", version: 1 }, secret)), null);
  const renderV1 = { ...base, principalId: "render-deploy:r1", version: 1 as const };
  assert.deepEqual(await check(mintSignedPayload(renderV1, secret)), renderV1);
  assert.equal(await check(mintSignedPayload({ ...renderV1, permission: "write" }, secret)), null);
});
