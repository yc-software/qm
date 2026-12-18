import { channelPair, groupPair, privateRoom, testMember } from "./support/directory-fixtures.ts";
import { testTenant } from "./support/test-tenant.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";
import { withTenant } from "../src/tenants/context.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres directory-store tests";

if (URL)
  describeTwoTenants("directory snapshots", (db) => {
    test("independent sync clocks and overlapping rooms when the writer can see both tenants", async () => {
      const writer = createPostgresDirectoryStore(db.ownerDatabaseUrl);
      const reader = createPostgresDirectoryStore(db.appDatabaseUrl);
      for (const [id, name] of db.pairs())
        await withTenant(id, async (tenant) => {
          const at = name === "a" ? 200 : 100;
          assert.ok(await writer.replace(tenant, [testMember(name)], at));
          assert.ok(await writer.replaceChannels(tenant, [privateRoom("C", "room")], [channelPair("C", name)], at));
          assert.ok(await writer.replaceGroups(tenant, [groupPair("G", name)], at));
          await writer.setWorkspace(tenant, { workspaceUrl: `https://${name}.example`, appIconUrl: null });
        });
      for (const [id, name] of db.pairs())
        await withTenant(id, async () => {
          const principals = (await reader.list()).map((m) => m.principalId);
          assert.deepEqual(principals, [name]);
          assert.deepEqual(await reader.channelMemberIds("C"), [name]);
          assert.deepEqual(await reader.rosterPrincipalIds("group", "G"), [name]);
          assert.equal((await reader.meta()).workspaceUrl, `https://${name}.example`);
        });
    });
  });

const seed = async (store: ReturnType<typeof createPostgresDirectoryStore>) => {
  await store.replace(testTenant, [
    { principalId: "U-alice", displayName: "Alice Example", type: "internal" },
    { principalId: "U-carol", displayName: "Carol", type: "internal" },
    { principalId: "U-sam1", displayName: "Sam Lee", type: "internal" },
    { principalId: "U-sam2", displayName: "Sam Park", type: "internal" },
    { principalId: "U-guest", displayName: "Gwen Guest", type: "guest" },
  ]);
  await store.replaceChannels(testTenant, [
    { channelId: "C-eng", name: "eng" },
    { channelId: "C-engng", name: "engineering" },
    { channelId: "C-d1", name: "design-frontend" },
    { channelId: "C-d2", name: "design-backend" },
    { channelId: "C-secret", name: "secret", isPrivate: true },
  ]);
};

test(
  "pg directory: indexed resolve — exact id, prefix, ambiguity, none; guests unaddressable (G1)",
  { skip },
  async () => {
    const store = createPostgresDirectoryStore(URL!);
    await seed(store);

    const exactId = await store.resolve("U-alice");
    assert.equal(exactId.kind, "one");
    if (exactId.kind === "one") assert.equal(exactId.member.principalId, "U-alice");

    const prefix = await store.resolve("Alice");
    assert.equal(prefix.kind, "one");
    if (prefix.kind === "one") assert.equal(prefix.member.principalId, "U-alice");

    const atHandle = await store.resolve("@carol");
    assert.equal(atHandle.kind, "one");
    if (atHandle.kind === "one") assert.equal(atHandle.member.principalId, "U-carol");

    const amb = await store.resolve("Sam");
    assert.equal(amb.kind, "ambiguous");
    if (amb.kind === "ambiguous") {
      assert.deepEqual(amb.candidates.map((c) => c.principalId).sort(), ["U-sam1", "U-sam2"]);
    }

    assert.equal((await store.resolve("Nobody")).kind, "none");
    assert.equal((await store.resolve("   ")).kind, "none");

    assert.equal((await store.resolve("Gwen")).kind, "none");
    assert.equal((await store.resolve("U-guest")).kind, "none");
    assert.equal(await store.get("U-guest"), null);
    assert.equal((await store.get("U-alice"))?.displayName, "Alice Example");
    assert.equal((await store.list()).length, 4);
  },
);

test("pg directory: exact channel-id resolution has a matching expression index", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await seed(store);
  const pg = (await import("pg")).default;
  const raw = new pg.Pool({ connectionString: URL });
  try {
    const result = await raw.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'directory_channels_lower_cid'");
    assert.match(result.rows[0]?.indexdef ?? "", /\(org_id, lower\(channel_id\)\)/);
  } finally {
    await raw.end();
  }
});

test("pg directory: slackId round-trips through replace → get/list/resolve; a change re-writes", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await store.replace(testTenant, [
    {
      principalId: "eve@acme.com",
      displayName: "Eve",
      type: "internal",
      slackId: "U9",
      avatarUrl: "https://avatars.slack-edge.com/eve.png",
    },
    { principalId: "U5", displayName: "Dana", type: "internal" },
  ]);
  assert.equal((await store.get("eve@acme.com"))?.slackId, "U9");
  assert.equal((await store.get("eve@acme.com"))?.avatarUrl, "https://avatars.slack-edge.com/eve.png");
  assert.equal((await store.get("U5"))?.slackId, undefined);
  assert.equal((await store.list()).find((m) => m.principalId === "eve@acme.com")?.slackId, "U9");
  assert.deepEqual(
    Object.fromEntries([...(await store.getBySlackIds(["U9", "U5", "Eve"]))].map(([id, m]) => [id, m.principalId])),
    { U9: "eve@acme.com", U5: "U5" },
  );
  const r = await store.resolve("Eve");
  assert.equal(r.kind === "one" && r.member.slackId, "U9");

  await store.replace(testTenant, [
    { principalId: "eve@acme.com", displayName: "Eve", type: "internal", slackId: "U99" },
    { principalId: "U5", displayName: "Dana", type: "internal" },
  ]);
  assert.equal((await store.get("eve@acme.com"))?.slackId, "U99");
});

test("pg directory: get folds email case in BOTH directions; non-email ids stay byte-exact", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await store.replace(testTenant, [
    { principalId: "Eve@Acme.com", displayName: "Eve", type: "internal", slackId: "U9" },
    { principalId: "U5", displayName: "Morgan", type: "internal" },
  ]);
  assert.equal(
    (await store.get("eve@acme.com"))?.principalId,
    "Eve@Acme.com",
    "a canonical query finds a non-canonically STORED row",
  );
  assert.equal((await store.get("EVE@Acme.COM"))?.principalId, "Eve@Acme.com");
  assert.equal((await store.get("Eve@Acme.com"))?.principalId, "Eve@Acme.com");
  assert.equal(await store.get("u5"), null, "a non-email id never folds");
  assert.equal((await store.get("U5"))?.displayName, "Morgan");
});

test("pg directory: channel resolve carries isPrivate; exact name and id, ambiguity, none", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await seed(store);

  const byName = await store.resolveChannel("#eng");
  assert.equal(byName.kind, "one");
  if (byName.kind === "one") assert.equal(byName.channel.channelId, "C-eng");

  const byId = await store.resolveChannel("C-d1");
  assert.equal(byId.kind, "one");
  if (byId.kind === "one") assert.equal(byId.channel.name, "design-frontend");

  const amb = await store.resolveChannel("design");
  assert.equal(amb.kind, "ambiguous");
  if (amb.kind === "ambiguous") assert.equal(amb.candidates.length, 2);

  const priv = await store.resolveChannel("secret");
  assert.equal(priv.kind, "one");
  if (priv.kind === "one") assert.equal(priv.channel.isPrivate, true);

  assert.equal((await store.resolveChannel("nonexistent")).kind, "none");
});

test("pg directory: replace is a full per-org swap and skips an unchanged roster", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await store.replace(testTenant, [
    { principalId: "U-a", displayName: "Alice", type: "internal" },
    { principalId: "U-b", displayName: "Bob", type: "internal" },
  ]);
  assert.equal((await store.list()).length, 2);

  const direct = (await freshPg(URL!)).query;
  const t0 = await direct("SELECT updated_at FROM directory_sync WHERE org_id = $1", ["default-org"]);
  await store.replace(testTenant, [
    { principalId: "U-b", displayName: "Bob", type: "internal" },
    { principalId: "U-a", displayName: "Alice", type: "internal" },
  ]);
  const t1 = await direct("SELECT updated_at FROM directory_sync WHERE org_id = $1", ["default-org"]);
  assert.equal(t0.rows[0]?.updated_at, t1.rows[0]?.updated_at, "unchanged roster must not rewrite directory_sync");
  assert.equal((await store.list()).length, 2);

  await store.replace(testTenant, [{ principalId: "U-c", displayName: "Carol", type: "internal" }]);
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.resolve("Alice")).kind, "none");
});

test(
  "pg directory: channelMember reflects pushed membership; omit keeps it; a membership change re-writes",
  { skip },
  async () => {
    const store = createPostgresDirectoryStore(URL!);
    await store.replace(testTenant, [
      { principalId: "U-alice", displayName: "Alice", type: "internal" },
      { principalId: "U-carol", displayName: "Carol", type: "internal" },
    ]);
    await store.replaceChannels(
      testTenant,
      [{ channelId: "C-sec", name: "secret", isPrivate: true }],
      [{ channelId: "C-sec", principalId: "U-carol" }],
    );
    assert.equal(await store.channelMember("C-sec", "U-carol"), true);
    assert.equal(await store.channelMembership("C-sec", "U-carol"), true);
    assert.equal(await store.channelMembership("C-sec", "U-alice"), false);
    assert.equal(await store.channelMember("C-sec", "U-alice"), false);
    assert.equal(await store.channelMember("C-other", "U-carol"), false);
    assert.deepEqual(
      (await store.conversationMembers("channel", "C-sec"))?.map((member) => member.principalId),
      ["U-carol"],
    );

    assert.deepEqual(await store.rosterPrincipalIds("channel", "C-sec"), ["U-carol"]);
    assert.deepEqual(await store.rosterPrincipalIds("channel", "C-other"), []);

    await store.replaceChannels(testTenant, [{ channelId: "C-sec", name: "secret", isPrivate: true }]);
    assert.equal(await store.channelMember("C-sec", "U-carol"), true);

    await store.replaceChannels(
      testTenant,
      [{ channelId: "C-sec", name: "secret", isPrivate: true }],
      [{ channelId: "C-sec", principalId: "U-alice" }],
    );
    assert.equal(await store.channelMember("C-sec", "U-carol"), false);
    assert.equal(await store.channelMember("C-sec", "U-alice"), true);

    await store.replaceChannels(
      testTenant,
      [{ channelId: "C-sec", name: "secret", isPrivate: true }],
      [{ channelId: "C-sec", principalId: "U-alice" }],
    );
    assert.equal(await store.channelMember("C-sec", "U-alice"), true);
  },
);

test("pg directory: private nonmembership is definitive only after a membership-bearing push", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await store.replaceChannels(testTenant, [{ channelId: "C-privdef", name: "secret", isPrivate: true }]);
  assert.equal(await store.channelMembership("C-privdef", "U-alice"), undefined);
  await store.replaceChannels(testTenant, [{ channelId: "C-privdef", name: "secret", isPrivate: true }], []);
  assert.equal(await store.channelMembership("C-privdef", "U-alice"), false);
});

test(
  "pg directory: group-DM resolve-by-set + membership gate; a change re-writes, identical skips",
  { skip },
  async () => {
    const store = createPostgresDirectoryStore(URL!);
    await store.replace(testTenant, [
      { principalId: "U-alice", displayName: "Alice", type: "internal" },
      { principalId: "U-carol", displayName: "Carol", type: "internal" },
      { principalId: "U-sam", displayName: "Sam", type: "internal" },
    ]);
    await store.replaceGroups(testTenant, [
      { groupId: "G-1", principalId: "U-alice" },
      { groupId: "G-1", principalId: "U-carol" },
      { groupId: "G-1", principalId: "U-sam" },
      { groupId: "G-2", principalId: "U-alice" },
      { groupId: "G-2", principalId: "U-carol" },
    ]);

    const r = await store.resolveGroupByParticipants(["U-sam", "U-alice", "U-carol", "U-alice"], "slack");
    assert.equal(r.kind, "one");
    if (r.kind === "one") assert.equal(r.groupId, "G-1");
    assert.equal((await store.resolveGroupByParticipants(["U-alice", "U-carol"], "slack")).kind, "one");
    assert.equal((await store.resolveGroupByParticipants(["U-alice", "U-carol", "U-extra"], "slack")).kind, "none");
    assert.equal((await store.resolveGroupByParticipants([], "slack")).kind, "none");

    assert.equal(await store.groupMember("G-1", "U-sam"), true);
    assert.equal(await store.groupMember("G-2", "U-sam"), false);
    assert.equal(await store.groupMembership("G-2", "U-sam"), false);
    assert.deepEqual(
      (await store.conversationMembers("group", "G-1"))?.map((member) => member.principalId),
      ["U-alice", "U-carol", "U-sam"],
    );
    assert.deepEqual(await store.listGroupsFor("U-sam"), ["G-1"]);
    assert.deepEqual((await store.rosterPrincipalIds("group", "G-1")).sort(), ["U-alice", "U-carol", "U-sam"]);

    const direct = (await freshPg(URL!)).query;
    const t0 = await direct("SELECT groups_hash FROM directory_sync WHERE org_id = $1", ["default-org"]);
    await store.replaceGroups(testTenant, [
      { groupId: "G-2", principalId: "U-carol" },
      { groupId: "G-2", principalId: "U-alice" },
      { groupId: "G-1", principalId: "U-sam" },
      { groupId: "G-1", principalId: "U-alice" },
      { groupId: "G-1", principalId: "U-carol" },
    ]);
    const t1 = await direct("SELECT groups_hash FROM directory_sync WHERE org_id = $1", ["default-org"]);
    assert.equal(t0.rows[0]?.groups_hash, t1.rows[0]?.groups_hash, "identical set must not rewrite the hash");
    assert.equal(await store.groupMember("G-1", "U-sam"), true);

    await store.replaceGroups(testTenant, [{ groupId: "G-3", principalId: "U-alice" }]);
    assert.equal(await store.groupMember("G-1", "U-sam"), false);
    assert.equal((await store.resolveGroupByParticipants(["U-alice", "U-carol", "U-sam"], "slack")).kind, "none");
    assert.equal((await store.resolveGroupByParticipants(["U-alice"], "slack")).kind, "one");

    const mixed = ["U-alice", "bo@example.com", "Ａ", "🎵"];
    await store.replaceGroups(
      testTenant,
      mixed.map((principalId) => ({ groupId: "G-mixed", principalId })),
    );
    assert.deepEqual(await store.resolveGroupByParticipants(mixed, "slack"), { kind: "one", groupId: "G-mixed" });
    assert.equal((await store.resolveGroupByParticipants([mixed.join(",")], "slack")).kind, "none");
  },
);

test(
  "pg directory: listChannelsFor returns public ∪ private-member, ordered by name (§10 reach roster)",
  { skip },
  async () => {
    const store = createPostgresDirectoryStore(URL!);
    await store.replaceChannels(
      testTenant,
      [
        { channelId: "C-pub", name: "general" },
        { channelId: "C-mine", name: "mine", isPrivate: true },
        { channelId: "C-theirs", name: "theirs", isPrivate: true },
      ],
      [
        { channelId: "C-mine", principalId: "U1" },
        { channelId: "C-theirs", principalId: "U2" },
      ],
    );
    assert.deepEqual(
      (await store.listChannelsFor("U1")).map((c) => c.name),
      ["general", "mine"],
    );
    assert.deepEqual(
      (await store.listChannelsFor("U2")).map((c) => c.name),
      ["general", "theirs"],
    );
  },
);

test(
  "pg directory: a second store instance reads what the first wrote (multi-instance consistency)",
  { skip },
  async () => {
    const writer = createPostgresDirectoryStore(URL!);
    await writer.replace(testTenant, [{ principalId: "U-cross", displayName: "Cross Instance", type: "internal" }]);
    const reader = createPostgresDirectoryStore(URL!);
    const r = await reader.resolve("Cross");
    assert.equal(r.kind, "one");
    if (r.kind === "one") assert.equal(r.member.principalId, "U-cross");
  },
);

async function freshPg(url: string) {
  const pg = (await import("pg")).default;
  const p = new pg.Pool({ connectionString: url });
  return { query: (text: string, params?: unknown[]) => p.query(text, params) };
}

test("pg directory: concurrent pushes for one org serialize instead of 500ing on the PK", { skip }, async () => {
  const stores = Array.from({ length: 6 }, () => createPostgresDirectoryStore(URL!));

  await Promise.all(
    stores.map((store, i) =>
      store.replace(testTenant, [
        { principalId: "U-shared", displayName: `Shared v${i}`, type: "internal" },
        { principalId: `U-${i}`, displayName: `Member ${i}`, type: "internal" },
      ]),
    ),
  );

  const members = await stores[0]!.list();
  assert.equal(members.length, 2, "final state is exactly one whole roster, not an interleaving");
  const shared = members.find((m) => m.principalId === "U-shared");
  const other = members.find((m) => m.principalId !== "U-shared");
  assert.ok(shared && other);
  assert.equal(shared!.displayName, `Shared v${other!.principalId.slice(2)}`, "both rows come from the same push");

  await Promise.all(
    stores.map((store, i) =>
      store.replaceChannels(
        testTenant,
        [{ channelId: "C-shared", name: `chan-v${i}` }],
        [{ channelId: "C-shared", principalId: "U-shared" }],
      ),
    ),
  );
  assert.equal(await stores[0]!.channelMember("C-shared", "U-shared"), true);
});

test("pg directory: workspace URL and app icon survive roster swaps and read back per org", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  const acme = { workspaceUrl: "https://acme.slack.com", appIconUrl: "https://avatars.slack-edge.com/app_72.png" };

  assert.deepEqual(await store.meta(), { workspaceUrl: null, appIconUrl: null });
  await store.setWorkspace(testTenant, acme);
  assert.deepEqual(await store.meta(), acme);

  await seed(store);
  assert.deepEqual(await store.meta(), acme);

  await store.setWorkspace(testTenant, { workspaceUrl: "https://acme2.slack.com", appIconUrl: null });
  assert.deepEqual(
    await store.meta(),
    { ...acme, workspaceUrl: "https://acme2.slack.com" },
    "a push without an icon keeps it",
  );
});

test("pg directory: a swap stamped older than the stored snapshot is refused", { skip }, async () => {
  const store = createPostgresDirectoryStore(testDatabaseUrl());

  assert.equal(await store.replaceGroups(testTenant, [{ groupId: "G-fresh", principalId: "U-alice" }], 2000), true);
  assert.equal(
    await store.replaceGroups(testTenant, [], 1000),
    false,
    "a stale instance's swap must not clobber a fresh sync",
  );
  assert.equal(await store.groupMember("G-fresh", "U-alice"), true);
  assert.equal(await store.replaceGroups(testTenant, [], 3000), true);
  assert.equal(await store.groupMember("G-fresh", "U-alice"), false);

  assert.equal(
    await store.replace(testTenant, [{ principalId: "U-fresh", displayName: "Fresh", type: "internal" }], 2000),
    true,
  );
  assert.equal(await store.replace(testTenant, [], 1000), false);
  assert.notEqual(await store.get("U-fresh"), null);

  assert.equal(
    await store.replaceChannels(testTenant, [{ channelId: "C-fresh", name: "fresh" }], undefined, 2000),
    true,
  );
  assert.equal(await store.replaceChannels(testTenant, [], undefined, 1000), false);
  assert.equal(
    (await store.listChannels()).some((c) => c.channelId === "C-fresh"),
    true,
  );

  assert.equal(
    await store.replaceChannels(testTenant, [], undefined, undefined),
    true,
    "an unstamped swap keeps last-write-wins",
  );
  assert.equal((await store.listChannels()).length, 0);
});

test("pg directory: a sync that only learns Slack's bot flag still rewrites the member", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  const app = { principalId: "U-app", displayName: "App", type: "internal" } as const;
  await store.replace(testTenant, [app]);
  assert.equal((await store.get("U-app"))?.isBot, undefined, "an unsynced flag stays empty");
  await store.replace(testTenant, [{ ...app, isBot: true }]);
  assert.equal((await store.get("U-app"))?.isBot, true);
});

test("pg directory: a membership refresh clears channels whose roster is unknown", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  const channels = [
    { channelId: "C-one", name: "one", isPrivate: true },
    { channelId: "C-two", name: "two", isPrivate: true },
    { channelId: "C-new", name: "new", isPrivate: true },
  ];
  await store.replaceChannels(testTenant, channels.slice(0, 2), [
    { channelId: "C-one", principalId: "U-old-one" },
    { channelId: "C-two", principalId: "U-old-two" },
  ]);
  await store.replaceChannels(testTenant, channels, [{ channelId: "C-two", principalId: "U-new-two" }], undefined, [
    "C-two",
  ]);
  assert.equal(await store.channelMembership("C-one", "U-old-one"), false);
  assert.equal(await store.channelMembership("C-two", "U-old-two"), false);
  assert.equal(await store.channelMembership("C-two", "U-new-two"), true);
  assert.equal(await store.channelMembership("C-new", "U-new"), false);
});

test("pg directory: removals leave a failed channel roster unknown", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await store.replaceChannels(
    testTenant,
    [{ channelId: "C-one", name: "one", isPrivate: true }],
    [
      { channelId: "C-one", principalId: "U-leaving" },
      { channelId: "C-one", principalId: "U-keep" },
    ],
  );
  await store.replaceChannels(
    testTenant,
    [{ channelId: "C-one", name: "one", isPrivate: true }],
    [],
    undefined,
    [],
    [{ channelId: "C-one", principalId: "U-leaving" }],
  );
  assert.equal(await store.channelMembership("C-one", "U-leaving"), false);
  assert.equal(await store.channelMembership("C-one", "U-keep"), false);
});

test(
  "pg directory: a private Slack Connect roster counts our members but is never a complete audience",
  { skip },
  async () => {
    const store = createPostgresDirectoryStore(URL!);
    await store.replace(testTenant, [{ principalId: "U-member", displayName: "Member", type: "internal" }]);
    await store.replaceChannels(
      testTenant,
      [{ channelId: "C-connect", name: "connect", isPrivate: true, isExternal: true }],
      [{ channelId: "C-connect", principalId: "U-member" }],
    );
    assert.equal(await store.channelMembership("C-connect", "U-member"), true);
    assert.equal(await store.channelMember("C-connect", "U-member"), true);
    assert.equal(await store.channelMember("C-connect", "U-outsider"), false);
    assert.equal(await store.rosterCoversAudience("C-connect"), false);
    assert.equal(await store.conversationMembers("channel", "C-connect"), undefined);
    assert.deepEqual(
      (await store.listChannelsFor("U-member")).map((c) => c.channelId),
      ["C-connect"],
    );
    const room = { channelId: "C-connect", name: "connect", isPrivate: true };
    for (const isExternal of [false, true]) {
      await store.replaceChannels(testTenant, [{ ...room, isExternal }]);
      assert.deepEqual(await store.channelMemberIds(room.channelId), []);
      assert.deepEqual(await store.rosterPrincipalIds("channel", room.channelId), []);
      await store.replaceChannels(
        testTenant,
        [{ ...room, isExternal }],
        [{ channelId: room.channelId, principalId: "U-member" }],
      );
      assert.equal(await store.channelMember(room.channelId, "U-member"), true);
      assert.equal(await store.rosterCoversAudience(room.channelId), !isExternal);
    }
  },
);

test("pg directory: an unknown group roster clears the previous membership", { skip }, async () => {
  const store = createPostgresDirectoryStore(URL!);
  await store.replaceGroups(
    testTenant,
    [
      { groupId: "G-one", principalId: "U-old-one" },
      { groupId: "G-two", principalId: "U-old-two" },
    ],
    undefined,
    ["G-one", "G-two"],
    ["G-one", "G-two"],
  );
  await store.replaceGroups(
    testTenant,
    [{ groupId: "G-two", principalId: "U-new-two" }],
    undefined,
    ["G-one", "G-two", "G-new"],
    ["G-two"],
  );
  assert.equal(await store.groupMembership("G-one", "U-old-one"), false);
  assert.deepEqual(await store.rosterPrincipalIds("group", "G-one"), []);
  assert.equal(await store.rosterCoversAudience("G-one", "group"), false);
  assert.equal(await store.rosterCoversAudience("G-two", "group"), true);
  assert.equal(await store.rosterCoversAudience("G-unlisted", "group"), undefined);
  assert.equal(await store.groupMembership("G-two", "U-old-two"), false);
  assert.equal(await store.groupMembership("G-two", "U-new-two"), true);
  assert.equal(await store.groupMembership("G-new", "U-new"), false);
});

test("pg directory: group observations are ordered per room", { skip }, async () => {
  const store = createPostgresDirectoryStore(testDatabaseUrl());
  const group = "G-fresh";
  await store.upsertGroup(testTenant, group, ["U-one"], "slack", 100);
  assert.equal(await store.upsertGroup(testTenant, group, ["U-one"], "slack", 50), true);
  assert.equal(await store.upsertGroup(testTenant, group, ["U-two"], "slack", 100), false);
  assert.equal(await store.rosterCoversAudience(group, "group"), false);
  await store.upsertGroup(testTenant, group, undefined, "slack", 300);
  assert.equal(await store.upsertGroup(testTenant, group, undefined, "slack", 300), true);
  assert.equal(await store.upsertGroup(testTenant, group, ["U-one"], "slack", 300), false);
  await store.upsertGroup(testTenant, group, ["U-one"], "slack", 200);
  await store.replaceGroups(testTenant, [{ groupId: group, principalId: "U-one" }], 250);
  assert.deepEqual(await store.rosterPrincipalIds("group", group), []);
  assert.equal(await store.groupMembership(group, "U-one"), false);
  await store.replaceGroups(testTenant, [], 400);
  assert.equal(await store.upsertGroup(testTenant, "partner-chat:1:group:88", undefined, "partner-chat", 350), true);
  await store.upsertGroup(testTenant, group, ["U-one"], "slack", 350);
  assert.equal(await store.groupMember(group, "U-one"), false);
  await store.upsertGroup(testTenant, group, ["U-two"], "slack", 450);
  assert.equal(await store.groupMember(group, "U-two"), true);
});

for (const listing of ["protected", "unstamped"] as const) {
  test(`pg directory: group omissions remain definitive for a ${listing} listing`, { skip }, async () => {
    const store = createPostgresDirectoryStore(testDatabaseUrl());
    await store.replaceGroups(testTenant, [{ groupId: "G-old", principalId: "U-one" }], 100);
    if (listing === "protected") await store.upsertGroup(testTenant, "G-new", ["U-two"], "slack", 300);
    await store.replaceGroups(testTenant, [], listing === "protected" ? 200 : undefined);
    if (listing === "unstamped") await store.upsertGroup(testTenant, "G-old", ["U-one"], "slack", 150);
    assert.equal(await store.groupMembership("G-old", "U-one"), false);
  });
}

test(
  "pg directory: an identical push still advances the stamp, so ordering survives content-idempotent pushes",
  { skip },
  async () => {
    const store = createPostgresDirectoryStore(testDatabaseUrl());
    const roster = [{ groupId: "G-idem", principalId: "U-alice" }];

    assert.equal(await store.replaceGroups(testTenant, roster, 12000), true);
    assert.equal(await store.replaceGroups(testTenant, roster, 13000), true);
    assert.equal(
      await store.replaceGroups(testTenant, [], 12500),
      false,
      "a swap older than the newest snapshot seen must lose",
    );
    assert.equal(await store.groupMember("G-idem", "U-alice"), true);
  },
);

test("pg live channel observations survive older snapshots but yield to later removal", { skip }, async () => {
  const { directoryObservationCases } = await import("./support/directory-observation-cases.ts");
  const store = createPostgresDirectoryStore(URL!);
  await store.replaceChannels(testTenant, [], [], Date.now());
  const pg = (await import("pg")).default;
  const pool = new pg.Pool({ connectionString: URL! });
  await pool.query("UPDATE directory_sync SET channels_synced_at = NULL, channels_hash = NULL");
  await pool.end();
  await directoryObservationCases(store);
});

test("pg directory: room membership follows a person's linked identities", { skip }, async () => {
  const { installPrincipalLinks } = await import("../src/directory/person.ts");
  const store = createPostgresDirectoryStore(URL!);
  await store.replaceChannels(
    testTenant,
    [{ channelId: "C-linked", name: "linked", isPrivate: true }],
    [{ channelId: "C-linked", principalId: "slack-person@example.com" }],
  );
  await store.replaceGroups(
    testTenant,
    [{ groupId: "G-linked", principalId: "slack-person@example.com" }],
    Date.now(),
    ["G-linked"],
  );
  assert.equal(await store.channelMembership("C-linked", "web-person"), false);
  installPrincipalLinks({
    canonical: (key) => (key === "slack-person@example.com" ? "web-person" : undefined),
    aliases: (key) => (key === "web-person" ? ["Slack-Person@Example.com"] : []),
    userId: () => undefined,
    claim: () => {},
  });
  try {
    assert.equal(await store.channelMembership("C-linked", "web-person"), true);
    assert.equal(await store.channelMember("C-linked", "web-person"), true);
    assert.equal(await store.groupMembership("G-linked", "web-person"), true);
    assert.equal(await store.groupMember("G-linked", "web-person"), true);
    assert.deepEqual(await store.listGroupsFor("web-person"), ["G-linked"]);
    assert.ok((await store.listChannelsFor("web-person")).some((c) => c.channelId === "C-linked"));
    assert.ok(!(await store.listChannelsFor("someone-else")).some((c) => c.channelId === "C-linked"));
    assert.equal(await store.channelMembership("C-linked", "slack-person@example.com"), true);
    assert.equal(await store.channelMembership("C-linked", "someone-else"), false);
  } finally {
    installPrincipalLinks(null);
  }
});
