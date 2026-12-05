import "./support/auto-fake-sprites.ts";

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { contentTypeWithUtf8Charset } from "../src/api/http.ts";
import { fileArtifactId } from "../src/files/file-artifact-store.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const SECRET = "agent-files-secret".repeat(3);

it("detects charset parameters outside quoted parameter values", () => {
  assert.equal(
    contentTypeWithUtf8Charset('text/plain; note="x;charset=bogus"'),
    'text/plain; note="x;charset=bogus"; charset=utf-8',
  );
  assert.equal(
    contentTypeWithUtf8Charset("text/plain; format=flowed; charset=iso-8859-1"),
    "text/plain; format=flowed; charset=iso-8859-1",
  );
  assert.equal(
    contentTypeWithUtf8Charset("text/plain; format=flowed; ChArSeT = utf-16"),
    "text/plain; format=flowed; ChArSeT = utf-16",
  );
  assert.equal(contentTypeWithUtf8Charset('text/plain; note="one;two"'), 'text/plain; note="one;two"; charset=utf-8');
});

describe("agent files self-API", async () => {
  let server: Server;
  let base: string;
  let built: Core;
  let mineId: string;
  let theirsId: string;
  let encodedId: string;
  let binaryId: string;

  const capFor = (actorId: string, extra: Record<string, unknown> = {}) =>
    mintCapabilityToken(
      {
        actorId,
        scopeId: scopeId("personal", actorId),
        audienceScopeId: scopeId("personal", actorId),
        internalAudience: true,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
        ...extra,
      },
      SECRET,
    );

  const get = async (path: string, token?: string) =>
    fetch(`${base}${path}`, { headers: token ? { "x-agent-capability": token } : {} });

  before(async () => {
    built = buildApp(testConfig({ signingSecret: SECRET }));
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    mineId = fileArtifactId("mine", "out", 0);
    theirsId = fileArtifactId("theirs", "out", 0);
    encodedId = fileArtifactId("encoded", "out", 0);
    binaryId = fileArtifactId("binary", "out", 0);
    await built.files.put({
      id: mineId,
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "mine.txt",
      path: `artifacts/${mineId}/mine.txt`,
      mimetype: "text/plain",
      data: Buffer.from("mine"),
      direction: "out",
    });
    await built.files.put({
      id: theirsId,
      ownerScopeId: scopeId("personal", "U2"),
      createdBy: "U2",
      name: "theirs.txt",
      path: `artifacts/${theirsId}/theirs.txt`,
      mimetype: "text/plain",
      data: Buffer.from("theirs"),
      direction: "out",
    });
    await built.files.put({
      id: encodedId,
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "encoded.json",
      path: `artifacts/${encodedId}/encoded.json`,
      mimetype: "application/json; charset=iso-8859-1",
      data: Buffer.from("{}"),
      direction: "out",
    });
    await built.files.put({
      id: binaryId,
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "binary.png",
      path: `artifacts/${binaryId}/binary.png`,
      mimetype: "image/png",
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      direction: "out",
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()).closeAllConnections());
  });

  it("requires a capability token", async () => {
    assert.equal((await get("/v1/files")).status, 401);
  });

  it("lists only files visible to the capability actor", async () => {
    const res = await get("/v1/files", await capFor("U1"));
    assert.equal(res.status, 200);
    const page = (await res.json()) as { owned: Array<{ id: string }>; shared: Array<{ id: string }> };
    assert.deepEqual(page.owned.map((file) => file.id).sort(), [mineId, encodedId, binaryId].sort());
    assert.deepEqual(page.shared, []);
  });

  it("narrows the listing to names matching q", async () => {
    const res = await get("/v1/files?q=binary", await capFor("U1"));
    assert.equal(res.status, 200);
    const page = (await res.json()) as { owned: Array<{ id: string }> };
    assert.deepEqual(
      page.owned.map((file) => file.id),
      [binaryId],
    );
  });

  it("describes a file only to someone who may open it", async () => {
    const token = await capFor("U1");
    const mine = (await (await get(`/v1/files/${mineId}`, token)).json()) as { name: string; mimetype: string };
    assert.deepEqual([mine.name, mine.mimetype], ["mine.txt", "text/plain"]);
    assert.equal((await get(`/v1/files/${theirsId}`, token)).status, 404);
  });

  it("returns 404 for another principal's file content", async () => {
    const res = await get(`/v1/files/${theirsId}/content`, await capFor("U1"));
    assert.equal(res.status, 404);
  });

  it("adds UTF-8 to textual file content without changing explicit charsets or binary types", async () => {
    const token = await capFor("U1");
    const text = await get(`/v1/files/${mineId}/content`, token);
    const encoded = await get(`/v1/files/${encodedId}/content`, token);
    const binary = await get(`/v1/files/${binaryId}/content`, token);

    assert.equal(text.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(encoded.headers.get("content-type"), "application/json;charset=iso-8859-1");
    assert.equal(binary.headers.get("content-type"), "image/png");
    await Promise.all([text.arrayBuffer(), encoded.arrayBuffer(), binary.arrayBuffer()]);
  });

  it("enforces audience bounds across shared rooms, guest rooms, cross-scope turns, and unattested tokens", async () => {
    const room = scopeId("channel", "C-AUD");
    const other = scopeId("channel", "C-OTHER");
    const u1 = scopeId("personal", "U1");
    await built.app.upsertDirectory([
      { principalId: "U1", displayName: "Alice", type: "internal" },
      { principalId: "U2", displayName: "Bob", type: "internal" },
      { principalId: "U3", displayName: "Carol", type: "internal" },
      { principalId: "G1", displayName: "Guest", type: "guest" },
      { principalId: "B1", displayName: "Bot", type: "internal", isBot: true },
    ]);
    const pubRoom = scopeId("channel", "C-PUB");
    await built.app.upsertChannels(
      [
        { channelId: "C-AUD", name: "aud", isPrivate: true },
        { channelId: "C-OTHER", name: "other", isPrivate: true },
        { channelId: "C-PUB", name: "pub", isPrivate: false },
      ],
      [
        { channelId: "C-AUD", principalId: "U1" },
        { channelId: "C-AUD", principalId: "U2" },
        { channelId: "C-OTHER", principalId: "U1" },
        { channelId: "C-PUB", principalId: "U1" },
        { channelId: "C-PUB", principalId: "U2" },
      ],
    );
    const seed = async (k: string, ownerScopeId: string, createdInScope?: string) => {
      const id = fileArtifactId(k, "out", 0);
      await built.files.put({
        id,
        ownerScopeId,
        createdBy: "U1",
        name: `${k}.txt`,
        path: `artifacts/${id}/${k}.txt`,
        mimetype: "text/plain",
        data: Buffer.from(k),
        direction: "out",
        ...(createdInScope ? { createdInScope } : {}),
      });
      return id;
    };
    const orgScope = scopeId("org", "default-org");
    const [owned, granted, orgGranted, memberGranted, created, otherId, orgId] = await Promise.all([
      seed("room-owned", room, room),
      seed("room-granted", u1, room),
      seed("org-granted", u1, room),
      seed("member-granted", u1, room),
      seed("room-created", u1, room),
      seed("other-room", other, other),
      seed("org-file", orgScope),
    ]);
    await Promise.all([
      built.acl.grant(
        testTenant,
        { ownerScopeId: u1, ref: granted, granteeScopeId: room, permission: "read", grantedBy: "U1" },
        "U1",
      ),
      built.acl.grant(
        testTenant,
        { ownerScopeId: u1, ref: orgGranted, granteeScopeId: orgScope, permission: "read", grantedBy: "U1" },
        "U1",
      ),
      built.acl.grant(
        testTenant,
        {
          ownerScopeId: u1,
          ref: memberGranted,
          granteeScopeId: scopeId("personal", "U2"),
          permission: "read",
          grantedBy: "U1",
        },
        "U1",
      ),
    ]);
    const listIds = async (tok: string, qs = "") => {
      const p = (await (await get(`/v1/files${qs}`, tok)).json()) as {
        owned: { id: string }[];
        shared: { id: string }[];
      };
      return [...p.owned, ...p.shared].map((f) => f.id).sort();
    };
    const ids = [owned, granted, orgGranted, memberGranted, created, mineId, otherId, orgId];
    const rb = { scopeId: room, audienceScopeId: room };
    const roster2 = [
      { id: "U1", type: "internal" },
      { id: "U2", type: "internal" },
    ];
    const roster3 = [...roster2, { id: "U3", type: "internal" }];
    const guest = [
      { id: "U1", type: "internal" },
      { id: "G1", type: "guest" },
    ];
    const dest = { type: "slack", target: "C-AUD", audienceScopeId: room };
    const roomCronTo = (audienceScopeId: string, destination: Record<string, unknown>) => ({
      ...rb,
      audienceScopeId: undefined,
      members: roster2,
      origin: "cron",
      destination: { ...destination, audienceScopeId },
    });
    const u3 = scopeId("personal", "U3");
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ["internal-room", rb, [owned, granted, orgGranted, orgId]],
      ["internal-roster", { ...rb, members: roster2 }, [owned, granted, orgGranted, memberGranted, orgId]],
      ["internal-partial-roster", { ...rb, members: roster3 }, [owned, granted, orgGranted, orgId]],
      ["public-channel", { scopeId: pubRoom, audienceScopeId: pubRoom, members: roster2 }, [orgGranted, orgId]],
      ["guest-flag", { ...rb, internalAudience: false }, [owned, granted]],
      ["guest-member", { ...rb, members: guest }, [owned, granted]],
      ["cross-scope", { audienceScopeId: undefined, origin: "cron", destination: dest }, [owned, granted]],
      ["unattested", { audienceScopeId: undefined, internalAudience: false }, []],
      [
        "room-cron-member-dm",
        roomCronTo(u1, { type: "principal", target: "U1" }),
        [owned, granted, orgGranted, memberGranted, orgId],
      ],
      ["room-cron-outsider-dm", roomCronTo(u3, { type: "principal", target: "U3" }), []],
      ["room-cron-other-room", roomCronTo(other, { type: "slack", target: "C-OTHER" }), [otherId]],
    ];
    for (const [label, extra, allowed] of cases) {
      const tok = await capFor("U1", extra);
      assert.deepEqual(await listIds(tok), allowed.slice().sort(), label);
      const want = ids.map((id) => (allowed.includes(id) ? [200, 200] : [404, 404]));
      const got = await Promise.all(
        ids.map(async (id) => [
          (await get(`/v1/files/${id}`, tok)).status,
          (await get(`/v1/files/${id}/content`, tok)).status,
        ]),
      );
      assert.deepEqual(got, want, label);
    }
    assert.equal((await get("/v1/files", await capFor("U3", rb))).status, 403);
    assert.deepEqual(await listIds(await capFor("U1", rb), `?scope=${encodeURIComponent(u1)}`), []);
    assert.deepEqual(
      await listIds(await capFor("U1", rb), `?scope=${encodeURIComponent(room)}`),
      [owned, granted, orgGranted].sort(),
    );
    await built.users.record({ id: "B1", source: "turn", at: Date.now() });
    await built.users.markApps(["B1"]);
    const botTok = await capFor("B1", { ...rb, botActor: true, members: [{ id: "B1", type: "internal" }] });
    assert.deepEqual(await listIds(botTok), [owned, granted, orgGranted, orgId].sort());
    assert.equal((await get(`/v1/files/${mineId}`, botTok)).status, 404);
    const botForeign = await capFor("B1", {
      scopeId: room,
      audienceScopeId: undefined,
      botActor: true,
      members: [{ id: "B1", type: "internal" }],
      destination: { type: "slack", target: "C-OTHER", audienceScopeId: other },
    });
    assert.deepEqual(await listIds(botForeign), []);
    assert.equal((await get(`/v1/files/${otherId}`, botForeign)).status, 404);
    const proj = (await built.app.createProject("U1", "P-AUD"))!;
    const projFile = await seed("proj-owned", proj.scopeId, proj.scopeId);
    const crossProj = await capFor("U1", {
      audienceScopeId: undefined,
      origin: "cron",
      destination: { type: "slack", target: "P-AUD", audienceScopeId: proj.scopeId },
    });
    assert.deepEqual(await listIds(crossProj), [projFile]);
    assert.equal((await get(`/v1/files/${projFile}/content`, crossProj)).status, 200);
    const paged: string[] = [];
    let cur: string | undefined;
    const roomTok = await capFor("U1", rb);
    do {
      const p = (await (await get(`/v1/files?limit=1${cur ? `&cursor=${cur}` : ""}`, roomTok)).json()) as {
        owned: { id: string }[];
        shared: { id: string }[];
        nextCursor?: string;
      };
      paged.push(...[...p.owned, ...p.shared].map((f) => f.id));
      cur = p.nextCursor;
    } while (cur);
    assert.deepEqual(paged.sort(), [owned, granted, orgGranted, orgId].sort());
    for (const shareTok of [roomTok, await capFor("U1", { ...rb, internalAudience: false })]) {
      const shareRes = await fetch(`${base}/v1/share`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-capability": shareTok },
        body: JSON.stringify({ type: "file", id: mineId, toScope: room, permission: "read" }),
      });
      assert.equal(shareRes.status, 404);
    }
    const personaHome = scopeId("personal", "system:persona:p1");
    const personaFile = await seed("persona-tidy", personaHome);
    const personaTok = await capFor("system:persona:p1", { scopeId: personaHome, audienceScopeId: personaHome });
    assert.deepEqual(await listIds(personaTok), [personaFile]);
    assert.equal((await get(`/v1/files/${personaFile}/content`, personaTok)).status, 200);
    assert.equal((await get(`/v1/files/${mineId}`, personaTok)).status, 404);
    const sysChTok = await capFor(`system:${room}`, { ...rb, members: roster2 });
    assert.deepEqual(await listIds(sysChTok), [owned, granted, orgGranted, memberGranted, orgId].sort());
    assert.equal((await get(`/v1/files/${mineId}`, sysChTok)).status, 404);
    const staleRosterTok = await capFor("U1", { ...rb, members: roster2 });
    await built.app.upsertChannels(
      [{ channelId: "C-AUD", name: "aud", isPrivate: true }],
      [
        { channelId: "C-AUD", principalId: "U1" },
        { channelId: "C-AUD", principalId: "U2" },
        { channelId: "C-AUD", principalId: "U3" },
      ],
    );
    assert.equal((await get(`/v1/files/${memberGranted}`, staleRosterTok)).status, 404);
    await built.app.upsertChannels(
      [
        { channelId: "C-AUD", name: "aud", isPrivate: true },
        { channelId: "C-PUB", name: "pub", isPrivate: false },
      ],
      [
        { channelId: "C-AUD", principalId: "U1" },
        { channelId: "C-AUD", principalId: "U2" },
        { channelId: "C-AUD", principalId: "G1" },
        { channelId: "C-PUB", principalId: "U1" },
        { channelId: "C-PUB", principalId: "G1" },
      ],
    );
    assert.equal((await get(`/v1/files/${orgId}`, staleRosterTok)).status, 404);
    assert.equal(
      (await get(`/v1/files/${orgId}`, await capFor("U1", { scopeId: pubRoom, audienceScopeId: pubRoom }))).status,
      404,
    );
    const groupRoom = scopeId("group", "G-AUD");
    await built.app.upsertGroups([
      { groupId: "G-AUD", principalId: "U1" },
      { groupId: "G-AUD", principalId: "G1" },
    ]);
    assert.equal(
      (await get(`/v1/files/${orgId}`, await capFor("U1", { scopeId: groupRoom, audienceScopeId: groupRoom }))).status,
      404,
    );
  });
});
