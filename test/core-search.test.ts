import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreSearch, type SearchBackend } from "../src/search/core-search.ts";
import { createIntersectionBackend } from "../src/search/backends.ts";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { CAPABILITY_TTL_MS, mintCapabilityToken, type CapabilityClaims } from "../src/auth/capability-token.ts";
import { signedRequestHeaders } from "../plugins/chassis/src/source-auth-sign.ts";
import { scopeId } from "../src/types.ts";
import { artifactPath } from "../src/files/file-artifact-store.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const principals = [
  { id: "alice@example.com", type: "internal" as const },
  { id: "bob@example.com", type: "internal" as const },
];
test("core search canonicalizes the principal floor and isolates failures", async () => {
  const seen: string[][] = [];
  const backend = (name: string, fail = false): SearchBackend => ({
    name,
    async search(r) {
      seen.push(r.principals.map((p) => p.id));
      if (fail) throw new Error("down");
      return [{ id: name, type: "page", snippet: r.query }];
    },
  });
  const result = await createCoreSearch([backend("one"), backend("bad", true), backend("two")]).search({
    query: "plan",
    principals: [principals[1]!, principals[0]!, principals[0]!],
  });
  assert.deepEqual(seen, Array(3).fill(["alice@example.com", "bob@example.com"]));
  assert.deepEqual(
    result.hits.map((h) => h.backend),
    ["one", "two"],
  );
  assert.deepEqual(result.failedBackends, ["bad"]);
});
test("intersection backend requires visibility to every principal", async () => {
  const backend = createIntersectionBackend({
    name: "files",
    key: (h) => h.id,
    searchForPrincipal: async (p) =>
      p.id.startsWith("alice")
        ? [
            { id: "shared", type: "file", snippet: "x" },
            { id: "private", type: "file", snippet: "x" },
          ]
        : [{ id: "shared", type: "file", snippet: "x" }],
  });
  assert.deepEqual(
    (await backend.search({ query: "x", principals, limit: 20 })).map((h) => h.id),
    ["shared"],
  );
});
test("POST /v1/search derives principals from capability and shared scopes fail closed", async () => {
  const secret = "search-route-secret".repeat(3);
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "search-")), signingSecret: secret }));
  await built.directory.replace(principals.map((p) => ({ principalId: p.id, displayName: p.id, type: p.type })));
  await built.directory.replaceChannels(
    [
      { channelId: "C1", name: "private", isPrivate: true },
      { channelId: "C-PUB", name: "public", isPrivate: false },
      { channelId: "C-ALICE", name: "alice-only", isPrivate: true },
      { channelId: "C-EXT", name: "partner-shared", isPrivate: false, isExternal: true },
    ],
    [
      ...principals.map((p) => ({ channelId: "C1", principalId: p.id })),
      ...principals.map((p) => ({ channelId: "C-PUB", principalId: p.id })),
      { channelId: "C-ALICE", principalId: principals[0]!.id },
      ...principals.map((p) => ({ channelId: "C-EXT", principalId: p.id })),
    ],
  );
  await built.app.ingestSurfaceEvents([
    { container: "C1", ts: "1", text: "pelican launch shared", kind: "channel" },
    { container: "C-ALICE", ts: "2", text: "pelican launch private", kind: "channel" },
    { container: "D-ALICE", ts: "3", text: "pelican launch dm", kind: "dm", members: [principals[0]!.id] },
    { container: "C-EXT", ts: "4", text: "pelican launch external", kind: "channel" },
  ]);
  const [fileId, orgFileId] = ["0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"];
  await built.directory.replaceGroups([], Date.now(), ["G-UNKNOWN"], [], []);
  const c1 = scopeId("channel", "C1");
  const personal = scopeId("personal", principals[0]!.id);
  const session = await built.sessions.getOrCreateByThread("slack:C1:1", "channel", c1);
  const extraC1 = await built.sessions.getOrCreateByThread("slack:C1:2", "channel", c1);
  const otherSession = await built.sessions.getOrCreateByThread(
    "slack:C-ALICE:1",
    "channel",
    scopeId("channel", "C-ALICE"),
  );
  for (const s of [session, extraC1, otherSession])
    for (const principal of principals) await built.sessions.addParticipant(s.id, principal.id);
  for (const s of [session, otherSession]) await built.sessions.updateTitle(s.id, "Pelican plan");
  await built.sessions.updateTitle(extraC1.id, "Standup notes");
  const proj = (await built.app.createProject(principals[0]!.id, "Alpha"))!;
  const own = { owner: principals[0]!.id, createdBy: principals[0]!.id, ownerScopeId: personal };
  const cron = await built.app.createCron({ ...own, schedule: { everyMs: 60_000 }, action: "check" });
  await built.app.createWebhook({ ...own, action: "hook", verification: { scheme: "github", secret: "s" } });

  const [directTxt, directBin, c1File] = ["1".repeat(32), "2".repeat(32), "3".repeat(32)];
  for (const [id, ownerScopeId, name, mimetype, text] of [
    [fileId, personal, `${fileId}.txt`, "text/plain", "the launch codename is pelican"],
    [orgFileId, scopeId("org", "default-org"), `${orgFileId}.txt`, "text/plain", "the launch codename is pelican"],
    [directTxt, personal, "direct.txt", "text/plain", "the launch codename is pelican"],
    [directBin, personal, "pelican.png", "image/png", "the launch codename is pelican"],
    [c1File, c1, "room.txt", "text/plain", "ok"],
  ] as const)
    await built.files.put({
      id,
      ownerScopeId,
      createdBy: principals[0]!.id,
      name,
      path: artifactPath(id, name),
      mimetype,
      data: Buffer.from(text),
      direction: "in",
    });
  for (const id of [directTxt, directBin])
    await built.acl.grant(tenant, {
      ownerScopeId: scopeId("personal", principals[0]!.id),
      ref: id,
      granteeScopeId: scopeId("personal", principals[1]!.id),
      permission: "read",
      grantedBy: principals[0]!.id,
    });
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: secret,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const mkClaims = (members?: any, dm?: Partial<CapabilityClaims>): CapabilityClaims => {
    const scope = dm?.scopeId ?? (!members && dm ? personal : c1);
    return {
      actorId: principals[0]!.id,
      scopeId: scope,
      audienceScopeId: scope,
      internalAudience: true,
      ...(members ? { members } : {}),
      ...dm,
      exp: Date.now() + CAPABILITY_TTL_MS,
    };
  };
  const token = (members?: any, dm?: Partial<CapabilityClaims>) => mintCapabilityToken(mkClaims(members, dm), secret);
  const req = (path: string, cap: string, body?: object) =>
    fetch(`${base}${path}`, {
      method: body ? "POST" : "GET",
      headers: { ...(body ? { "content-type": "application/json" } : {}), "x-agent-capability": cap },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const json = async (path: string, cap: string, body?: object) => (await (await req(path, cap, body)).json()) as any;
  const post = (cap: string) => req("/v1/search", cap, { query: "pelican" });
  try {
    const c1Claims = mkClaims(principals, { sessionId: session.id, personAuthority: true });
    const c1Tok = await mintCapabilityToken(c1Claims, secret);
    const groupAud = (id: string) => built.app.roomAudience(mkClaims(principals, { scopeId: scopeId("group", id) }));
    assert.deepEqual(
      [(await groupAud("G-UNKNOWN")).internalRoom, (await groupAud("G-UNLISTED")).internalRoom],
      [false, true],
    );
    assert.equal((await built.app.listSessions(c1Claims)).length, 2);
    for (const k of ["projects", "webhooks", "crons"] as const)
      assert.equal((await json(`/v1/${k}`, c1Tok))[k].length, 1);
    for (const p of [`/v1/shares/file/${c1File}`, `/v1/shares/cron/${cron.id}`])
      assert.equal((await req(p, c1Tok)).status, 200);
    const ok = await post(await token(principals));
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { hits: Array<{ id: string }> };
    assert.deepEqual(
      body.hits.map((hit) => hit.id).sort(),
      ["C1:1", directTxt, directBin, orgFileId, `${session.id}:0`].sort(),
      "shared search enforces room session scope and participant visibility floor",
    );

    const missing = await post(await token());
    assert.equal(missing.status, 409);
    assert.equal(((await missing.json()) as { error: string }).error, "principal_set_unavailable");
    const guest = { id: "guest@ext.test", type: "guest" as const };
    await built.directory.replace([
      ...principals.map((p) => ({ principalId: p.id, displayName: p.id, type: p.type })),
      { principalId: guest.id, displayName: "Guest", type: guest.type },
    ]);
    await built.directory.replaceChannels(
      [{ channelId: "C1", name: "private", isPrivate: true }],
      [...principals, guest].map((p) => ({ channelId: "C1", principalId: p.id })),
      Date.now(),
      ["C1"],
      [],
      true,
    );
    for (const tok of [
      c1Tok,
      await token(principals, { internalAudience: false }),
      await token([principals[0]!, guest]),
      await token(undefined, { audienceScopeId: undefined }),
    ]) {
      const denied = await post(tok);
      assert.deepEqual([denied.status, ((await denied.json()) as any).error], [403, "internal_audience_required"]);
    }
    assert.deepEqual(
      (await built.app.listSessions(c1Claims)).map((s) => s.id),
      [session.id],
    );
    for (const k of ["projects", "webhooks", "crons"] as const)
      assert.deepEqual((await json(`/v1/${k}`, c1Tok))[k], []);
    for (const [p, s, b] of [
      [`/v1/shares/file/${c1File}`, 404],
      [`/v1/shares/cron/${cron.id}`, 404],
      [`/v1/shares/cron/${cron.id}`, 404, { scope: c1 }],
      ["/v1/projects", 403, { name: "Blocked" }],
    ] as const)
      assert.equal((await req(p, c1Tok, b)).status, s);
    const srcPath = `/v1/projects?principalId=${encodeURIComponent(principals[0]!.id)}`;
    const srcHeaders = signedRequestHeaders(secret, "GET", srcPath, "");
    assert.equal(
      ((await (await fetch(`${base}${srcPath}`, { headers: srcHeaders })).json()) as any).projects[0]?.id,
      proj.id,
    );
    assert.deepEqual((await built.app.search({ query: "pelican", principals: [principals[0]!, guest] })).hits, []);

    const events = (await built.auditLog.events(tenant)).filter((e) => e.action === "search.query");
    assert.equal(events.length, 1, "a fail-closed request runs no search and records none");
    assert.match(events[0]!.detail ?? "", /"principals":\["alice@example.com","bob@example.com"\]/);
    assert.doesNotMatch(events[0]!.detail ?? "", /pelican/, "query text is not copied into the audit log");

    const inDm = async (dm: { botActor?: true }) =>
      ((await (await post(await token(undefined, dm))).json()) as { hits: Array<{ id: string }> }).hits
        .map((hit) => hit.id)
        .sort();
    const pubRes = await post(await token(principals, { scopeId: scopeId("channel", "C-PUB") }));
    assert.equal(pubRes.status, 200);
    assert.deepEqual(
      ((await pubRes.json()) as { hits: Array<{ id: string }> }).hits.map((hit) => hit.id).sort(),
      ["C1:1", orgFileId].sort(),
      "public-channel search withholds direct person-to-person files (text and binary)",
    );
    const dmHits = [
      fileId,
      directTxt,
      directBin,
      "C-ALICE:2",
      "C1:1",
      "D-ALICE:3",
      orgFileId,
      `${session.id}:0`,
      `${otherSession.id}:0`,
    ];
    assert.deepEqual(await inDm({}), dmHits.sort());
    assert.deepEqual(
      await inDm({ botActor: true }),
      ["C-ALICE:2", "C1:1", orgFileId],
      "bot work in a person's DM keeps rooms and org files but loses their own files and DM",
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("file search retains common artifact identities when viewers own different copies", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "search-copies-")) }));
  const project = scopeId("group", "search-copy-project");
  const ids = ["shared-copy-alice", "shared-copy-bob"];
  for (const [index, author] of principals.entries()) {
    const id = ids[index]!;
    const ownerScopeId = scopeId("personal", author.id);
    await built.files.put({
      id,
      ownerScopeId,
      createdBy: author.id,
      createdInScope: project,
      name: "pelican.txt",
      path: artifactPath(id, "pelican.txt"),
      mimetype: "text/plain",
      data: Buffer.from("pelican launch"),
      direction: "in",
      createdAt: index + 1,
    });
    await built.acl.grant(tenant, {
      ownerScopeId,
      ref: id,
      granteeScopeId: scopeId("personal", principals[1 - index]!.id),
      permission: "read",
      grantedBy: author.id,
    });
  }
  const alice = await built.app.listFilesForViewer(tenant, principals[0]!.id);
  const bob = await built.app.listFilesForViewer(tenant, principals[1]!.id);
  assert.deepEqual(
    alice.owned.map((f) => f.id),
    [ids[0]],
  );
  assert.deepEqual(
    bob.owned.map((f) => f.id),
    [ids[1]],
  );
  const result = await built.app.search({ query: "pelican", principals });
  assert.deepEqual(
    result.hits
      .filter((hit) => hit.backend === "files")
      .map((hit) => hit.id)
      .sort(),
    ids,
  );
});

test("file search still reaches shared artifacts outside the first document page", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "search-shared-pages-")) }));
  const ownerScopeId = scopeId("personal", "carol@example.com");
  for (let n = 0; n < 205; n++) {
    const id = "shared-search-" + n;
    await built.files.put({
      id,
      path: artifactPath(id, "pelican.txt"),
      ownerScopeId,
      createdBy: "carol@example.com",
      name: "note.txt",
      mimetype: "text/plain",
      data: Buffer.from(n === 0 ? "pelican milestone" : "unrelated " + n),
      direction: "out",
      createdAt: n,
    });
    for (const person of principals)
      await built.acl.grant(tenant, {
        ownerScopeId,
        ref: id,
        granteeScopeId: scopeId("personal", person.id),
        permission: "read",
        grantedBy: "carol@example.com",
      });
  }
  const page = await built.app.listFilesForViewer(tenant, principals[0]!.id, { limit: 200 });
  assert.equal(page.shared.length, 200);
  assert.ok(page.nextCursor);
  assert.equal(
    page.shared.some((file) => file.id === "shared-search-0"),
    false,
  );
  const result = await built.app.search({ query: "pelican", principals });
  assert.deepEqual(
    result.hits.filter((hit) => hit.backend === "files").map((hit) => hit.id),
    ["shared-search-0"],
  );
});
