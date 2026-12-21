import {
  channelPair,
  groupPair,
  privateRoom,
  seedMembers,
  storeChannels,
  storeGroups,
  testChannel,
  testMember,
} from "./support/directory-fixtures.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

test("capability scope checks follow current shared rosters", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-roster-")) }));
  await seedMembers(built.app, [testMember("member", "Member")]);
  await storeChannels(
    built.directory,
    [testChannel("C-public", "public"), privateRoom("C-private", "private")],
    [channelPair("C-public", "member"), channelPair("C-private", "member"), channelPair("C-private", "B1")],
    1,
  );
  await storeGroups(built.directory, [groupPair("G1", "member")], 1);

  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-private" }), true);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "B1", scopeId: "channel:C-private" }), true);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "group:G1" }), true);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), true);

  await storeChannels(built.directory, [testChannel("C-public", "public"), privateRoom("C-private", "private")], [], 2);
  await storeGroups(built.directory, [], 2);

  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-private" }), false);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "group:G1" }), false);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), true);
});

test("capability scope checks honor a linked identity's room membership", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-linked-")) }));
  await seedMembers(built.app, [testMember("slack-person@example.com", "Person")]);
  await storeChannels(
    built.directory,
    [privateRoom("C-private", "private")],
    [channelPair("C-private", "slack-person@example.com")],
    1,
  );
  await storeGroups(built.directory, [groupPair("G1", "slack-person@example.com")], 1);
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

  await storeChannels(built.directory, [privateRoom("C-private", "private")], [], 2);
  assert.equal(await check("web-person", "channel:C-private"), false);
  await built.principalLinks.unlink("slack-person@example.com");
  assert.equal(await check("web-person", "group:G1"), false);
});

test("channel capabilities open a public channel to active internal members and honor deactivation", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "capability-transition-")) }));
  await seedMembers(built.app, [testMember("member", "Member")]);
  await storeChannels(built.directory, [testChannel("C-public", "public")], []);
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), true);
  await built.identity.deactivate("member");
  assert.equal(await built.app.authorizesCapabilityScope({ actorId: "member", scopeId: "channel:C-public" }), false);
});
