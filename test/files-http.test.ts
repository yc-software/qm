import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp, type AppDeps } from "../src/api/app.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { fileArtifactId, type FileArtifactStore } from "../src/files/file-artifact-store.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import { scopeId, type ScopeId } from "../src/types.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const ORG = "default-org";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x7f]);
const channel = scopeId("channel", "C1");

function makeApp(files: FileArtifactStore, acl: ReturnType<typeof createAclStore>) {
  return createApp({
    acl,
    files,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as AppDeps);
}

function makeUploadApp(
  files: FileArtifactStore,
  acl: ReturnType<typeof createAclStore>,
  botRoles: Record<string, "owner" | "write" | "read"> = {},
  channelLookups: string[] = [],
  rosterLookups: string[] = [],
  roleLookups: string[] = [],
) {
  const personas = {
    list: async (principalId: string) => ({ status: "ok", value: botRoles[principalId] ? [{ id: "B1" }] : [] }),
    role: async (principalId: string, personaId: string) => (
      roleLookups.push(principalId),
      personaId === "B1" ? botRoles[principalId] : undefined
    ),
  };
  const identity = {
    classify: (id: string) => ({ id, type: id === "U5" ? "external" : "internal" }),
    isInternal: (p: { type: string }) => p.type === "internal",
  };
  const directory = {
    listChannelsFor: async (principalId: string) => {
      channelLookups.push(principalId);
      return principalId === "U1" || principalId === "U2" ? [{ channelId: "C1", name: "eng", isPrivate: true }] : [];
    },
    channelMember: async (channelId: string, principalId: string) =>
      channelId === "C1" && (principalId === "U1" || principalId === "U2"),
    roomAudienceStatus: async (_kind: string, id: string) => (
      rosterLookups.push(id),
      { status: "internal" as const, members: [{ principalId: "U1", displayName: "U1", type: "internal" as const }] }
    ),
  };
  const sessions = { listByParticipant: async (_p: string) => [], participantScopes: async (_p: string) => [] };
  const auditLog = { record: () => undefined };
  const crons = { list: async () => [] };
  const webhooks = { list: async () => [] };
  const skills = { list: async () => [] };
  const deploy = { listApps: async () => [] };
  return createApp({
    acl,
    files,
    identity,
    directory,
    sessions,
    auditLog,
    crons,
    webhooks,
    skills,
    deploy,
    personas,
  } as unknown as AppDeps);
}

async function* chunks(data: Uint8Array): AsyncIterable<Uint8Array> {
  yield data;
}

async function drain(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

test("owner sees their own file in owned[] and can open its bytes", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const app = makeApp(
    files,
    createAclStore(createPostgresGrantStore(testDatabaseUrl()), { resolveFiles: (refs) => files.resolveByIds(refs) }),
  );
  const id = fileArtifactId("run-1", "out", 0);
  await files.put({
    id,
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    name: "flag.png",
    path: `artifacts/${id}/flag.png`,
    mimetype: "image/png",
    data: PNG,
    direction: "out",
  });

  const page = await app.listFilesForViewer(tenant, "U1");
  assert.equal(page.owned.length, 1);
  assert.equal(page.owned[0]!.name, "flag.png");
  assert.equal(page.owned[0]!.openable, true);
  assert.equal(page.shared.length, 0);

  const opened = await app.openFileForViewer(tenant, id, "U1", false);
  assert.ok(opened);
  assert.deepEqual(await drain(opened!.stream), PNG);
});

test("a grantee sees a shared file in shared[] and can open it; the owner doesn't double-list it", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const app = makeApp(files, acl);
  const owner = scopeId("personal", "U1");
  const id = fileArtifactId("share", "out", 0);
  await files.put({
    id,
    ownerScopeId: owner,
    createdBy: "U1",
    name: "redline.md",
    path: "redline.md",
    mimetype: "text/markdown",
    data: Buffer.from("v1"),
    direction: "out",
  });
  await acl.grant(tenant, {
    ownerScopeId: owner,
    ref: id,
    granteeScopeId: scopeId("personal", "U2"),
    permission: "read",
    grantedBy: "U1",
  });

  const u2 = await app.listFilesForViewer(tenant, "U2");
  assert.equal(u2.owned.length, 0, "U2 doesn't own it");
  assert.equal(u2.shared.length, 1, "U2 sees it as shared");
  assert.equal(u2.shared[0]!.id, id);
  assert.equal(u2.shared[0]!.ownerScopeId, owner, "shared rows retain their provenance for an accurate UI label");

  const opened = await app.openFileForViewer(tenant, id, "U2", false);
  assert.ok(opened, "the grant authorizes the bytes");
  assert.deepEqual(await drain(opened!.stream), Buffer.from("v1"));
});

test("a stranger sees nothing and cannot open the file (404 = null)", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const app = makeApp(
    files,
    createAclStore(createPostgresGrantStore(testDatabaseUrl()), { resolveFiles: (refs) => files.resolveByIds(refs) }),
  );
  const id = fileArtifactId("run-1", "out", 0);
  await files.put({
    id,
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    name: "secret.png",
    path: "secret.png",
    mimetype: "image/png",
    data: PNG,
    direction: "out",
  });

  const page = await app.listFilesForViewer(tenant, "U3");
  assert.equal(page.owned.length, 0);
  assert.equal(page.shared.length, 0);
  assert.equal(
    await app.openFileForViewer(tenant, id, "U3", false),
    null,
    "not-authorized is indistinguishable from not-found",
  );
});

test("an org grant surfaces the file to any org member", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const app = makeApp(files, acl);
  const owner = scopeId("personal", "U1");
  const id = fileArtifactId("orgshare", "out", 0);
  await files.put({
    id,
    ownerScopeId: owner,
    createdBy: "U1",
    name: "poster.png",
    path: "poster.png",
    mimetype: "image/png",
    data: PNG,
    direction: "out",
  });
  await acl.grant(tenant, {
    ownerScopeId: owner,
    ref: id,
    granteeScopeId: scopeId("org", ORG),
    permission: "read",
    grantedBy: "U1",
  });

  const page = await app.listFilesForViewer(tenant, "U9");
  assert.equal(page.shared.length, 1, "any org member sees an org-granted file");
  assert.ok(await app.openFileForViewer(tenant, id, "U9", false));
});

test("openFileForViewer returns null when the bytes are gone (a backfilled history row)", async () => {
  const owner = scopeId("personal", "U1");
  const id = "backfill-1";
  const row = {
    id,
    ownerScopeId: owner,
    createdBy: "U1",
    name: "old.png",
    path: "old.png",
    mimetype: "image/png",
    sizeBytes: 10,
    blobKey: null,
    sha256: null,
    direction: "out" as const,
    source: "backfill" as const,
    createdAt: 1,
    updatedAt: 1,
    enabled: true,
  };
  const files = {
    get: async () => row,
    open: async () => null,
  } as unknown as FileArtifactStore;
  const app = makeApp(
    files,
    createAclStore(createPostgresGrantStore(testDatabaseUrl()), { resolveFiles: (refs) => files.resolveByIds(refs) }),
  );

  assert.equal(
    await app.openFileForViewer(tenant, id, "U1", false),
    null,
    "owner is authorized but the bytes are unavailable → 404",
  );
  assert.equal(await app.editFileForViewer(tenant, id, "U1", '"null"'), "not_found");
});

test("uploadFileForViewer stores a personal inbound file", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const app = makeUploadApp(
    files,
    createAclStore(createPostgresGrantStore(testDatabaseUrl()), { resolveFiles: (refs) => files.resolveByIds(refs) }),
  );

  const file = await app.uploadFileForViewer(tenant, "U1", {
    name: "../notes.txt",
    mimetype: "text/plain",
    data: chunks(Buffer.from("hello")),
  });
  assert.ok(file);
  assert.equal(file!.name, "notes.txt");
  assert.equal(file!.direction, "in");
  assert.equal(file!.createdInScope, scopeId("personal", "U1"));

  const page = await app.listFilesForViewer(tenant, "U1");
  assert.deepEqual(
    page.owned.map((f) => f.id),
    [file!.id],
  );
  assert.deepEqual(
    await drain((await app.openFileForViewer(tenant, file!.id, "U1", false))!.stream),
    Buffer.from("hello"),
  );
});

test("uploadFileForViewer to a shared context is visible to another context member", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const app = makeUploadApp(files, acl);

  const file = await app.uploadFileForViewer(tenant, "U1", {
    scopeId: channel,
    name: "brief.pdf",
    mimetype: "application/pdf",
    data: chunks(PNG),
  });
  assert.ok(file);
  assert.equal(file!.createdInScope, channel);
  const grants = await acl.grantsFor(tenant, scopeId("personal", "U1"), file!.id);
  assert.equal(
    grants.some((g) => g.granteeScopeId === channel),
    true,
  );

  const context = await app.listScopeResources(tenant, "U2", channel);
  assert.deepEqual(
    context?.files.map((f) => f.name),
    ["brief.pdf"],
  );
  assert.deepEqual(await drain((await app.openFileForViewer(tenant, file!.id, "U2", false))!.stream), PNG);
});

test("a bot's files follow the bot's access list: members read, editors add, others get nothing", async () => {
  const database = testDatabaseUrl();
  const files = createPostgresFileArtifactStore(database, createMemoryDurableByteStore());
  let resolves = 0;
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    resolveFiles: (refs) => (resolves++, files.resolveByIds(refs)),
  });
  const lookups: string[] = [];
  const rosters: string[] = [];
  const roleReads: string[] = [];
  const botRoles: Record<string, "read" | "write"> = { U1: "write", U2: "read", U5: "read" };
  const app = makeUploadApp(files, acl, botRoles, lookups, rosters, roleReads);
  const bot = scopeId("persona", "B1");
  const upload = (who: string, scope?: ScopeId) =>
    app.uploadFileForViewer(tenant, who, { ...(scope ? { scopeId: scope } : {}), name: "a.md", data: chunks(PNG) });
  const held = async (who: string) => {
    const p = await app.listFilesForViewer(tenant, who, { ownerScope: bot });
    return [...p.owned, ...p.shared].map((f) => f.id);
  };
  const grant = (ownerScopeId: ScopeId, ref: string) =>
    acl.grant(tenant, {
      ownerScopeId,
      ref,
      granteeScopeId: scopeId("personal", "U3"),
      permission: "read",
      grantedBy: "U1",
    });

  const [mine, file] = [await upload("U1"), await upload("U1", bot)];
  assert.equal(file!.ownerScopeId, bot);
  assert.deepEqual([await upload("U2", bot), await upload("U3", bot)], [null, null]);
  lookups.length = 0;
  assert.deepEqual([await held("U1"), await held("U2")], [[file!.id], [file!.id]]);
  assert.ok(await app.openFileForViewer(tenant, file!.id, "U2", false));
  assert.deepEqual(lookups, []);
  assert.deepEqual([await held("U3"), await held("U5")], [[], []]);
  assert.deepEqual(lookups, ["U3"]);
  assert.equal(await app.openFileForViewer(tenant, file!.id, "U3", false), null);

  const listed = async (who: string) => (await app.fileForViewer(tenant, file!.id, who, false, null, true))!;
  const editable = async (who: string) =>
    (await app.openFileForViewer(tenant, file!.id, who, false, undefined, null, true))!.editable;
  const opened = (await app.openFileForViewer(tenant, file!.id, "U2", false))!;
  const edit = async (
    who: string,
    etag: string | undefined = opened.etag,
    data: AsyncIterable<Uint8Array> = chunks(Buffer.from("# new")),
    roleDuringUpload = botRoles[who],
  ) => {
    const save = await app.editFileForViewer(tenant, file!.id, who, etag, "U9");
    const role = botRoles[who];
    Object.assign(botRoles, { [who]: roleDuringUpload });
    const result = typeof save === "string" ? save : await save(data);
    Object.assign(botRoles, { [who]: role });
    return result;
  };
  assert.deepEqual([await editable("U1"), await editable("U2"), opened.editable], [true, false, undefined]);
  const page = await app.listFilesForViewer(tenant, "U1", { ownerScope: bot }, undefined, false, null, true);
  assert.deepEqual([(await listed("U1")).etag, [...page.owned, ...page.shared][0]!.etag], [opened.etag, opened.etag]);
  assert.equal("etag" in (await app.fileForViewer(tenant, file!.id, "U1", false))!, false);
  assert.deepEqual(
    [
      await edit("U2"),
      await edit("U3"),
      await app.editFileForViewer(tenant, file!.id, "U1", undefined, "U9"),
      await edit("U1", ""),
      await edit("U1", "bare"),
      await edit("U1", `W/${opened.etag}`),
    ],
    ["forbidden", "not_found", "precondition_required", "precondition_failed", "invalid_if_match", "weak_validator"],
  );
  roleReads.length = 0;
  const edited = await edit("U1", `"other", ${opened.etag}`);
  assert.ok(typeof edited !== "string" && edited.etag !== opened.etag);
  assert.deepEqual([(await listed("U1")).sizeBytes, roleReads], [5, ["U1", "U1", "U1", "U1"]]);
  assert.deepEqual([edited.file.sizeBytes, (await listed("U2")).sizeBytes, await edit("U1")], [5, 5, "stale"]);
  assert.equal(await edit("U1", edited.etag, undefined, "read"), "forbidden");
  const demotedMidCopy = await edit(
    "U1",
    edited.etag,
    (async function* () {
      botRoles.U1 = "read";
      yield Buffer.from("after demotion");
    })(),
  );
  botRoles.U1 = "write";
  assert.deepEqual([demotedMidCopy, (await listed("U2")).sizeBytes], ["forbidden", 5]);
  const pic = await app.uploadFileForViewer(tenant, "U1", {
    scopeId: bot,
    name: "p.png",
    mimetype: "image/png",
    data: chunks(PNG),
  });
  assert.equal((await app.openFileForViewer(tenant, pic!.id, "U1", false, undefined, null, true))!.editable, false);
  assert.equal(await app.editFileForViewer(tenant, pic!.id, "U1", "*"), "unsupported_media_type");
  assert.deepEqual(
    (await createPostgresAuditLog(database).tail(tenant, { limit: 9 })).map((event) => [
      event.action,
      event.principalId,
      event.scopeLabel,
      event.impersonatedBy,
    ]),
    [["file.edit", "U1", bot, "U9"]],
  );
  const moved = await edit(
    "U1",
    edited.etag,
    (async function* () {
      await files.setOwnerScope(tenant, file!.id, scopeId("persona", "B2"));
      yield Buffer.from("moved away");
    })(),
  );
  await files.setOwnerScope(tenant, file!.id, bot);
  assert.deepEqual([moved, (await listed("U2")).sizeBytes], ["not_found", 5]);
  const saveStaged = await app.editFileForViewer(tenant, file!.id, "U1", edited.etag);
  assert.ok(typeof saveStaged === "function");
  await files.setOwnerScope(tenant, file!.id, scopeId("personal", "U1"));
  assert.equal(await saveStaged(chunks(Buffer.from("cross-audience"))), "stale");
  await files.setOwnerScope(tenant, file!.id, bot);

  await grant(scopeId("personal", "U1"), mine!.id);
  await grant(bot, file!.id);
  resolves = 0;
  assert.deepEqual(await held("U3"), [file!.id]);
  assert.equal(resolves, 0);

  const roomFile = await files.put({
    id: fileArtifactId("room-own", "in", 0),
    ownerScopeId: channel,
    createdBy: "U1",
    name: "room.md",
    path: "artifacts/room-own/room.md",
    mimetype: "text/markdown",
    data: Buffer.from("room"),
    direction: "in",
  });
  const cap = {
    actorId: "U1",
    scopeId: channel,
    audienceScopeId: channel,
    internalAudience: true,
    aud: "qm-control",
    exp: Date.now() + 60_000,
  };
  const room = await app.listFilesForViewer(tenant, "U1", { ownerScope: channel }, undefined, false, cap);
  assert.deepEqual([room.owned.map((f) => f.id), rosters], [[roomFile.artifact.id], []]);
});

test("scoped file listing pages within the requested context", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const app = makeUploadApp(
    files,
    createAclStore(createPostgresGrantStore(testDatabaseUrl()), { resolveFiles: (refs) => files.resolveByIds(refs) }),
  );
  await app.uploadFileForViewer(tenant, "U1", {
    name: "personal.txt",
    mimetype: "text/plain",
    data: chunks(Buffer.from("personal")),
  });
  const shared = await app.uploadFileForViewer(tenant, "U1", {
    scopeId: channel,
    name: "channel.txt",
    mimetype: "text/plain",
    data: chunks(Buffer.from("channel")),
  });

  const page = await app.listFilesForViewer(tenant, "U1", { limit: 1 }, channel);
  assert.deepEqual(
    page.owned.map((file) => file.id),
    [shared!.id],
  );
  assert.equal(page.nextCursor, undefined, "unrelated files do not create a misleading next page");
});

test("project files collapse across contributors and turns before paging owned and shared documents", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const app = makeUploadApp(files, acl);
  const ledger: string[] = [];
  for (const [turn, author, documents] of [
    [1, "U1", [1, 2]],
    [2, "U2", [1, 2, 3, 4]],
    [3, "U2", [1, 2, 3, 4]],
  ] as const) {
    for (const document of documents) {
      const id = fileArtifactId(`turn-${turn}`, "out", document);
      const ownerScopeId = scopeId("personal", author);
      const path = `artifacts/${id}/document-${document}.txt`;
      await files.put({
        id,
        ownerScopeId,
        createdBy: author,
        path,
        name: `document-${document}.txt`,
        mimetype: "text/plain",
        data: Buffer.from(`document ${document}`),
        direction: "out",
        createdInScope: channel,
        createdAt: turn * 100,
      });
      await acl.grant(tenant, {
        ownerScopeId,
        ref: id,
        granteeScopeId: channel,
        permission: "read",
        grantedBy: author,
      });
      ledger.push(id);
    }
  }
  for (const viewer of ["U1", "U2"]) {
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await app.listFilesForViewer(tenant, viewer, { limit: 2, ...(cursor ? { cursor } : {}) }, channel);
      assert.ok(page.owned.length + page.shared.length <= 2, "the page limit applies to the combined document list");
      pages.push(page);
      cursor = page.nextCursor;
      assert.ok(pages.length <= 2, "four documents require only two pages");
    } while (cursor);
    const owned = pages.flatMap((p) => p.owned);
    const all = pages.flatMap((p) => [...p.owned, ...p.shared]);
    assert.equal(all.length, 4);
    assert.equal(new Set(all.map((f) => f.name)).size, 4);
    assert.equal(owned.length, viewer === "U1" ? 2 : 4, "owned copies remain owned in the grouped listing");
    for (const file of all) assert.ok(await app.openFileForViewer(tenant, file.id, viewer, false));
  }
  for (const id of ledger) assert.ok(await files.get(id), "deduplication does not delete the artifact ledger");
  const stranger = await app.listFilesForViewer(tenant, "U3", undefined, channel);
  assert.deepEqual([...stranger.owned, ...stranger.shared], []);
});

for (const authors of [["U1"], ["U2"], ["U1", "U2"]]) {
  test("scope resources drain file pages for " + authors.join(" and "), async () => {
    const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
    const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
      resolveFiles: (refs) => files.resolveByIds(refs),
    });
    const app = makeUploadApp(files, acl);
    for (let n = 0; n < 55; n++) {
      for (const [index, author] of authors.entries()) {
        const ownerScopeId = scopeId("personal", author);
        const id = fileArtifactId("many-" + author, "out", n);
        const path = "artifacts/" + id + "/file.txt";
        await files.put({
          id,
          path,
          ownerScopeId,
          createdBy: author,
          name: "file.txt",
          mimetype: "text/plain",
          data: Buffer.from(author + ":" + n),
          direction: "out",
          createdInScope: channel,
          createdAt: n * 2 + index,
        });
        await acl.grant(tenant, {
          ownerScopeId,
          ref: id,
          granteeScopeId: channel,
          permission: "read",
          grantedBy: author,
        });
      }
    }
    const resources = await app.listScopeResources(tenant, "U1", channel);
    assert.equal(resources?.files.length, 55 * authors.length);
    assert.equal(new Set(resources?.files.map((file) => file.id)).size, 55 * authors.length);
    for (const author of authors)
      assert.equal(resources?.files.filter((file) => file.ownerScopeId === scopeId("personal", author)).length, 55);
  });
}

test("file grants name one Files record, not its path or another generation", async () => {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const app = makeUploadApp(files, acl);
  const ownerScopeId = scopeId("personal", "U1");
  const input = {
    ownerScopeId,
    createdBy: "U1",
    name: "report.txt",
    path: "report.txt",
    mimetype: "text/plain",
    direction: "out" as const,
  };
  const original = (await files.put({ ...input, id: "original", data: Buffer.from("old") })).artifact;
  const replacement = (await files.put({ ...input, id: "replacement", data: Buffer.from("new") })).artifact;
  const grant = {
    ownerScopeId,
    granteeScopeId: scopeId("personal", "U2"),
    permission: "read" as const,
    grantedBy: "U1",
  };
  for (const ref of [input.path, "artifacts/original/report.txt", "nonexistent"])
    await assert.rejects(
      app.grant(tenant, { ...grant, ref }),
      /put the file in Files first with the helper from GET \/v1\/files\/upload-client/,
    );
  assert.deepEqual(await acl.find(tenant, { ownerScopeId }), []);
  await app.grant(tenant, { ...grant, ref: original.id });
  const metadata = await app.getArtifactHome("file", original.id);
  assert.equal(metadata?.grantRef, original.id);
  assert.deepEqual(
    (await app.listFilesForViewer(tenant, "U2")).shared.map((file) => file.id),
    [original.id],
  );
  const opened = await app.openFileForViewer(tenant, original.id, "U2", false);
  assert.ok(opened);
  assert.equal((await drain(opened.stream)).toString(), "old");
  assert.equal(await app.openFileForViewer(tenant, replacement.id, "U2", false), null);
  await files.delete(original.id);
  assert.deepEqual((await app.listFilesForViewer(tenant, "U2")).shared, []);
  assert.equal(await app.openFileForViewer(tenant, replacement.id, "U2", false), null);
});
