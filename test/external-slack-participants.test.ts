import { channelPair, seedChannels, testChannel } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { buildApp, testCore } from "./support/build-app.ts";
import { ADMIN_RESOURCE_BY_ID } from "../src/api/routes/admin-resources.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { type PersistedScopedFlag } from "../src/resolution/config-store.ts";
import { scopeId, type TurnRequest } from "../src/types.ts";
import { testTenant } from "./support/test-tenant.ts";
import { testConfig } from "./support/test-config.ts";
import { testConfigStore, testMap } from "./support/test-database.ts";

const org = scopeId("org", "default-org");
const internalActor = { externalId: "U1" };
const guest = { externalId: "G9", isExternalGuest: true };

function externalChannelTurn(surface: string): TurnRequest {
  return {
    surface,
    actor: internalActor,
    conversation: { kind: "channel", threadRef: "ch:C1:t1", channelRef: "C1", audience: [internalActor, guest] },
    text: "hello channel",
  };
}

function freshApp() {
  return buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "esp-")) }));
}

test("external-slack-participants: default off; the org flip is what turns it on", async () => {
  const c = testConfigStore("default-org");
  assert.equal(await c.getExternalSlackParticipantsDurable(org), null);
  await c.setExternalSlackParticipants(org, true);
  assert.equal(await c.getExternalSlackParticipantsDurable(org), true);
  await c.setExternalSlackParticipants(org, false);
  assert.equal(await c.getExternalSlackParticipantsDurable(org), false);
});

test("external-slack-participants: the durable read sees a flip from another instance without a restart", async () => {
  const store = testMap<PersistedScopedFlag>();
  const a = testConfigStore("default-org", { externalSlackParticipants: store });
  const b = testConfigStore("default-org", { externalSlackParticipants: store });

  await a.setExternalSlackParticipants(org, true);
  await Promise.resolve();

  assert.equal(await b.getExternalSlackParticipantsDurable(org), true);
});

test("a Slack channel turn with an external in the audience is refused while the toggle is off", async () => {
  const { app } = freshApp();
  const res = await app.turn(externalChannelTurn("slack"));
  assert.equal(res.status, "refused");
  assert.match(res.reason ?? "", /internal-only/);
});

test("with the toggle on, an internal actor may drive a Slack turn in a room with an external", async () => {
  const built = freshApp();
  await built.config.setExternalSlackParticipants(org, true);
  await Promise.resolve();
  const res = await built.app.turn(externalChannelTurn("slack"));
  assert.equal(res.status, "ok");
  assert.match(res.reply ?? "", /You said: hello channel/);
  await seedChannels(built.app, [testChannel("C1", "c1")], [channelPair("C1", "U1")]);
  const runId = (await built.runs.list())[0]!.id;
  assert.equal(await built.app.swarms!.authorizes({ actorId: "U1", scopeId: scopeId("channel", "C1"), runId }), false);
});

test("trust covers the named outsiders in one room, reaches the turn gate, and is undone from the admin resource", async () => {
  const built = freshApp();
  const outsider = { ...guest, outsiderKey: "T2:G9" };
  const trust = (...args: [TurnRequest["actor"], string, (string | undefined)[]]) =>
    built.slackCore.trustOutsiders(testTenant, ...args);
  const turn = (people: TurnRequest["actor"][], channelRef = "C1") =>
    built.app.turn({
      ...externalChannelTurn("slack"),
      conversation: {
        kind: "channel",
        threadRef: `ch:${channelRef}:t1`,
        channelRef,
        audience: [internalActor, ...people],
      },
    });
  assert.equal((await turn([outsider])).status, "refused");
  await assert.rejects(trust(internalActor, "channel:C1", ["T2:G9"]), /owner or admin/);
  const admin = { externalId: "admin-alice" };
  await assert.rejects(trust(admin, "channel:C1", ["T2:G9", undefined]), /confirm who/);
  await trust(admin, "channel:C1", ["T2:G9"]);
  assert.equal((await turn([outsider])).status, "ok");
  assert.equal((await turn([outsider], "C2")).status, "refused");
  assert.equal((await turn([outsider, { ...guest, externalId: "G8", outsiderKey: "T2:G8" }])).status, "refused");
  assert.equal((await turn([guest])).status, "refused");
  const apply = (body: unknown) =>
    ADMIN_RESOURCE_BY_ID.get("external-slack-participants")!.apply(
      { body, deps: built, tenant: testTenant } as never,
      { id: "a" },
      org,
    );
  assert.ok("error" in (await apply({ on: true, room: "channel:C1" })));
  assert.deepEqual(await apply({ on: false, room: "channel:C1" }), { ok: true });
  assert.equal((await turn([outsider])).status, "refused");
});

test("installation-wide trust yields to a room's or the organization's off", async () => {
  const c = testConfigStore("default-org", { trustedOutsiders: async () => ["T9:U9"] });
  assert.equal(await c.outsiderAccess("channel:C1", ["T9:U9"]), "allowed");
  assert.equal(await c.outsiderAccess("channel:C1", ["T9:U9", "T2:G9"]), "askable");
  assert.equal(await c.outsiderAccess("channel:C1", [undefined]), "blocked");
  await c.setExternalSlackParticipants("channel:C1", false);
  assert.equal(await c.outsiderAccess("channel:C1", ["T9:U9"]), "askable");
  await c.setExternalSlackParticipants(org, false);
  assert.equal(await c.outsiderAccess("channel:C2", ["T9:U9"]), "blocked");
  await c.setExternalSlackParticipants(org, null);
  assert.equal(await c.outsiderAccess("channel:C2", ["T9:U9"]), "allowed");
});

test("the toggle relaxes only Slack: a non-Slack surface with an external audience stays refused", async () => {
  const built = freshApp();
  await built.config.setExternalSlackParticipants(org, true);
  await Promise.resolve();
  const res = await built.app.turn(externalChannelTurn("test"));
  assert.equal(res.status, "refused");
  assert.match(res.reason ?? "", /internal-only/);
});

test("the toggle never lets an external actor interact", async () => {
  const built = freshApp();
  await built.config.setExternalSlackParticipants(org, true);
  await Promise.resolve();
  const res = await built.app.turn({
    surface: "slack",
    actor: guest,
    conversation: { kind: "channel", threadRef: "ch:C1:t2", channelRef: "C1", audience: [internalActor, guest] },
    text: "hi",
  });
  assert.equal(res.status, "refused");
  assert.match(res.reason ?? "", /internal-only/);
});

test("a bot assertion can enter the turn pipeline", async () => {
  const built = freshApp();
  const res = await built.app.turn({
    surface: "slack",
    actor: { externalId: "B1", isBot: true },
    conversation: { kind: "dm", threadRef: "dm:B1:t1" },
    text: "hello",
  });
  assert.equal(res.status, "ok");
  assert.equal((await built.runs.list()).length, 1);
});

test("admin resource: org-only PUT, read-back, and the surface-config echo", async () => {
  const built = freshApp();
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const ADMIN = { "content-type": "application/json", "x-admin-actor": "admin-alice@default-org" };
  try {
    const notOrg = await fetch(`${base}/v1/admin/scopes/personal:u1/external-slack-participants`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ on: true }),
    });
    assert.equal(notOrg.status, 400);

    const put = await fetch(`${base}/v1/admin/scopes/org:default-org/external-slack-participants`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ on: true }),
    });
    assert.equal(put.status, 200);

    const read = await fetch(`${base}/v1/admin/scopes/org:default-org`, { headers: ADMIN });
    assert.equal(((await read.json()) as { externalSlackParticipants?: boolean }).externalSlackParticipants, true);

    const surf = await fetch(`${base}/v1/surface-config`);
    assert.equal(((await surf.json()) as { externalSlackParticipants?: boolean }).externalSlackParticipants, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
