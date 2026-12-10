import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

test("capability scope checks follow current shared rosters", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-roster-")) }));
  await built.app.upsertDirectory([{ principalId: "member", displayName: "Member", type: "internal" }]);
  await built.directory.replaceChannels(
    [
      { channelId: "C-public", name: "public" },
      { channelId: "C-private", name: "private", isPrivate: true },
    ],
    [
      { channelId: "C-public", principalId: "member" },
      { channelId: "C-private", principalId: "member" },
      { channelId: "C-private", principalId: "B1" },
    ],
    1,
  );
  await built.directory.replaceGroups([{ groupId: "G1", principalId: "member" }], 1);

  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-private" }), true);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "B1", scopeId: "channel:C-private" }), true);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "group:G1" }), true);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), true);

  await built.directory.replaceChannels(
    [
      { channelId: "C-public", name: "public" },
      { channelId: "C-private", name: "private", isPrivate: true },
    ],
    [],
    2,
  );
  await built.directory.replaceGroups([], 2);

  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-private" }), false);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "group:G1" }), false);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), true);
});

test("capability scope checks honor a linked identity's room membership", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-linked-")) }));
  await built.app.upsertDirectory([
    { principalId: "slack-person@example.com", displayName: "Person", type: "internal" },
  ]);
  await built.directory.replaceChannels(
    [{ channelId: "C-private", name: "private", isPrivate: true }],
    [{ channelId: "C-private", principalId: "slack-person@example.com" }],
    1,
  );
  await built.directory.replaceGroups([{ groupId: "G1", principalId: "slack-person@example.com" }], 1);
  const check = (actorId: string, scopeId: string) => built.app.authorizesCapabilityScope({ actorId, scopeId });

  assert.equal(await check("web-person", "channel:C-private"), false);
  await built.principalLinks.link({
    principalId: "slack-person@example.com",
    canonicalId: "web-person",
    evidence: "test: verified Slack account",
    linkedBy: "web-person",
  });
  assert.equal(await check("web-person", "channel:C-private"), true);
  assert.equal(await check("web-person", "group:G1"), true);
  assert.equal(await check("someone-else", "channel:C-private"), false);

  await built.directory.replaceChannels([{ channelId: "C-private", name: "private", isPrivate: true }], [], 2);
  assert.equal(await check("web-person", "channel:C-private"), false);
  await built.principalLinks.unlink("slack-person@example.com");
  assert.equal(await check("web-person", "group:G1"), false);
});

test("channel capabilities bridge legacy public rosters but still honor deactivation", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-transition-")) }));
  await built.app.upsertDirectory([{ principalId: "member", displayName: "Member", type: "internal" }]);
  await built.directory.replaceChannels([{ channelId: "C-public", name: "public" }], []);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), true);
  await built.identity.deactivate("member");
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), false);
});

test("room-owned system principals verify live members through resolveScopeActor", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-system-")) }));
  const check = (actorId: string, scopeId: string) => built.app.authorizesCapabilityScope({ actorId, scopeId });
  await built.directory.replaceGroups([{ groupId: "G1", principalId: "member" }], 1);
  await built.directory.replaceChannels(
    [{ channelId: "C1", name: "priv", isPrivate: true }],
    [{ channelId: "C1", principalId: "member" }],
    1,
  );
  assert.deepEqual(
    [await check("system:group:G1", "group:G1"), await check("system:channel:C1", "channel:C1")],
    [false, false],
  );
  await built.app.upsertDirectory([{ principalId: "member", displayName: "Member", type: "internal" }]);
  assert.deepEqual(
    [await check("system:group:G1", "group:G1"), await check("system:channel:C1", "channel:C1")],
    [true, true],
  );
  await built.identity.deactivate("member");
  assert.deepEqual(
    [await check("system:group:G1", "group:G1"), await check("system:channel:C1", "channel:C1")],
    [false, false],
  );
  await built.identity.reactivate("member");
  const { currentSharedScopesOf, rosterAdmits } = await import("../src/resolution/scope-membership.ts");
  assert.deepEqual(
    await currentSharedScopesOf({ directory: built.directory, identity: built.identity }, "system:group:G1", [
      "group:G1",
    ]),
    ["group:G1"],
  );
  await built.directory.upsertGroup("G1", undefined, "slack", 2);
  await built.directory.replaceChannels([{ channelId: "C1", name: "priv", isPrivate: true, isExternal: true }], [], 2);
  assert.deepEqual(
    [await check("system:group:G1", "group:G1"), await check("system:channel:C1", "channel:C1")],
    [false, false],
  );
  assert.equal(rosterAdmits([], "system:group:G1", "group:G1"), false);
  assert.deepEqual(
    await currentSharedScopesOf({ directory: built.directory, identity: built.identity }, "system:group:G1", [
      "group:G1",
    ]),
    [],
  );
});
