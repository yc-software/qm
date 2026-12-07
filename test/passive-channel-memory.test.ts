import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import type { ModelUtilities } from "../src/agent/agent.ts";
import { startMemoryCapture } from "../src/core/orchestrator/settle.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPassiveChannelCapture } from "../src/memory/passive-channel-capture.ts";
import { DEFAULT_MEMORY_POLICY } from "../src/memory/policy.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { createRegistryMemoryService } from "../src/memory/registry-memory.ts";
import { withMemoryTidy } from "../src/memory/tidy.ts";
import { createPerTurnStrategy, MEMORY_EXTRACTION_PROMPT } from "../src/memory/strategies/per-turn.ts";
import { createNoopLeaderLease } from "../src/persistence/leader-lease.ts";
import { createPostgresSurfaceCache, type IngestEvent } from "../src/surface-cache/surface-cache.ts";
import { GENERIC_CHAT, chatContainer } from "../src/surfaces/generic-chat/protocol.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { appUrl, ownerUrl, testTenant } from "./support/test-tenant.ts";

function recordingAgent(
  handler: (system: string, prompt: string) => Promise<string | undefined> | string | undefined,
): { agent: ModelUtilities; calls: Array<{ system: string; prompt: string }> } {
  const calls: Array<{ system: string; prompt: string }> = [];
  return {
    calls,
    agent: {
      oneShot: async (system, prompt) => {
        calls.push({ system, prompt });
        return handler(system, prompt);
      },
    },
  };
}

function msg(container: string, ts: string, text: string, extra: Partial<IngestEvent> = {}): IngestEvent {
  return { container, ts, subtype: "", authorId: "U01MAYA01", text, kind: "channel", createdAt: 10, ...extra };
}

test("startMemoryCapture uses shared-room prompt and captures unmirrored human overheard messages into room scope", async () => {
  const url = testDatabaseUrl();
  const memory = createPostgresMemoryService(url);
  const { agent, calls } = recordingAgent((_system, prompt) =>
    JSON.stringify(
      prompt.includes("deploy freeze starts Thursday")
        ? [{ text: "Deploy freeze starts Thursday at 4pm PT", sensitivity: "ordinary" }]
        : [],
    ),
  );
  const strategy = createPerTurnStrategy({ agent, memory, captureQuietMs: 0 });
  const room = scopeId("channel", "C_OVERHEARD");
  const pending = new Map<ReturnType<typeof scopeId>, Promise<void>>();
  const actor = { id: "maya@example.com", type: "internal" as const, displayName: "Maya" };

  startMemoryCapture({
    tenant: testTenant,
    deps: { errors: { record() {} } } as unknown as Parameters<typeof startMemoryCapture>[0]["deps"],
    input: {
      surface: "api",
      origin: { kind: "human" },
      actor,
      conversation: { kind: "channel", channelRef: "C_OVERHEARD", threadRef: "C_OVERHEARD:1.0" },
      text: "Any updates?",
    } as Parameters<typeof startMemoryCapture>[0]["input"],
    actor,
    session: { id: "sess-overheard" } as Parameters<typeof startMemoryCapture>[0]["session"],
    scopeId: room,
    memoryScopeId: room,
    audienceScopeId: room,
    memoryPolicy: DEFAULT_MEMORY_POLICY,
    pendingCaptures: pending,
    onTurnEnd: strategy.onTurnEnd,
    pausing: false,
    cancelStopped: false,
    personConversationTurn: true,
    useMemory: true,
    turnInput: "Any updates?",
    reply: "All clear.",
    overheard: [
      { overheard: true, ts: "100.2", sourceRole: "bot", name: "DeployBot", text: "Bot build noise" },
      {
        overheard: true,
        ts: "100.3",
        name: "Sam",
        text: "<@U01MAYA01> deploy freeze starts Thursday at 4pm PT",
        mentions: { U01MAYA01: "Maya" },
      },
    ],
    spine: { turnUserEntrySeq: 1 } as Parameters<typeof startMemoryCapture>[0]["spine"],
  });

  await Promise.all(pending.values());

  assert.equal(calls.length, 1);
  assert.notEqual(calls[0]!.system, MEMORY_EXTRACTION_PROMPT);
  assert.match(calls[0]!.prompt, /Sam: @Maya deploy freeze starts Thursday at 4pm PT/);
  assert.doesNotMatch(calls[0]!.prompt, /Bot build noise/);
  assert.match(await memory.read(room), /Deploy freeze starts Thursday at 4pm PT/);
  assert.equal(await memory.read(personalScope("maya@example.com")), "");
});

test("passive capture extracts verified Slack channels, Slack groups, and Generic Chat groups strictly into each room", async () => {
  const url = testDatabaseUrl();
  const surfaceCache = createPostgresSurfaceCache(url);
  const directory = createPostgresDirectoryStore(url);
  const memory = createPostgresMemoryService(url);

  assert.equal(
    await directory.replace(
      [
        { principalId: "maya@example.com", displayName: "Maya Chen", type: "internal", slackId: "U01MAYA01" },
        { principalId: "sam@example.com", displayName: "Sam Patel", type: "internal", slackId: "U02SAM002" },
      ],
      1000,
    ),
    true,
  );
  assert.equal(
    await directory.replaceChannels(
      [{ channelId: "C_ENG", name: "eng", isPrivate: false }],
      [
        { channelId: "C_ENG", principalId: "maya@example.com" },
        { channelId: "C_ENG", principalId: "sam@example.com" },
      ],
      1000,
      ["C_ENG"],
    ),
    true,
  );
  assert.equal(
    await directory.replaceGroups(
      [
        { groupId: "G_OPS", principalId: "maya@example.com" },
        { groupId: "G_OPS", principalId: "sam@example.com" },
      ],
      1000,
      ["G_OPS"],
    ),
    true,
  );

  const gcGroup = chatContainer({ account: "acc1", kind: "group", chat: "team-ops" });
  await surfaceCache.ingest([
    msg("C_ENG", "1700000001.000100", "Heads up <@U02SAM002>, staging deploys move to Friday 2pm PT", {
      authorId: "U01MAYA01",
      authorName: "Maya Chen",
    }),
    msg("C_ENG", "1700000002.000100", "Uploaded Q4 runbook owned by Maya", {
      authorId: "U02SAM002",
      authorName: "Sam Patel",
      subtype: "file_share",
    }),
    msg("G_OPS", "1700000003.000100", "Pager rotation swaps to Omar next Monday", {
      authorId: "U01MAYA01",
      authorName: "Maya Chen",
      kind: "group",
    }),
    msg(gcGroup, "1700000004.000100", "Customer beta cutoff is December 18", {
      surface: GENERIC_CHAT,
      authorId: "maya@example.com",
      authorName: "Maya Chen",
      kind: "group",
    }),
  ]);

  const { agent, calls } = recordingAgent((_system, prompt) => {
    if (prompt.includes("staging deploys")) {
      return JSON.stringify([{ text: "Staging deploys moved to Friday 2pm PT", sensitivity: "ordinary" }]);
    }
    if (prompt.includes("Pager rotation")) {
      return JSON.stringify([{ text: "Pager rotation swaps to Omar next Monday", sensitivity: "ordinary" }]);
    }
    if (prompt.includes("Customer beta cutoff")) {
      return JSON.stringify([{ text: "Customer beta cutoff is December 18", sensitivity: "ordinary" }]);
    }
    return "[]";
  });

  const capture = createPassiveChannelCapture({
    agent,
    memory,
    surfaceCache,
    directory,
    leaderLease: createNoopLeaderLease(),
    quietMs: 0,
  });

  await capture.tick();
  assert.equal(calls.length, 3);
  const engCall = calls.find((call) => call.prompt.includes("staging deploys"));
  assert.ok(engCall);
  assert.match(engCall.prompt, /Maya Chen: Heads up @Sam Patel, staging deploys move to Friday 2pm PT/);
  assert.match(engCall.prompt, /Sam Patel: Uploaded Q4 runbook owned by Maya/);
  assert.match(await memory.read(scopeId("channel", "C_ENG")), /Staging deploys moved to Friday 2pm PT/);
  assert.match(await memory.read(scopeId("group", "G_OPS")), /Pager rotation swaps to Omar next Monday/);
  assert.match(await memory.read(scopeId("group", gcGroup)), /Customer beta cutoff is December 18/);
  assert.equal(await memory.read(personalScope("maya@example.com")), "");
  assert.equal(await memory.read(personalScope("sam@example.com")), "");
  assert.ok((await surfaceCache.readMessages("C_ENG")).every((m) => m.memoryClaimed === true));

  await capture.tick();
  assert.equal(calls.length, 3);
});

test("passive capture excludes bots, DMs, external/unverified rooms, disabled-period ingests, and defers unsynced rooms", async () => {
  const url = testDatabaseUrl();
  const surfaceCache = createPostgresSurfaceCache(url);
  const disabledCache = createPostgresSurfaceCache(url, { claimMemoryOnIngest: true });
  const directory = createPostgresDirectoryStore(url);
  const memory = createPostgresMemoryService(url);

  assert.equal(
    await directory.replace(
      [
        { principalId: "maya@example.com", displayName: "Maya", type: "internal", slackId: "U01MAYA01" },
        {
          principalId: "bot@example.com",
          displayName: "HelperBot",
          type: "internal",
          slackId: "U04BOT004",
          isBot: true,
        },
      ],
      2000,
    ),
    true,
  );
  assert.equal(
    await directory.replaceChannels(
      [
        { channelId: "C_INT", name: "int", isPrivate: false },
        { channelId: "C_EXT", name: "ext", isPrivate: false, isExternal: true },
        { channelId: "C_UNVER", name: "unver", isPrivate: true },
      ],
      [{ channelId: "C_INT", principalId: "maya@example.com" }],
      2000,
      ["C_INT"],
    ),
    true,
  );

  await disabledCache.ingest([msg("C_INT", "0.1", "Ingested while capture disabled")]);
  await disabledCache.ingest([msg("C_INT", "0.1", "Edited while capture disabled", { editedAt: 50 })]);
  assert.equal((await surfaceCache.readMessages("C_INT"))[0]!.memoryClaimed, true);

  const gcDm = chatContainer({ account: "acc1", kind: "dm", chat: "dm1" });
  await surfaceCache.ingest([
    msg("C_INT", "1.1", "Bot msg", { bot: true }),
    msg("C_INT", "1.2", "Self msg", { self: true }),
    msg("C_INT", "1.3", "Mention", { mentionsSelf: true }),
    msg("C_INT", "1.4", "Backfill", { handled: true }),
    msg("C_INT", "1.5", "Deleted", { deleted: true }),
    msg("C_INT", "1.6", "joined", { subtype: "channel_join" }),
    msg("C_INT", "1.7", "Guest msg", { authorId: "U03GUEST3" }),
    msg("C_INT", "1.8", "Dir bot msg", { authorId: "U04BOT004" }),
    msg("C_INT", "1.9", "   "),
    msg("C_INT", "1.10", "Handled later"),
    msg("C_EXT", "2.1", "External secret"),
    msg("C_UNVER", "3.1", "Unverified room"),
    msg("D_DM", "4.1", "Slack DM", { kind: "dm" }),
    msg(gcDm, "5.1", "GC DM", { surface: GENERIC_CHAT, authorId: "maya@example.com", kind: "dm" }),
    msg("C_NEW", "6.1", "Budget locked at 50k"),
  ]);
  await surfaceCache.markHandled("C_INT", "1.10");

  const { agent, calls } = recordingAgent(() =>
    JSON.stringify([{ text: "Budget locked at 50k", sensitivity: "ordinary" }]),
  );
  const capture = createPassiveChannelCapture({
    agent,
    memory,
    surfaceCache,
    directory,
    leaderLease: createNoopLeaderLease(),
    quietMs: 0,
  });

  await capture.tick();
  assert.equal(calls.length, 0);
  assert.equal((await surfaceCache.readMessages("C_EXT"))[0]!.memoryClaimed, true);
  assert.equal((await surfaceCache.readMessages("D_DM"))[0]!.memoryClaimed, true);
  assert.equal((await surfaceCache.readMessages("C_NEW"))[0]!.memoryClaimed, undefined);

  assert.equal(
    await directory.replaceChannels(
      [{ channelId: "C_NEW", name: "new", isPrivate: false }],
      [{ channelId: "C_NEW", principalId: "maya@example.com" }],
      3000,
      ["C_NEW"],
      undefined,
      true,
    ),
    true,
  );
  await capture.tick();
  assert.equal(calls.length, 1);
  assert.match(await memory.read(scopeId("channel", "C_NEW")), /Budget locked at 50k/);

  const explicitOnly = createRoutedMemoryService({
    providers: { default: memory },
    routes: [{ provider: "default", scopes: ["channel"], capture: "explicit" }],
  });
  await surfaceCache.ingest([msg("C_INT", "7.1", "Explicit-only room note")]);
  await createPassiveChannelCapture({
    agent,
    memory: explicitOnly,
    surfaceCache,
    directory,
    leaderLease: createNoopLeaderLease(),
    quietMs: 0,
  }).tick();
  assert.equal(calls.length, 1);
  assert.equal(await memory.read(scopeId("channel", "C_INT")), "");
  assert.equal((await surfaceCache.readMessages("C_INT")).find((m) => m.ts === "7.1")?.memoryClaimed, true);
});

test("uniform quiet window, malformed retry, mid-flight edit guard, atomic TX rollback, and post-claim edit work durably", async () => {
  const url = testDatabaseUrl();
  const surfaceCache = createPostgresSurfaceCache(url);
  const directory = createPostgresDirectoryStore(url);
  const memory = createPostgresMemoryService(url);

  assert.equal(
    await directory.replace(
      [{ principalId: "maya@example.com", displayName: "Maya", type: "internal", slackId: "U01MAYA01" }],
      4000,
    ),
    true,
  );
  assert.equal(
    await directory.replaceChannels(
      [
        { channelId: "C_CAS", name: "cas", isPrivate: false },
        { channelId: "C_QUIET50", name: "quiet50", isPrivate: false },
      ],
      [
        { channelId: "C_CAS", principalId: "maya@example.com" },
        { channelId: "C_QUIET50", principalId: "maya@example.com" },
      ],
      4000,
      ["C_CAS", "C_QUIET50"],
    ),
    true,
  );
  await surfaceCache.ingest([
    msg("C_CAS", "200.1", "Launch on Tuesday", { authorName: "Maya", createdAt: 10_000 }),
    ...Array.from({ length: 50 }, (_, i) =>
      msg("C_QUIET50", `300.${String(i).padStart(2, "0")}`, `Note ${i}`, { authorName: "Maya", createdAt: 10_000 }),
    ),
    msg("C_QUIET50", "300.50", "Fresh 51st message", { authorName: "Maya", createdAt: 18_000 }),
  ]);

  let now = 12_000;
  let mode: "malformed" | "fail" | "edit-midflight" | "normal" = "malformed";
  const errors: unknown[] = [];
  const { agent, calls } = recordingAgent(async (_system, prompt) => {
    if (prompt.includes("Note 0") || prompt.includes("Fresh 51st message")) return "[]";
    if (mode === "malformed") return "not valid json";
    if (mode === "fail") throw new Error("provider 503");
    if (mode === "edit-midflight") {
      await surfaceCache.ingest([
        msg("C_CAS", "200.1", "Launch moved to Wednesday", { authorName: "Maya", editedAt: 30_000, createdAt: 10_000 }),
      ]);
      return JSON.stringify([{ text: "Launch on Tuesday", sensitivity: "ordinary" }]);
    }
    return JSON.stringify([
      {
        text: prompt.includes("Thursday") ? "Launch moved to Thursday" : "Launch moved to Wednesday",
        sensitivity: "ordinary",
      },
    ]);
  });

  const fetchedRooms: string[][] = [];
  const trackedCache = {
    ...surfaceCache,
    readPendingPassiveMemoryMessages(
      tenant: Parameters<typeof surfaceCache.readPendingPassiveMemoryMessages>[0],
      rooms: Parameters<typeof surfaceCache.readPendingPassiveMemoryMessages>[1],
    ) {
      fetchedRooms.push(rooms.map((r) => r.container));
      return surfaceCache.readPendingPassiveMemoryMessages(tenant, rooms);
    },
  };

  const capture = createPassiveChannelCapture({
    agent,
    memory,
    surfaceCache: trackedCache,
    directory,
    leaderLease: createNoopLeaderLease(),
    quietMs: 5_000,
    now: () => now,
    onError: (e) => errors.push(e),
  });

  await capture.tick();
  assert.equal(calls.length, 0);
  assert.deepEqual(fetchedRooms, []);

  now = 20_000;
  await capture.tick();
  assert.equal(calls.length, 1);
  assert.equal(errors.length, 1);
  assert.equal((await surfaceCache.readMessages("C_CAS"))[0]!.memoryClaimed, undefined);
  assert.equal((await surfaceCache.readMessages("C_QUIET50"))[0]!.memoryClaimed, undefined);

  mode = "fail";
  await capture.tick();
  assert.equal(calls.length, 2);
  assert.equal(errors.length, 2);
  assert.equal((await surfaceCache.readMessages("C_CAS"))[0]!.memoryClaimed, undefined);

  mode = "edit-midflight";
  await capture.tick();
  assert.equal(calls.length, 3);
  assert.equal(await memory.read(scopeId("channel", "C_CAS")), "");
  assert.equal((await surfaceCache.readMessages("C_CAS"))[0]!.memoryClaimed, undefined);

  const admin = new pg.Client({ connectionString: ownerUrl(url).toString() });
  await admin.connect();
  try {
    await admin.query(`
      CREATE OR REPLACE FUNCTION fail_memory_facts_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated memory_facts insert failure'; END $$;
      CREATE TRIGGER test_fail_insert BEFORE INSERT ON memory_facts FOR EACH ROW EXECUTE FUNCTION fail_memory_facts_insert();
    `);
    mode = "normal";
    now = 40_000;
    await capture.tick();
    assert.equal(calls.length, 5);
    assert.equal(errors.length, 3);
    assert.equal((await surfaceCache.readMessages("C_CAS"))[0]!.memoryClaimed, undefined);
    assert.equal(await memory.read(scopeId("channel", "C_CAS")), "");
    assert.equal((await surfaceCache.readMessages("C_QUIET50"))[0]!.memoryClaimed, true);
  } finally {
    await admin.query(
      "DROP TRIGGER IF EXISTS test_fail_insert ON memory_facts; DROP FUNCTION IF EXISTS fail_memory_facts_insert();",
    );
    await admin.end();
  }

  await capture.tick();
  assert.equal(calls.length, 7);
  assert.equal((await surfaceCache.readMessages("C_CAS"))[0]!.memoryClaimed, true);
  assert.match(await memory.read(scopeId("channel", "C_CAS")), /Launch moved to Wednesday/);
  assert.doesNotMatch(await memory.read(scopeId("channel", "C_CAS")), /Tuesday/);

  await surfaceCache.ingest([
    msg("C_CAS", "200.1", "Launch moved to Thursday", { authorName: "Maya", editedAt: 50_000, createdAt: 10_000 }),
  ]);
  assert.equal((await surfaceCache.readMessages("C_CAS"))[0]!.memoryClaimed, undefined);
  now = 60_000;
  await capture.tick();
  assert.equal(calls.length, 8);
  assert.match(await memory.read(scopeId("channel", "C_CAS")), /Launch moved to Thursday/);
});

test("passive capture pages past >100 deferred rooms, advances past failing rooms, and round-robins across tenants", async () => {
  const url = testDatabaseUrl();
  const tenantB = "22222222-2222-4222-8222-222222222222";
  const admin = new pg.Client({ connectionString: ownerUrl(url).toString() });
  await admin.connect();
  try {
    await admin.query("INSERT INTO tenants(id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [tenantB]);
  } finally {
    await admin.end();
  }

  const scopedUrl = appUrl(url);
  const surfaceCache = createPostgresSurfaceCache(scopedUrl);
  const directory = createPostgresDirectoryStore(scopedUrl);
  const memory = createPostgresMemoryService(scopedUrl);

  await withTenant(testTenant.id, async () => {
    const deferred = Array.from({ length: 105 }, (_, i) =>
      msg(`C_DEFER_${String(i).padStart(3, "0")}`, `10.${String(i).padStart(3, "0")}`, "Unsynced room", {
        authorId: "U05ALICE5",
        authorName: "Alice",
        createdAt: 10,
      }),
    );
    await surfaceCache.ingest(deferred);
  });

  for (const [tid, principal, slackId, author, text, syncedAt] of [
    [testTenant.id, "a@example.com", "U05ALICE5", "Alice", "Alpha codename is Orion", 5000],
    [tenantB, "b@example.com", "U06BOB006", "Bob", "Beta codename is Polaris", 1000],
  ] as const) {
    await withTenant(tid, async () => {
      assert.equal(
        await directory.replace([{ principalId: principal, displayName: author, type: "internal", slackId }], syncedAt),
        true,
      );
      assert.equal(
        await directory.replaceChannels(
          [
            { channelId: "C_BAD", name: "bad", isPrivate: false },
            { channelId: "C_SHARED", name: "shared", isPrivate: false },
          ],
          [
            { channelId: "C_BAD", principalId: principal },
            { channelId: "C_SHARED", principalId: principal },
          ],
          syncedAt,
          ["C_BAD", "C_SHARED"],
        ),
        true,
      );
      await surfaceCache.ingest([
        msg("C_BAD", "200.1", "Poison batch", { authorId: slackId, authorName: author, createdAt: 100 }),
        msg("C_SHARED", "300.1", text, { authorId: slackId, authorName: author, createdAt: 100 }),
      ]);
    });
  }

  const errors: unknown[] = [];
  const { agent } = recordingAgent((_system, prompt) => {
    if (prompt.includes("Poison batch")) return "malformed";
    if (prompt.includes("Orion")) return JSON.stringify([{ text: "Alpha codename is Orion", sensitivity: "ordinary" }]);
    if (prompt.includes("Polaris"))
      return JSON.stringify([{ text: "Beta codename is Polaris", sensitivity: "ordinary" }]);
    return "[]";
  });

  let registryReads = 0;
  const tidiedScopes: string[] = [];
  const wrappedMemory = withMemoryTidy(
    createRegistryMemoryService({
      defaultMemory: memory,
      registry: {
        current: async () => {
          registryReads++;
          return { version: "1", record: { schema: 1, brains: [] } };
        },
        resolve: async () => ({ config: { providers: [], routes: [] }, disabled: [] }),
      },
    }),
    async (scope) => {
      tidiedScopes.push(scope);
    },
  );
  const pagedFetched: string[] = [];
  await createPassiveChannelCapture({
    agent,
    memory: wrappedMemory,
    surfaceCache: {
      ...surfaceCache,
      readPendingPassiveMemoryMessages(
        tenant: Parameters<typeof surfaceCache.readPendingPassiveMemoryMessages>[0],
        rooms: Parameters<typeof surfaceCache.readPendingPassiveMemoryMessages>[1],
      ) {
        pagedFetched.push(...rooms.map((r) => r.container));
        return surfaceCache.readPendingPassiveMemoryMessages(tenant, rooms);
      },
    },
    directory,
    leaderLease: createNoopLeaderLease(),
    quietMs: 0,
    onError: (e) => errors.push(e),
  }).tick();
  assert.equal(
    pagedFetched.some((c) => c.startsWith("C_DEFER_")),
    false,
  );

  assert.equal(errors.length, 2);
  assert.equal(registryReads, 3);
  assert.deepEqual(tidiedScopes, [scopeId("channel", "C_SHARED"), scopeId("channel", "C_SHARED")]);
  const memA = await withTenant(testTenant.id, () => memory.read(scopeId("channel", "C_SHARED")));
  const memB = await withTenant(tenantB, () => memory.read(scopeId("channel", "C_SHARED")));
  assert.match(memA, /Alpha codename is Orion/);
  assert.doesNotMatch(memA, /Polaris/);
  assert.match(memB, /Beta codename is Polaris/);
  assert.doesNotMatch(memB, /Orion/);
});
