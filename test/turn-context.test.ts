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
import { personalScope } from "../src/types.ts";

async function fixture() {
  const memory = createPostgresMemoryService(testDatabaseUrl());
  const config = testConfigStore("test", { defaultSharingPosture: "open" });
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  let member = true;
  const resolution = {
    writableScopeId: personalScope("alice"),
    readOnlyScopeIds: ["org:test"],
    orgScopeId: "org:test",
    sharingPosture: "open",
    grantedHandles: [],
  } as unknown as Resolution;
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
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
  const { input } = await fixture();
  input.resolution.grantedHandles = [
    { handlePath: "shared/plan.txt", ownerScopeId: personalScope("alice"), fileId: "1".repeat(32), permission: "read" },
    { handlePath: "shared/plan.txt", ownerScopeId: personalScope("alice"), fileId: "2".repeat(32), permission: "read" },
  ];
  const result = await (await resolveTurnContext(input)).readFile("shared/plan.txt");
  assert.ok(result && "error" in result);
  assert.match(result.error, /ambiguous shared handle/);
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
