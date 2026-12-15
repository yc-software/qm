import { createAclStore } from "../src/acl/acl-store.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { resolveTurnContext } from "../src/resolution/turn-context.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import type { DirectoryStore } from "../src/directory/directory-store.ts";
import type { Resolution, Session } from "../src/types.ts";
import { renderRecall } from "../src/memory/cross-scope.ts";
import { createSemanticMemoryService } from "../src/memory/semantic-recall.ts";
import { scoredMemoryIndex } from "./support/scored-memory-index.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { testConfigStore, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { createArtifactAccess } from "../src/core/orchestrator/turn-tools.ts";
import { createPersonaService } from "../src/personas/persona-service.ts";
import { createPostgresPersonaStore } from "../src/personas/persona-store.ts";
import { entitledScopes } from "../src/resolution/context-filter.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { createToolContext } from "../src/tools/primitives.ts";
import { personalScope, scopeId, type ScopeId } from "../src/types.ts";
import { call, recordingRef, textOut } from "./support/agent-tools-fixtures.ts";

async function fixture() {
  const url = testDatabaseUrl();
  const memory = createPostgresMemoryService(url);
  const config = testConfigStore("test", { defaultSharingPosture: "open" });
  const files = createPostgresFileArtifactStore(url, createMemoryDurableByteStore());
  const auditLog = createPostgresAuditLog(url);
  const personas = createPersonaService({
    store: createPostgresPersonaStore(url),
    orgScope: "org:test",
    sessions: { setPersona: async () => {}, setRuntime: async () => {} },
    isActive: () => true,
    memberOf: async () => [],
  });
  let member = true;
  const resolution = {
    writableScopeId: personalScope("alice"),
    readOnlyScopeIds: ["org:test"],
    orgScopeId: "org:test",
    sharingPosture: "open",
    grantedHandles: [],
  } as unknown as Resolution;
  const acl = createAclStore(createPostgresGrantStore(url), {
    resolveFiles: (refs) => files.resolveByIds(refs),
  });
  const input: Parameters<typeof resolveTurnContext>[0] = {
    tenant,
    actor: { id: "alice", type: "internal" },
    audience: [{ id: "alice", type: "internal" }],
    audienceScopeId: personalScope("alice"),
    acl,
    targetScope: personalScope("alice"),
    personAuthority: true,
    sessions: { listByParticipant: async () => [{ scopeId: "channel:eng", createdAt: 1 }] as Session[] },
    isCurrentSharedScopeMember: async (actor, scope) => member && actor === "alice" && scope === "channel:eng",
    directory: {
      get: async () => null,
      resolveChannel: async () => ({ kind: "none" as const }),
      memberRecallRooms: async (_tenant: typeof tenant, actorId: string) => {
        if (!member || actorId !== "alice") return new Map();
        const postures = await Promise.all(
          ["org:test", personalScope("alice"), "channel:eng"].map((s) => config.getSharingPostureOwnDurable(s)),
        );
        if (postures.some((p) => p === "isolated")) return new Map();
        return new Map([["channel:eng", { label: "#eng", container: "eng" }]]);
      },
    } as unknown as DirectoryStore,
    config,
    resolution,
    memoryPolicy: { recall: "visible", capture: "writable", card: "on" },
    useMemory: true,
    ownScopeBotWork: false,
    memory,
    files,
    auditLog,
  };
  await memory.capture(personalScope("alice"), ["LOCAL_FACT"], Date.now());
  await memory.capture("channel:eng", ["SHARED_FACT", "long fact ".repeat(1500), "LAST_FACT"], Date.now());
  await files.put({
    id: "1".repeat(32),
    ownerScopeId: "channel:eng",
    createdBy: "alice",
    name: "plan.txt",
    path: "plan.txt",
    mimetype: "text/plain",
    data: Buffer.from("PLAN_CONTENT"),
    direction: "in",
  });
  return {
    input,
    acl,
    files,
    personas,
    memory,
    config,
    auditLog,
    removeMember: () => {
      member = false;
    },
  };
}

test("one context recalls capped, source-labelled memory and shares authority with reads, search, and files", async () => {
  const { input, auditLog } = await fixture();
  const context = await resolveTurnContext(input);
  const snapshot = await context.memorySnapshot();
  assert.equal(snapshot.held.has("channel:eng"), false, "snapshot does not load whole room notebooks");
  assert.equal(snapshot.loaded.has("channel:eng"), false);
  assert.equal(context.memoryLabels.has("channel:eng"), false, "room labels wait until shown");
  const noMatch = renderRecall(await context.recallMemory("", Promise.resolve(snapshot.loaded)), context.memoryLabels);
  assert.match(noMatch, /### (personal:)?alice[\s\S]*LOCAL_FACT/);
  assert.doesNotMatch(noMatch, /SHARED_FACT|LAST_FACT/, "room items require a query match");
  const matched = renderRecall(
    await context.recallMemory("LAST", Promise.resolve(snapshot.loaded)),
    context.memoryLabels,
  );
  assert.match(matched, /### (personal:)?alice[\s\S]*LOCAL_FACT/);
  assert.match(matched, /### #eng[\s\S]*LAST_FACT/);
  assert.equal(snapshot.held.get("channel:eng")!.size, 1);
  const capped = renderRecall(
    await context.recallMemory("LAST_FACT", Promise.resolve(snapshot.loaded)),
    context.memoryLabels,
  );
  assert.ok(capped.length <= 6000 && !capped.includes("long fact"), "prompt memory stays capped");
  const full = await context.readMemory("channel:eng");
  assert.match(full ?? "", /SHARED_FACT[\s\S]*LAST_FACT/);
  assert.ok(full!.length > 12000, "explicit reads still return the whole notebook");
  assert.match(
    (await context.searchMemory("SHARED_FACT", 20, "channel:eng"))!.hits[0]!,
    /^\[channel:eng\] #\d+ \(\d{4}-\d\d-\d\d\) SHARED_FACT$/,
  );
  assert.equal(await context.readMemory(personalScope("other")), null);
  assert.equal(await context.searchMemory("SHARED_FACT", 20, personalScope("other")), null);
  assert.match(
    (await context.searchMemory("LAST"))!.hits.join(),
    /^\[channel:eng\] #\d+ \(\d{4}-\d\d-\d\d\) LAST_FACT$/,
  );
  assert.deepEqual(context.memoryAccess?.read, [personalScope("alice"), "org:test"]);
  assert.deepEqual(
    context.baseRecallScopes,
    [personalScope("alice"), "org:test"],
    "reusable tokens exclude carried sources",
  );
  assert.equal(context.memoryAccess?.write, personalScope("alice"));
  const handle = context.listFiles().find((h) => h.ownerScopeId === "channel:eng")!;
  const result = await context.readFile(handle.handlePath);
  assert.ok(result && "bytes" in result);
  assert.equal(Buffer.from(result.bytes!).toString(), "PLAN_CONTENT");
  assert.equal(await context.readFile("shared/open-channel-other/plan.txt"), null);
  const events = await auditLog.events(tenant);
  assert.ok(events.some((e) => e.resource === "memory" && e.detail?.includes("channel:eng")));
  assert.ok(events.some((e) => e.resource === "1".repeat(32) && e.detail?.includes("channel:eng")));
});

for (const mode of [
  "isolated",
  "source-veto",
  "removed",
  "speaker-switch",
  "no-authority",
  "memory-off",
  "memory-writable",
  "memory-skip",
] as const) {
  test(`context ${mode} excludes source memories consistently`, async () => {
    const { input, config, removeMember } = await fixture();
    if (mode === "isolated") {
      await config.setSharingPosture("org:test", "isolated");
      input.resolution.sharingPosture = "isolated";
    }
    if (mode === "source-veto") await config.setSharingPosture("channel:eng", "isolated");
    if (mode === "removed") removeMember();
    if (mode === "speaker-switch") input.actor = { id: "bob", type: "internal" };
    if (mode === "no-authority") input.personAuthority = false;
    if (mode === "memory-off") input.memoryPolicy.recall = "off";
    if (mode === "memory-writable") input.memoryPolicy.recall = "writable";
    if (mode === "memory-skip") input.useMemory = false;
    const context = await resolveTurnContext(input);
    assert.doesNotMatch(
      renderRecall(await context.recallMemory("LAST_FACT"), context.memoryLabels),
      /SHARED_FACT|LAST_FACT/,
    );
    assert.deepEqual((await context.searchMemory("LAST_FACT"))?.hits ?? [], []);
    assert.equal(await context.readMemory("channel:eng"), null);
    assert.equal(await context.searchMemory("LAST_FACT", 20, "channel:eng"), null);
    if (!mode.startsWith("memory-")) {
      assert.deepEqual(context.listFiles(), []);
      assert.equal(await context.readFile("shared/open-channel-eng/plan.txt"), null);
    }
  });
}

test("fresh turn re-resolves membership after an earlier successful read", async () => {
  const { input, removeMember } = await fixture();
  const first = await resolveTurnContext(input);
  assert.match(renderRecall(await first.recallMemory("LAST_FACT"), first.memoryLabels), /LAST_FACT/);
  removeMember();
  assert.deepEqual((await first.searchMemory("LAST_FACT"))?.hits, []);
  assert.equal(await first.readMemory("channel:eng"), null);
  const next = await resolveTurnContext(input);
  assert.doesNotMatch(renderRecall(await next.recallMemory("LAST_FACT"), next.memoryLabels), /LAST_FACT/);
  assert.equal(await next.readMemory("channel:eng"), null);
  assert.equal(await next.readFile("shared/open-channel-eng/plan.txt"), null);
});

test("automatic room enrichment degrades while explicit notebook operations report a storage failure", async () => {
  const { input } = await fixture();
  input.memory = {
    ...input.memory,
    roomNotes: async () => {
      throw new Error("notes offline");
    },
  };
  const dm = await resolveTurnContext(input);
  assert.match(renderRecall(await dm.recallMemory("LAST"), dm.memoryLabels), /LOCAL_FACT/);
  await assert.rejects(dm.searchMemory("LAST", 10, "channel:eng"), /notes offline/);
  await assert.rejects(dm.readMemory("channel:eng"), /notes offline/);
});

test("Open room turns exclude the owner's personal copy of a room fact", async () => {
  const { input, memory } = await fixture();
  const dm = await resolveTurnContext(input);
  const [fact] = await dm.memory.facts!("channel:eng");
  assert.equal(fact?.text, "SHARED_FACT");
  await memory.capture(input.targetScope, [fact.text], Date.now(), undefined, {
    mode: "explicit",
    sensitivities: ["ordinary"],
  });
  assert.match((await dm.readMemory(input.targetScope))!, /SHARED_FACT/);
  input.isCurrentSharedScopeMember = async () => true;
  for (const targetScope of ["channel:design", "group:design"]) {
    const room = await resolveTurnContext({
      ...input,
      targetScope,
      audienceScopeId: targetScope,
      resolution: { ...input.resolution, writableScopeId: targetScope },
    });
    assert.equal(await room.readMemory(input.targetScope), null);
    assert.deepEqual((await room.searchMemory("SHARED_FACT"))?.hits, []);
  }
});

test("skill discovery uses the same included scopes and audience-filtered explicit grants", async () => {
  const { input, acl, removeMember } = await fixture();
  await acl.grant(
    tenant,
    {
      ownerScopeId: personalScope("owner"),
      ref: "skill:explicit",
      granteeScopeId: personalScope("alice"),
      permission: "read",
      grantedBy: "owner",
    },
    "owner",
  );
  const seen: Array<{ scopes: readonly string[]; grants: unknown }> = [];
  input.skills = {
    visibleFor: async (scopes, grants) => {
      seen.push({ scopes: [...scopes], grants });
      return [];
    },
  } as Pick<NonNullable<typeof input.skills>, "visibleFor"> as NonNullable<typeof input.skills>;
  await (await resolveTurnContext(input)).listSkills();
  assert.deepEqual(seen[0], {
    scopes: [personalScope("alice"), "channel:eng", "org:test"],
    grants: [{ id: "explicit", ownerScopeId: personalScope("owner") }],
  });
  input.audience.push({ id: "bob", type: "internal" });
  input.targetScope = "channel:other";
  removeMember();
  await (await resolveTurnContext(input)).listSkills();
  assert.deepEqual(seen[1], { scopes: [personalScope("alice"), "org:test"], grants: [] });
});

test("ambiguous file aliases fail closed in the shared reader", async () => {
  const { input, acl, files } = await fixture();
  const owner = personalScope("bob");
  for (const id of ["a".repeat(32), "b".repeat(32)]) {
    await files.put({
      id,
      ownerScopeId: owner,
      createdBy: "bob",
      name: "plan.txt",
      path: "plan.txt",
      mimetype: "text/plain",
      data: Buffer.from(id),
      direction: "in",
    });
    await acl.grant(tenant, {
      ownerScopeId: owner,
      ref: id,
      granteeScopeId: personalScope("alice"),
      permission: "read",
      grantedBy: "bob",
    });
  }
  input.resolution.grantedHandles = await acl.handlesFor(tenant, [personalScope("alice")]);
  const ctx = await resolveTurnContext(input);
  const result = await ctx.readFile("shared/plan.txt");
  assert.ok(result && "error" in result && result.errorCode === "shared_handle_ambiguous");
  assert.match(result.error, /ambiguous shared handle.*a{32}.*b{32}/);
  await acl.revoke(tenant, owner, "a".repeat(32), personalScope("alice"), "bob");
  const resolved = await ctx.readFile("shared/plan.txt");
  assert.ok(resolved && "bytes" in resolved && Buffer.from(resolved.bytes!).toString() === "b".repeat(32));
});

test("skill discovery refreshes carried membership and explicit grants in the same turn", async () => {
  const { input, acl, removeMember } = await fixture();
  const seen: Array<{ scopes: readonly string[]; grants: unknown }> = [];
  input.skills = {
    visibleFor: async (scopes, grants) => {
      seen.push({ scopes: [...scopes], grants });
      return [];
    },
  } as Pick<NonNullable<typeof input.skills>, "visibleFor"> as NonNullable<typeof input.skills>;
  const context = await resolveTurnContext(input);
  assert.deepEqual((await context.listSkills()).sharingSources, ["channel:eng"]);
  await acl.grant(
    tenant,
    {
      ownerScopeId: personalScope("owner"),
      ref: "skill:new",
      granteeScopeId: personalScope("alice"),
      permission: "read",
      grantedBy: "owner",
    },
    "owner",
  );
  await context.listSkills();
  assert.deepEqual(seen[1]!.grants, [{ id: "new", ownerScopeId: personalScope("owner") }]);
  await acl.revoke(tenant, personalScope("owner"), "skill:new", personalScope("alice"), "owner");
  removeMember();
  assert.deepEqual((await context.listSkills()).sharingSources, []);
  assert.deepEqual(seen[2], { scopes: [personalScope("alice"), "org:test"], grants: [] });
});

test("source selection precedes name shadowing and preserves skill-level grants", async () => {
  const { input, acl } = await fixture();
  await acl.grant(
    tenant,
    {
      ownerScopeId: personalScope("owner"),
      ref: "skill:one",
      granteeScopeId: personalScope("alice"),
      permission: "read",
      grantedBy: "owner",
    },
    "owner",
  );
  const seen: Array<{ scopes: readonly string[]; grants: unknown }> = [];
  input.skills = {
    visibleFor: async (scopes, grants) => {
      seen.push({ scopes: [...scopes], grants });
      return [];
    },
  } as Pick<NonNullable<typeof input.skills>, "visibleFor"> as NonNullable<typeof input.skills>;
  const context = await resolveTurnContext(input);
  await context.listSkills(["org:test"]);
  assert.deepEqual(seen[0], { scopes: ["org:test"], grants: [] });
  await context.listSkills([personalScope("owner")]);
  assert.deepEqual(seen[1], { scopes: [], grants: [{ id: "one", ownerScopeId: personalScope("owner") }] });
  await context.listSkills([personalScope("stranger")]);
  assert.deepEqual(seen[2], { scopes: [], grants: [] });
});

test("semantic recall reuses the turn's memory snapshot instead of reloading notebooks", async () => {
  const { input, memory } = await fixture();
  await memory.capture("org:test", ["ORG_FACT"], Date.now());
  const loads: string[] = [];
  const counted = {
    ...memory,
    facts: async (scope: string) => {
      loads.push(scope);
      return memory.facts!(scope);
    },
  };
  const embedder = { id: "test", embed: async (texts: string[]) => texts.map(() => [1, 0]) };
  input.memory = createSemanticMemoryService(
    counted,
    async () => embedder,
    scoredMemoryIndex(memory, (text) => (text === "ORG_FACT" ? 1 : 0)),
  );
  const context = await resolveTurnContext(input);
  const snapshot = await context.memorySnapshot();
  assert.deepEqual(loads.sort(), ["org:test", personalScope("alice")]);
  loads.length = 0;
  const recalled = await context.recallMemory("anything", Promise.resolve(snapshot.loaded));
  assert.deepEqual(
    recalled.map((fact) => fact.text),
    ["- (" + new Date().toISOString().slice(0, 10) + ") ORG_FACT"],
  );
  assert.deepEqual(loads, []);
});

test("mid-turn revocation blocks all 3 sources with isError=true, preserves #4480 consultation, and batches liveFiles", async () => {
  const { input, acl, files, personas, config, auditLog, removeMember } = await fixture();
  const alice = personalScope("alice");
  const owner = personalScope("owner");
  const put = (id: string, ownerScopeId: ScopeId, name: string, body: string) =>
    files
      .put({
        id,
        ownerScopeId,
        createdBy: "owner",
        name,
        path: name,
        mimetype: "text/plain",
        data: Buffer.from(body),
        direction: "in",
      })
      .then((r) => r.artifact);
  const openTool = (ctx: Awaited<ReturnType<typeof resolveTurnContext>>, scope: ScopeId) => {
    const tc = createToolContext({
      tenant,
      sandbox: {} as Sandbox,
      provision: async () => {
        throw new Error("no sandbox");
      },
      writableScopeId: scope,
      readOnlyScopeIds: ["org:test"],
      commandPolicy: () => ({ mode: "denylist", rules: [] }),
      authorizeCommand: () => false,
      grantedHandles: ctx.listFiles(),
      context: ctx,
      deploy: {} as never,
      acl,
      files,
      createdBy: "alice",
    });
    const { emitted, ref } = recordingRef(scope);
    ref.current = tc;
    const tool = createAgentTools(ref).find((t) => t.name === "files")!;
    return async (path: string) => {
      const before = emitted.length;
      const res = await call(tool, { action: "read", path });
      return { text: textOut(res), item: emitted.slice(before).find((e) => e.kind === "ToolResult")! };
    };
  };

  const aclFile = await put("a".repeat(32), owner, "secret.txt", "ACL_SECRET");
  const dup = await put("2".repeat(32), owner, "secret.txt", "DUP_SECRET");
  for (const ref of [aclFile.id, dup.id])
    await acl.grant(tenant, {
      ownerScopeId: owner,
      ref,
      granteeScopeId: alice,
      permission: "read",
      grantedBy: "owner",
    });
  const bot = await personas.create("owner", { name: "Vault", access: [{ scopeId: alice, role: "read" }] });
  assert.equal(bot.status, "ok");
  const botScope = scopeId("persona", bot.value.id);
  const botFile = await put("c".repeat(32), botScope, "bot.txt", "BOT_SECRET");

  input.personas = personas;
  input.resolution.personaScopeId = botScope;
  input.resolution.grantedHandles = await acl.handlesForAudience(
    tenant,
    [input.actor],
    alice,
    "org:test",
    entitledScopes(false),
  );
  const ctx = await resolveTurnContext(input);
  const openPath = ctx.listFiles().find((h) => h.ownerScopeId === "channel:eng")!.handlePath;
  const botPath = ctx.listFiles().find((h) => h.fileId === botFile.id)!.handlePath;
  const read = openTool(ctx, alice);

  const ambig = await read("shared/secret.txt");
  assert.equal(ambig.item.isError, true);
  assert.equal(ambig.item.body.found, false);
  assert.equal(ambig.item.body.errorCode, "shared_handle_ambiguous");
  await acl.revoke(tenant, owner, dup.id, alice, "owner");
  assert.equal((await read("shared/secret.txt")).text, "ACL_SECRET");
  assert.equal((await read(openPath)).text, "PLAN_CONTENT");
  assert.equal((await read(botPath)).text, "BOT_SECRET");

  const { mayReadArtifact } = createArtifactAccess({
    tenant,
    deps: { acl, files } as never,
    conversation: { kind: "dm", threadRef: "dm:alice:1", audience: [input.actor] },
    scopeId: alice,
    resolution: { orgScopeId: "org:test" } as never,
    provision: async () => {
      throw new Error("unused");
    },
    provisionResource: async () => {
      throw new Error("unused");
    },
    ownScopeBotWork: false,
  });
  assert.equal(await mayReadArtifact(aclFile, false), true);
  await acl.revoke(tenant, owner, aclFile.id, alice, "owner");
  assert.equal(await mayReadArtifact(aclFile, false), false);
  removeMember();
  await personas.setAccess("owner", bot.value.id, [{ scopeId: owner, role: "owner" }]);

  assert.equal((await read("shared/")).text, "[no files are shared with you]");
  for (const p of ["shared/secret.txt", openPath, botPath]) {
    const r = await read(p);
    assert.equal(r.item.isError, true, p);
    assert.equal(r.item.body.found, false, p);
    assert.equal(r.item.body.errorCode, "shared_file_revoked", p);
  }
  const revokedIds = (await auditLog.events(tenant))
    .filter((e) => e.action === "sharing.file_read_revoked" && e.status === "refused")
    .map((e) => e.resource);
  for (const id of [aclFile.id, "1".repeat(32), botFile.id]) assert.ok(revokedIds.includes(id), id);

  const ownFile = await put("d".repeat(32), alice, "mine.txt", "MINE");
  const roomCtx = await resolveTurnContext({
    ...input,
    targetScope: "channel:eng",
    audienceScopeId: "channel:eng",
    isCurrentSharedScopeMember: async () => true,
    resolution: { ...input.resolution, writableScopeId: "channel:eng", personaScopeId: undefined, grantedHandles: [] },
  });
  const roomPath = roomCtx.listFiles().find((h) => h.fileId === ownFile.id)!.handlePath;
  assert.equal((await openTool(roomCtx, "channel:eng")(roomPath)).text, "MINE");
  await config.setSharingPosture("channel:eng", "isolated");
  assert.equal((await openTool(roomCtx, "channel:eng")(roomPath)).item.body.errorCode, "shared_file_revoked");
  await config.clearSharingPosture("channel:eng");

  const relay = await personas.create("owner", { name: "Relay", access: [{ scopeId: alice, role: "read" }] });
  assert.equal(relay.status, "ok");
  const target = await personas.create("owner", {
    name: "Ledger",
    access: [{ scopeId: scopeId("persona", relay.value.id), role: "read" }],
  });
  assert.equal(target.status, "ok");
  const targetScope = scopeId("persona", target.value.id);
  const ledgerFile = await put("e".repeat(32), targetScope, "ledger.txt", "LEDGER_SECRET");
  const consultCtx = await resolveTurnContext({
    ...input,
    personaConsultation: async () => ({ tenant, via: [relay.value.id], scopes: [alice] }),
    resolution: { ...input.resolution, sharingPosture: "isolated", personaScopeId: targetScope, grantedHandles: [] },
  });
  const ledgerPath = consultCtx.listFiles().find((h) => h.fileId === ledgerFile.id)!.handlePath;
  const consultRead = openTool(consultCtx, alice);
  assert.equal((await consultRead(ledgerPath)).text, "LEDGER_SECRET");
  await personas.setAccess("owner", target.value.id, [{ scopeId: owner, role: "owner" }]);
  assert.equal((await consultRead(ledgerPath)).item.body.errorCode, "shared_file_revoked");

  const measure = async (n: number) => {
    let aclQ = 0,
      postureQ = 0,
      memberQ = 0;
    const chs: ScopeId[] = [];
    for (let i = 0; i < n; i++) {
      const ch = scopeId("channel", `q${n}_${i}`);
      chs.push(ch);
      const af = await put(`a${n}${i}`.padEnd(32, "0"), owner, `f${n}_${i}.txt`, "x");
      await acl.grant(tenant, {
        ownerScopeId: owner,
        ref: af.id,
        granteeScopeId: alice,
        permission: "read",
        grantedBy: "owner",
      });
      await put(`b${n}${i}`.padEnd(32, "0"), ch, `o${n}_${i}.txt`, "y");
    }
    const granted = await acl.handlesForAudience(tenant, [input.actor], alice, "org:test", entitledScopes(false));
    const batchCtx = await resolveTurnContext({
      ...input,
      acl: { sharedOfKindForAudience: acl.sharedOfKindForAudience, find: (t, q) => (aclQ++, acl.find(t, q)) },
      sessions: { listByParticipant: async () => chs.map((c) => ({ scopeId: c, createdAt: 1 })) as Session[] },
      isCurrentSharedScopeMember: async () => true,
      currentSharedScopes: async (_id, scopes) => (memberQ++, [...scopes]),
      config: {
        ...config,
        resolveSharingPosturesDurable: (p, ids) => (postureQ++, config.resolveSharingPosturesDurable(p, ids)),
      },
      resolution: { ...input.resolution, personaScopeId: undefined, grantedHandles: granted },
    });
    aclQ = postureQ = memberQ = 0;
    assert.equal((await batchCtx.liveFiles()).length, granted.length + n);
    return { aclQ, postureQ, memberQ };
  };
  assert.deepEqual(await measure(1), { aclQ: 1, postureQ: 1, memberQ: 1 });
  assert.deepEqual(await measure(4), { aclQ: 1, postureQ: 1, memberQ: 1 });
});
